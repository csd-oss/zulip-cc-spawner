/**
 * agy hands — Google Antigravity CLI driven over ACP (`agy acp`), no tmux.
 *
 * The spawner owns one `agy acp` child per hand, run as the agents user with
 * HOME/XDG pointed at `agyHome` (where the agy login lives; never the hands'
 * own HOME) and cwd = the hand's workdir. The hand's Zulip MCP server is
 * passed per session (session/new, session/load), with the same
 * command/args/env codex hands get, so nothing is written into agy's config.
 *
 * Turns are serialized per hand: the seed is the first `session/prompt`,
 * every home-topic mention (see codex-wake.ts, engine 'agy') a later one.
 * When the child exits on its own, or the spawner restarts, a fresh child
 * restores the conversation with `session/load`; if that fails the hand is
 * marked degraded with a notice — a new, empty session is never substituted.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { AcpConnection, AcpError, methodNotFound, type AcpChild, type AcpLimits } from './acp.js';
import { AGY_EFFORTS, learnAgyModels, splitAgyModel } from './commands.js';
import { validateAgyConfig, type SpawnerConfig } from './config.js';
import { handPaths, renderBridgeConfig } from './handfiles.js';
import { SudoHost, type AgentHost } from './host.js';
import { shortName } from './notices.js';
import type { Notifier } from './notifier.js';
import type { BotEntry, Registry } from './registry.js';
import { reasonLine, turnErrorNotice } from './turn-error.js';
import { newTurnRecord, noteEnd, noteMentions, noteWrote, whoWaits, type TurnRecord } from './turn-record.js';

export const AGY_FAILURE = 'Could not wake the Antigravity (agy) hand. Please retry or ask an operator to inspect it.';
export const isAgyModel = (model: string): boolean => /^gemini-/i.test(model);

/** Per-turn idle-progress timeout default: no ACP event for this long ⇒ session/cancel. */
export const AGY_TURN_IDLE_DEFAULT_MS = 10 * 60_000;

/**
 * family (+ effort) → the exact agy model id, from the session's own
 * availableModels. `model` may be a family (`gemini-4-neon`) or an exact id
 * (`gemini-4-neon-high`, also stored by older entries). `effort` undefined or
 * `default` = agy's default for the family: `agyDefault` (agy's default
 * model) when it is of that family, else the bare family id if offered, else
 * the family's variant at the effort of agy's default model. Anything not
 * offered is an explicit error naming what is.
 */
export function resolveAgyModel(ids: readonly string[] | undefined, agyDefault: string | undefined, model: string, effort?: string): string {
  if (effort === 'default') effort = undefined;
  if (!ids?.length) {
    // agy listed nothing: pass through what was asked; set_model decides.
    const split = splitAgyModel(model);
    return effort ? `${split.family}-${effort}` : model;
  }
  if (effort === undefined && ids.includes(model)) return model;
  const split = splitAgyModel(model);
  if (split.effort && effort !== undefined && effort !== split.effort) {
    throw new Error(`\`${model}\` already names effort \`${split.effort}\`, not \`${effort}\``);
  }
  const family = split.effort ? split.family : model;
  const want = effort ?? split.effort;
  const efforts = AGY_EFFORTS.filter((e) => ids.includes(`${family}-${e}`));
  const bare = ids.includes(family);
  if (!efforts.length && !bare) throw new Error(`agy does not offer model \`${model}\` (available: ${ids.join(', ')})`);
  const valid = `\`${family}\` efforts: ${[...efforts, 'default'].join(', ')}`;
  if (want) {
    if (efforts.includes(want)) return `${family}-${want}`;
    throw new Error(`agy does not offer model \`${family}-${want}\` — ${valid}`);
  }
  if (agyDefault && (agyDefault === family || efforts.some((e) => agyDefault === `${family}-${e}`))) return agyDefault;
  if (bare) return family;
  const defaultEffort = agyDefault ? splitAgyModel(agyDefault).effort : undefined;
  if (defaultEffort && efforts.includes(defaultEffort)) return `${family}-${defaultEffort}`;
  throw new Error(`agy reports no default effort for \`${family}\`${agyDefault ? ` (its default model is \`${agyDefault}\`)` : ''}, so no model was selected — pick one with effort=: ${efforts.join(', ')}`);
}

/** Arguments for the long-lived ACP child. `agyPermission: allow` (default)
 *  launches agy in its own auto-approve mode, like codex/claude hands run;
 *  the request handler stays as the fallback for any prompt agy still sends. */
export function agyAcpArgs(cfg: Pick<SpawnerConfig, 'agyPermission'>): string[] {
  return ['acp', '--disable-telemetry', ...((cfg.agyPermission ?? 'allow') === 'allow' ? ['--dangerously-skip-permissions'] : [])];
}

/** HOME and XDG dirs for agy only — the login stays out of the hands' HOME. */
export function agyHomeEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_STATE_HOME: join(home, '.local/state'),
    XDG_CACHE_HOME: join(home, '.cache'),
  };
}

export interface AcpMcpServer { name: string; command: string; args: string[]; env: { name: string; value: string }[] }

/** The hand's Zulip MCP server as an ACP stdio server: the very transport codex gets. */
export function agyMcpServers(cfg: SpawnerConfig, hand: { tmuxSession: string; streamName: string; handDir?: string; workDir?: string }): AcpMcpServer[] {
  const p = handPaths(cfg.handsDir, hand.tmuxSession, hand.handDir);
  const transport = (renderBridgeConfig(cfg, hand.tmuxSession, hand.streamName, p, hand.workDir) as {
    servers: { zulip: { transport: { command: string; args: string[]; env: Record<string, string> } } };
  }).servers.zulip.transport;
  const env = { ...transport.env, HOME: cfg.agentsHome, MCPL_ENABLED: 'false' };
  return [{ name: 'zulip', command: transport.command, args: [...transport.args], env: Object.entries(env).map(([name, value]) => ({ name, value })) }];
}

/**
 * The launch handshake. `cd` into the workdir, then write one line — the pid
 * agy will have, its process group, session and start time — on fd 3, a pipe
 * that carries nothing else (closed right after: neither the env file nor agy
 * ever has it), and wait for the spawner's go on stdin. Only then source the
 * operator env file (as for codex; its stdin is /dev/null, so it cannot take
 * the go or agy's input) and exec agy with agy's own HOME/XDG. Positional
 * args only: nothing is interpolated into the script.
 *
 * The spawner writes the go only once it has read and verified that record
 * (`confirmLaunch`). Without the go — no record, a record that did not verify,
 * stdin closed, the script killed — the script exits (95/96/97) before exec:
 * a launch the spawner never released never ran agy, however it ended.
 *
 * fd 3 reaches the script only if the launcher passes it on: sudo closes
 * every fd from 3 up unless told otherwise, so the spawner runs `sudo -C 4`,
 * which needs `closefrom_override` in sudoers. Where fd 3 is missing the
 * record cannot be written and agy is never started.
 */
export const AGY_LAUNCH_SH = 'cd "$1" || exit 97; f=$2; shift 2; '
  + '(IFS=" "; s=$(cat /proc/$$/stat) && s=${s##*) } && set -- $s && printf "agy-acp-launch %s %s %s %s\\n" "$$" "$3" "$4" "${20}" >&3) || exit 96; '
  + 'exec 3>&-; IFS= read -r a || exit 95; [ "$a" = agy-acp-go ] || exit 95; '
  + 'if [ -n "$f" ]; then set -a; . "$f" </dev/null || exit 98; set +a; fi; exec env "$@"';

/** What the spawner writes on the launcher's stdin to let it exec agy. */
const LAUNCH_GO = 'agy-acp-go\n';

/**
 * SIGKILL as the agents user, re-proving every target in the same process,
 * just before the signal: `$1` is the launcher's process group, then pairs of
 * pid and start time, each a process known to be of this launch. The group is
 * signalled only if one of those processes is still alive (same start time)
 * and still in it — a group can't be reused while a member is alive, so it is
 * still the launch's own. Each pid is signalled only while its start time still
 * matches. A number that is merely present again is never signalled.
 */
export const AGY_KILL_SH = 'set -f; g=$1; shift; r=0; '
  + 'st() { s=$(cat "/proc/$1/stat" 2>/dev/null) || return 1; s=${s##*) }; set -- $s; P=$3; T=${20}; }; '
  + 'if [ "$g" -gt 1 ] 2>/dev/null; then k=; for x do if [ -z "$k" ]; then k=$x; continue; fi; '
  + 'if st "$k" && [ "$T" = "$x" ] && [ "$P" = "$g" ]; then kill -s KILL -- "-$g" || r=1; break; fi; k=; done; fi; '
  + 'k=; for x do if [ -z "$k" ]; then k=$x; continue; fi; '
  + 'if [ "$k" -gt 1 ] 2>/dev/null && [ "$k" != "$g" ] && st "$k" && [ "$T" = "$x" ]; then kill -s KILL -- "$k" || r=1; fi; k=; done; exit $r';

export function agyArgv(cfg: SpawnerConfig, cwd: string, agyArgs: string[]): { cmd: string; args: string[] } {
  if (!cfg.agyHome) throw new Error('agy is not configured: set agyHome (the agy login HOME) in the spawner config');
  // Re-checked at every launch: a symlink changed after startup counts too.
  validateAgyConfig(cfg);
  const env = Object.entries(agyHomeEnv(cfg.agyHome)).map(([k, v]) => `${k}=${v}`);
  const inner = ['sh', '-c', AGY_LAUNCH_SH, 'agy-acp', cwd, cfg.agentsEnvFile ?? '', ...env, cfg.agyBin ?? 'agy', ...agyArgs];
  // Same one-way switch as SudoHost: hands' processes never run as the spawner.
  // `-C 4`: sudo keeps fd 3 (the launch record's pipe) open for the script.
  return cfg.agentsUser ? { cmd: 'sudo', args: ['-n', '-H', '-C', '4', '-u', cfg.agentsUser, '--', ...inner] } : { cmd: inner[0], args: inner.slice(1) };
}

/** A launched child; `stdio[3]` is the launch record's pipe (AGY_LAUNCH_SH). */
export type AgyChild = AcpChild & { stdio?: readonly unknown[] };
export type AgySpawn = (cmd: string, args: string[]) => AgyChild;
/**
 * The launcher (sudo, or `sh` in dev) starts its own process group: under
 * sudo without a pty — the spawner has no terminal — the command and agy's
 * own children stay in it, so "the group is empty" means agy is gone even
 * when sudo forked it. A launch outside that group is refused at setup.
 * fd 3 is a pipe for the launch record only.
 */
export const agySpawn: AgySpawn = (cmd, args) => nodeSpawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true });

const log = (msg: string) => console.log(`${new Date().toISOString()} [agy] ${msg}`);
/** JSON-RPC's and ACP's codes for a request that is wrong in itself: no error of the model. */
const REQUEST_ERRORS = new Set([-32700, -32600, -32601, -32602, -32002]);

interface AgyFailure { reason: string; refused: boolean; limit: boolean; login: boolean }

/** An error that agy answered a prompt with. `Internal error` alone says nothing;
 *  what went wrong is then in `data`. There is no field for a limit or a missing
 *  login, so the words decide, and they pick no more than what the notice advises. */
export function agyFailure({ said, data }: AcpError): AgyFailure {
  const from = isPlainObject(data) && isPlainObject(data.error) ? data.error : data;
  const detail = isPlainObject(from) ? from.details ?? from.detail ?? from.message : from;
  const text = /^internal error\.?$/i.test(said.trim()) && typeof detail === 'string' && detail.trim() ? `Internal error: ${detail.trim()}` : said;
  return {
    reason: reasonLine(undefined, text, false), refused: false,
    limit: /\bquota\b|\busage limit\b/i.test(text),
    login: /\bnot (?:logged|signed) in\b|\b(?:please|must|to) (?:log|sign) ?in\b|\b(?:un|not )authenticated\b|\bauthentication required\b/i.test(text),
  };
}

const MAX_LINES = 500;

/** One session/prompt in flight. `setbacks`: permissions refused and tool
 *  calls failed during it, for the notice when it ends without a post.
 *  `tools`: this turn's tool calls started and not yet completed/failed —
 *  while one runs, silence is not a hang (only `agyTurnMaxMs` applies) — by
 *  id, with the call's kind where agy gives one that ACP defines.
 *  `lastProgressAt`: the last event that was more than a token count.
 *  `cancel`: ask agy to end it, as the watchdog does but with no notice; false
 *  when it was asked already. `ended`: settles when it is over — false when it
 *  was abandoned, not ended by agy. */
interface Turn {
  startedAt: number; lastEventAt: number; lastProgressAt: number; setbacks: string[]; tools: Map<string, string | undefined>;
  cancel?: (why: string) => boolean; cancelling?: () => boolean; ended: Promise<boolean>;
}

/** The launch record (AGY_LAUNCH_SH): the process that will exec agy. */
interface Launch { pid: number; pgid: number; sid: number; start: string }

/**
 * A child the hand owns, from spawn until it is confirmed gone: the launcher
 * exited, its process group is empty, and agy's own pid (by start time) is
 * gone. `launch` settles once the record on fd 3 is read (or cannot be).
 * `owner`: the verified record, set just before the go is written — from
 * then on agy may run. Without it the script cannot have exec'd agy.
 * `members`: processes proven to be of this launch (pid → start time): agy
 * from its record, and what was in the launcher's session when it exited.
 */
interface Proc {
  child: AgyChild; label: string; done: boolean; exited: Promise<void>; launcherExited: boolean;
  launch: Promise<Launch | undefined>; owner?: Launch;
  launcherStart?: string; exit?: { code: number | null; signal: NodeJS.Signals | null };
  members: Map<number, string>;
}

/** session/load worked, but the requested model could not be confirmed. */
class ModelUnconfirmedError extends Error {}

interface Hand {
  key: string;
  entry: BotEntry;
  /** As requested: a family (`gemini-4-neon`) or an exact id. */
  model: string;
  /** Requested effort; undefined = agy's default for the family. */
  effort?: string;
  /** The exact agy model id confirmed for the session. */
  modelId?: string;
  /** agy's own default model (session/new's currentModelId): what `default` effort means. */
  agyDefault?: string;
  cwd: string;
  mcpServers: AcpMcpServer[];
  sessionId: string;
  conn?: AcpConnection;
  /** Every child spawned for this hand (version probe, acp) not yet seen to exit. */
  procs: Set<Proc>;
  chain: Promise<void>;
  stopping: boolean;
  /** Set synchronously when the hand must not take turns any more (restart
   *  budget spent); the registry's `degraded` follows once recorded. */
  refusal?: string;
  loading: boolean;
  turn?: Turn;
  /** When this run last saw the hand's bot post a Zulip message. */
  lastPostAt?: number;
  /** Wakes a finished turn's post grace early once the hand's post is seen. */
  onPost?: () => void;
  lines: string[];
  partial: string;
  tools: Map<string, string>;
  exits: number[];
  availableModels?: string[];
  usage?: unknown;
  turnUsage?: unknown;
  version?: string;
  startedAt: number;
  /** Turns and restores under way or waiting for their turn. */
  queued: number;
  /** When the last of them ended, or agy last sent anything but a token count. */
  workedAt: number;
}

export interface AgyRuntimeDeps {
  cfg: SpawnerConfig;
  registry: Pick<Registry, 'update' | 'commandTarget'>;
  notifier: Pick<Notifier, 'postHome'>;
  spawn?: AgySpawn;
  /** Per setup request (initialize, session/new|load, set_model). */
  setupTimeoutMs?: number;
  /** How long `stop` waits for the child after SIGTERM before SIGKILL. */
  stopTimeoutMs?: number;
  /** Unexpected exits tolerated per window before the hand is degraded. */
  restartBudget?: { max: number; windowMs: number };
  /** Transport bounds for each ACP connection. */
  acpLimits?: AcpLimits;
  /** After an idle/max-time session/cancel, how long the turn may take to
   *  wind down before it is abandoned locally (the queue moves on). */
  cancelGraceMs?: number;
  /** After a turn with a refused permission or failed tool call ends, how
   *  long to wait for the hand's own Zulip post to arrive before saying so. */
  postGraceMs?: number;
  /** Runs `kill` as the agents user (the spawner cannot signal agy itself). */
  host?: Pick<AgentHost, 'exec'>;
  /** The spawner's own Zulip user id. */
  spawnerId?: () => number | undefined;
  /** SIGKILL these pids / negative process groups; replaces the default
   *  (signal what the spawner may, then `kill` as the agents user). */
  forceKill?: (targets: number[]) => Promise<void>;
}

export interface AgyStart {
  model: string;
  effort?: string;
  resume: boolean;
  sessionId: string;
  seed: string;
  workDir?: string;
  streamName: string;
}

export class AgyRuntime {
  private hands = new Map<string, Hand>();
  private readonly spawn: AgySpawn;

  constructor(private readonly d: AgyRuntimeDeps) {
    this.spawn = d.spawn ?? agySpawn;
  }

  owns(entry: Pick<BotEntry, 'engine'>): boolean {
    return entry.engine === 'agy';
  }

  /** Managed by this run (a child is up, being restored, or degraded). */
  has(key: string): boolean {
    return this.hands.has(key);
  }

  running(key: string): boolean {
    return Boolean(this.hands.get(key)?.conn?.alive);
  }

  /** Wait until the hand's queued work (restores, turns) has settled. */
  async idle(key: string): Promise<void> {
    let h = this.hands.get(key);
    while (h) {
      const chain = h.chain;
      await chain;
      if (h.chain === chain) return;
      h = this.hands.get(key);
    }
  }

  /** Spawn-time start: a fresh session, or session/load of the stored one.
   *  Resolves once the session is ready; the seed turn runs in the background. */
  async start(entry: BotEntry, req: AgyStart): Promise<{ sessionId: string; modelId?: string }> {
    const key = entry.tmuxSession;
    if (this.hands.has(key)) throw new Error(`agy process for ${key} is already managed — stop it first`);
    const h = this.hand(entry, req.model, req.workDir, req.streamName);
    h.effort = req.effort;
    h.sessionId = req.resume ? req.sessionId : '';
    this.hands.set(key, h);
    try {
      await this.version(h);
      await this.connect(h, req.resume ? 'load' : 'new');
    } catch (err) {
      h.stopping = true;
      try {
        await this.killAll(h);
        this.hands.delete(key);
      } catch (killErr) {
        // Still managed (stopping): `stop` retries until the exit is confirmed.
        log(`${key}: cleanup after failed start: ${(killErr as Error).message}`);
      }
      throw startError(err, req.resume, this.d.cfg);
    }
    void this.enqueue(h, () => this.turn(h, req.seed)).catch(async (err) => {
      log(`${key}: first turn failed: ${(err as Error).message}`);
      if (h.stopping) return;
      await this.d.notifier.postHome(h.entry, `⚠️ **${h.entry.personaName}** did not finish its first turn (${(err as Error).message}).`).catch(() => {});
    });
    return { sessionId: h.sessionId, modelId: h.modelId };
  }

  /** After a spawner restart: respawn agy and session/load the stored session. */
  resume(entry: BotEntry): Promise<void> {
    const key = entry.tmuxSession;
    if (this.hands.has(key)) return this.idle(key);
    const h = this.hand(entry, entry.model, entry.workDir, entry.streamName);
    h.effort = entry.effort;
    h.sessionId = entry.sessionId;
    this.hands.set(key, h);
    return this.enqueue(h, () => this.revive(h, 'the spawner restarted'));
  }

  /** One wake: queued behind earlier turns; resolves when this turn ends. */
  prompt(entry: BotEntry, text: string, senderId?: number): Promise<void> {
    const h = this.hands.get(entry.tmuxSession);
    if (!h) return Promise.reject(new Error(`no agy process is managed for ${entry.tmuxSession}`));
    return this.enqueue(h, async () => {
      const refusal = h.entry.degraded ?? h.refusal;
      if (refusal) throw new Error(`hand is degraded: ${refusal}`);
      if (h.stopping) throw new Error('hand is stopping');
      if (!h.conn?.alive) await this.revive(h, 'its agy process was not running');
      if (!h.conn?.alive) throw new Error(h.entry.degraded ? `hand is degraded: ${h.entry.degraded}` : 'agy process is not running');
      await this.turn(h, text, senderId);
    });
  }

  /**
   * `stop`: session/cancel any turn in flight, then terminate every child the
   * hand owns — including one still being set up (a restore in progress is
   * cancelled: its child is killed and no further child is spawned). Resolves
   * only once every exit is confirmed; otherwise it throws and the hand stays
   * managed, so a retry signals the same processes again.
   */
  async stop(key: string): Promise<void> {
    const h = this.hands.get(key);
    if (!h) return;
    h.stopping = true;
    if (h.conn?.alive && h.turn && h.sessionId) {
      h.conn.notify('session/cancel', { sessionId: h.sessionId });
      this.line(h, '— session/cancel sent (stop)');
      // Give the agent a moment to wind the turn down before the signal.
      await Promise.race([h.chain, h.conn.exited, sleep(2000)]);
    }
    await this.killAll(h);
    if (this.hands.get(key) === h) this.hands.delete(key);
  }

  /** Spawner shutdown: children go; the registry keeps them alive for resume. */
  async shutdown(): Promise<void> {
    await Promise.all([...this.hands.values()].map(async (h) => {
      h.stopping = true;
      await this.killAll(h).catch((err) => log(`${h.key}: shutdown kill failed: ${(err as Error).message}`));
    }));
    this.hands.clear();
  }

  /**
   * Live model switch via ACP session/set_model. `model` undefined keeps the
   * family (effort-only switch); `effort` undefined keeps the stored effort,
   * `default` = agy's default for the family. Resolves to what was set.
   */
  async setModel(entry: BotEntry, model: string | undefined, effort: string | undefined): Promise<{ model: string; effort?: string; modelId: string }> {
    const h = this.hands.get(entry.tmuxSession);
    if (!h?.conn?.alive) throw new Error('its agy process is not running');
    // Effort-only switch: the family stays. A model-only switch keeps the
    // stored effort, unless the id itself names one.
    const { family, effort: idEffort } = splitAgyModel(model ?? h.model);
    if (effort !== undefined && idEffort !== undefined && model && effort !== idEffort) {
      throw new Error(`\`${model}\` already names effort \`${idEffort}\`, not \`${effort}\``);
    }
    const want = effort ?? (model ? idEffort : undefined) ?? h.effort;
    const modelId = resolveAgyModel(h.availableModels, h.agyDefault, family, want);
    await h.conn.request('session/set_model', { sessionId: h.sessionId, modelId }, this.setupTimeout);
    h.model = family;
    h.effort = want === 'default' ? undefined : want;
    h.modelId = modelId;
    this.line(h, `— model set to ${modelId}`);
    return { model: family, effort: h.effort, modelId };
  }

  /** Every Zulip message the spawner sees: a post by an agy hand's bot is
   *  what tells a silent turn from one that answered. */
  onMessage(m: { sender_id: number }): void {
    for (const h of this.hands.values()) {
      if (h.entry.botUserId !== m.sender_id) continue;
      h.lastPostAt = Date.now();
      h.onPost?.();
    }
  }

  /** The turn agy is working on, if any. `tools`: the kinds of its open calls,
   *  undefined where not known. Not their titles: a title is free text and may
   *  hold a whole command. */
  turnInFlight(key: string): { startedAt: number; lastProgressAt: number; tools: (string | undefined)[]; cancelling: boolean } | undefined {
    const h = this.hands.get(key);
    if (!h?.turn || h.stopping) return undefined;
    const { startedAt, lastProgressAt, tools, cancelling } = h.turn;
    return { startedAt, lastProgressAt, tools: [...tools.values()], cancelling: Boolean(cancelling?.()) };
  }

  /**
   * `interrupt`: session/cancel for the turn in flight, and a short wait for
   * its end. The process and the session stay. A turn agy does not end within
   * the cancel grace is abandoned and the hand degraded, as after the watchdog.
   */
  async interrupt(key: string, waitMs = 2000): Promise<{ outcome: 'no-turn' | 'ended' | 'asked' | 'already-asked'; graceMs: number }> {
    const h = this.hands.get(key);
    const turn = h?.turn;
    const graceMs = this.cancelGrace;
    if (!turn?.cancel || !h?.conn?.alive || h.stopping) return { outcome: 'no-turn', graceMs };
    const asked = turn.cancel('was interrupted on request');
    if (await Promise.race([turn.ended, sleep(waitMs).then(() => false)])) return { outcome: 'ended', graceMs };
    return { outcome: asked ? 'asked' : 'already-asked', graceMs };
  }

  /** Epoch ms of the last thing the hand did: now while a turn or a restore is
   *  under way or queued. What was before this run is not known, so it counts
   *  from the restore. undefined: not managed, it has no process. */
  lastWorkAt(key: string): number | undefined {
    const h = this.hands.get(key);
    return h?.queued ? Date.now() : h?.workedAt;
  }

  models(entry: BotEntry): string[] | undefined {
    return this.hands.get(entry.tmuxSession)?.availableModels;
  }

  /** The exact agy model id the hand's session is confirmed on. */
  modelId(key: string): string | undefined {
    return this.hands.get(key)?.modelId;
  }

  /** agy lists this family (or exact id) for the hand's session. */
  offers(entry: BotEntry, model: string): boolean {
    const ids = this.hands.get(entry.tmuxSession)?.availableModels;
    const family = splitAgyModel(model).family;
    return Boolean(ids?.some((id) => id === model || id === family || splitAgyModel(id).family === family));
  }

  /** `peek`: the recent transcript the spawner saw over ACP. */
  peek(key: string, n: number): { lines: string[]; uptimeSec: number; busy: boolean; running: boolean; version?: string; modelId?: string; usage?: unknown; turnUsage?: unknown } | undefined {
    const h = this.hands.get(key);
    if (!h) return undefined;
    const all = h.partial ? [...h.lines, h.partial] : h.lines;
    return {
      lines: all.slice(-n), uptimeSec: Math.round((Date.now() - h.startedAt) / 1000), busy: Boolean(h.turn),
      running: Boolean(h.conn?.alive), version: h.version, modelId: h.modelId, usage: h.usage, turnUsage: h.turnUsage,
    };
  }

  // ── internals ──

  private get setupTimeout(): number {
    return this.d.setupTimeoutMs ?? 120_000;
  }

  private get cancelGrace(): number {
    return this.d.cancelGraceMs ?? 30_000;
  }

  private hand(entry: BotEntry, model: string, workDir: string | undefined, streamName: string): Hand {
    const cwd = workDir ?? this.d.cfg.projectDir;
    return {
      key: entry.tmuxSession, entry, model, cwd,
      mcpServers: agyMcpServers(this.d.cfg, { tmuxSession: entry.tmuxSession, streamName, handDir: entry.handDir, workDir }),
      sessionId: '', procs: new Set(), chain: Promise.resolve(), stopping: false, loading: false, lines: [], partial: '',
      tools: new Map(), exits: [], startedAt: Date.now(), queued: 0, workedAt: Date.now(),
    };
  }

  private enqueue<T>(h: Hand, task: () => Promise<T>): Promise<T> {
    h.queued++;
    const p = h.chain.then(task).finally(() => {
      h.queued--;
      h.workedAt = Date.now();
    });
    h.chain = p.then(() => {}, () => {});
    return p;
  }

  private line(h: Hand, text: string): void {
    for (const l of text.split('\n')) h.lines.push(l);
    if (h.lines.length > MAX_LINES) h.lines.splice(0, h.lines.length - MAX_LINES);
  }

  private flush(h: Hand): void {
    if (h.partial) this.line(h, h.partial);
    h.partial = '';
  }

  /** `agy --version` at every start (agy auto-updates). Never fatal. */
  private async version(h: Hand): Promise<void> {
    try {
      const { child, proc } = this.spawnTracked(h, ['--version'], 'agy --version');
      let out = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => { if (out.length < 1024) out += c; });
      child.stdout?.on('error', () => {});
      try {
        await this.confirmLaunch(h, proc);
      } finally {
        // Released, agy reads EOF; refused, the script exits before exec.
        try { child.stdin?.end(); } catch { /* closed */ }
      }
      if (!(await within(proc.exited, 15_000))) {
        child.kill('SIGKILL');
        // Still tracked if it ignores that too: `stop` keeps trying.
        if (!(await within(proc.exited, 2000))) throw new Error(`agy --version (pid ${child.pid ?? '?'}) did not exit`);
      }
      h.version = out.trim().split('\n')[0]?.slice(0, 200) || undefined;
      log(`${h.key}: agy --version: ${h.version ?? '(no output)'}`);
    } catch (err) {
      if (/agy is not configured|agyHome/.test((err as Error).message) || h.stopping) throw err;
      log(`${h.key}: agy --version failed: ${(err as Error).message}`);
    }
  }

  private async connect(h: Hand, mode: 'new' | 'load'): Promise<void> {
    const { child, proc } = this.spawnTracked(h, agyAcpArgs(this.d.cfg), 'agy acp');
    // h.conn is set only once the session is usable: an exit during setup is
    // a setup failure (thrown below), never an "unexpected exit" to revive.
    // The child itself is owned (h.procs) from this moment, so `stop` can
    // reach it while setup is still in progress.
    const conn: AcpConnection = new AcpConnection(child, {
      onNotification: (method, params) => this.onNotification(h, conn, method, params),
      onRequest: (method, params) => this.onRequest(h, conn, method, params),
      onLog: (line) => log(`${h.key}: ${line}`),
    }, this.d.acpLimits);
    void conn.exited.then((info) => this.onExit(h, conn, info));
    try {
      await this.confirmLaunch(h, proc);
      const init = await conn.request<{ agentCapabilities?: { loadSession?: boolean } }>('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'zulip-cc-spawner', version: '0.1.0' },
      }, this.setupTimeout);
      let result: SessionResult;
      if (mode === 'load') {
        if (!h.sessionId) throw new Error('no stored agy session id to load');
        if (init?.agentCapabilities?.loadSession === false) throw new Error('agy does not advertise loadSession');
        h.loading = true;
        try {
          result = await conn.request<SessionResult>('session/load', { sessionId: h.sessionId, cwd: h.cwd, mcpServers: h.mcpServers }, this.setupTimeout);
        } finally {
          h.loading = false;
        }
        // `null`/`{}` is a legitimate empty load result; anything else is not.
        if (result !== null && !isPlainObject(result)) throw new Error('session/load returned an invalid result');
      } else {
        result = await conn.request<SessionResult>('session/new', { cwd: h.cwd, mcpServers: h.mcpServers }, this.setupTimeout);
        if (!isPlainObject(result) || !result.sessionId || typeof result.sessionId !== 'string') throw new Error('session/new returned no sessionId');
        h.sessionId = result.sessionId;
      }
      await this.selectModel(h, conn, result ?? {}, mode);
      if (!conn.alive) throw new Error('agy acp exited during setup');
      if (h.stopping) throw new Error('hand was stopped during setup');
    } catch (err) {
      await this.killProc(h, proc).catch((killErr) => log(`${h.key}: ${(killErr as Error).message} (still tracked)`));
      throw err;
    }
    h.conn = conn;
    this.line(h, mode === 'load' ? `— session ${h.sessionId} restored (session/load)` : `— session ${h.sessionId} started (session/new)`);
  }

  /** Model selection: ACP `session/set_model` (agy's ACP server registers this
   *  method); validated against the agent's own availableModels when listed.
   *  A hand only becomes promptable on a confirmed model: the session reports
   *  it as current, or set_model succeeded. On a restore, a failure is a
   *  ModelUnconfirmedError (the session itself loaded and its id is kept). */
  private async selectModel(h: Hand, conn: AcpConnection, result: SessionResult, mode: 'new' | 'load'): Promise<void> {
    const models = result.models ?? { availableModels: result.availableModels, currentModelId: result.currentModelId };
    const ids = Array.isArray(models.availableModels)
      ? models.availableModels.map((m) => (typeof m === 'string' ? m : m?.modelId)).filter((m): m is string => typeof m === 'string')
      : undefined;
    if (ids?.length) {
      h.availableModels = ids;
      learnAgyModels(ids);
    }
    const Fail = mode === 'new' ? Error : ModelUnconfirmedError;
    const current = typeof models.currentModelId === 'string' ? models.currentModelId : undefined;
    // A fresh session reports agy's default; a loaded one reports its last
    // model, which only stands in when this run never saw a fresh session.
    if (current && (mode === 'new' || !h.agyDefault)) h.agyDefault = current;
    let modelId: string;
    try {
      modelId = resolveAgyModel(ids, h.agyDefault, h.model, h.effort);
    } catch (err) {
      throw new Fail((err as Error).message);
    }
    if (current === modelId) {
      h.modelId = modelId;
      this.line(h, `— model ${modelId}`);
      return;
    }
    try {
      await conn.request('session/set_model', { sessionId: h.sessionId, modelId }, this.setupTimeout);
      h.modelId = modelId;
      this.line(h, `— model ${modelId}`);
    } catch (err) {
      throw new Fail(`agy could not select model \`${modelId}\`: ${(err as Error).message}`);
    }
  }

  private async turn(h: Hand, text: string, senderId?: number): Promise<void> {
    const conn = h.conn;
    if (!conn?.alive) throw new Error('agy process is not running');
    this.flush(h);
    this.line(h, `> ${text.split('\n')[0].slice(0, 200)}`);
    const now = Date.now();
    let over: (ended: boolean) => void = () => {};
    const turn: Turn = {
      startedAt: now, lastEventAt: now, lastProgressAt: now, setbacks: [], tools: new Map(), ended: new Promise((r) => { over = r; }),
    };
    h.turn = turn;
    const prompt = conn.request<{ stopReason?: string; usage?: unknown }>('session/prompt', {
      sessionId: h.sessionId, prompt: [{ type: 'text', text }],
    });
    const watchdog = this.watchdog(h, conn, turn);
    turn.cancel = watchdog.cancel;
    turn.cancelling = watchdog.fired;
    let silent = false;
    let abandoned = false;
    let failed: AgyFailure | undefined;
    if (senderId !== undefined) this.note(h, noteWrote(this.turns(h), new Map([[senderId, this.nextTime(h)]]), Date.now()));
    try {
      const result = await Promise.race([prompt, watchdog.abandoned]);
      if (result === ABANDONED) {
        // agy ignored session/cancel. This process is never prompted again:
        // detached now, nothing it still sends reaches a turn, and its exit
        // is not one to recover from. Queued prompts are refused from here.
        prompt.catch(() => {});
        abandoned = true;
        if (h.conn === conn) h.conn = undefined;
        h.refusal ??= `its turn ${watchdog.why()} and agy did not end it within ${duration(this.cancelGrace)} of session/cancel`;
        this.flush(h);
        this.line(h, '— turn abandoned (no answer to session/cancel): stopping agy, degrading the hand');
        return;
      }
      if (result?.usage !== undefined) h.turnUsage = result.usage;
      this.flush(h);
      this.line(h, `— turn ended (${result?.stopReason ?? 'unknown'})`);
      silent = turn.setbacks.length > 0 && !watchdog.fired();
      if (result?.stopReason === 'refusal') failed = { reason: 'refusal', refused: true, limit: false, login: false };
      else if (result?.stopReason === 'end_turn' && !watchdog.fired()) this.note(h, noteEnd(this.turns(h), h.entry.model, this.nextTime(h)));
    } catch (err) {
      this.flush(h);
      this.line(h, `— turn failed: ${(err as Error).message}`);
      // A turn the watchdog already cancelled (and announced) is not a second failure.
      if (watchdog.fired()) return;
      if (!(err instanceof AcpError) || REQUEST_ERRORS.has(err.code)) throw err;
      failed = agyFailure(err);
    } finally {
      watchdog.stop();
      if (h.turn === turn) h.turn = undefined;
      // Still in the queue slot: whatever was queued behind it sees the
      // refusal; the user's `stop` + `spawn` reloads the conversation.
      if (abandoned) await this.degrade(h, h.refusal!);
      over(!abandoned);
    }
    if (failed) return this.reportFailure(h, failed);
    // Still in the queue slot: the next turn starts only once this one's
    // post grace is over, so any post seen meanwhile is this turn's.
    if (silent) await this.reportSilentTurn(h, turn);
  }

  /** Now, but later than the end noted last: the record takes each time once (a
   *  log may be read twice), and two turns can end within a millisecond. */
  private nextTime(h: Hand): number {
    return Math.max(Date.now(), Date.parse(h.entry.turns?.upTo ?? '') + 1 || 0);
  }

  private turns(h: Hand): TurnRecord {
    return h.entry.turns ?? newTurnRecord(h.startedAt);
  }

  private note(h: Hand, turns: TurnRecord): void {
    try {
      this.d.registry.update(h.entry, { turns });
    } catch (err) {
      log(`${h.key}: could not write to its record of turns: ${(err as Error).message}`);
    }
  }

  /** The turn ended on an error that agy answered with: the same notice, and
   *  the same rule for whom it mentions, as for the other engines. */
  private async reportFailure(h: Hand, what: AgyFailure): Promise<void> {
    if (h.stopping || this.hands.get(h.key) !== h) return;
    const now = this.nextTime(h);
    const failure = { ...what, at: now, resumes: false, past: false };
    const turns = noteEnd(this.turns(h), h.entry.model, now, failure);
    const mentions = whoWaits({ ...h.entry, turns }, false, this.d.spawnerId?.(), now);
    this.note(h, noteMentions(turns, mentions, now));
    await this.d.notifier.postHome(h.entry, turnErrorNotice({ name: shortName(h.entry), engine: 'agy', hand: this.d.registry.commandTarget(h.entry), failure, mentions, now }))
      .catch((err) => log(`${h.key}: turn error notice failed: ${(err as Error).message}`));
  }

  /**
   * A turn that ended after a refused permission or a failed tool call, with
   * no Zulip post by the hand since it began, would otherwise leave its topic
   * silent: one line there says what stopped it. The hand's own post may
   * reach the spawner's event queue just after the turn ends, hence the grace;
   * it is awaited in the turn's queue slot (ending early on the post), so no
   * later turn — and no later turn's post — overlaps it.
   */
  private async reportSilentTurn(h: Hand, turn: Turn): Promise<void> {
    const posted = () => h.lastPostAt !== undefined && h.lastPostAt >= turn.startedAt;
    if (!posted()) {
      await new Promise<void>((resolve) => {
        // Not unref'd: a turn is waiting on it.
        const timer = setTimeout(resolve, this.d.postGraceMs ?? 3000);
        h.onPost = () => { clearTimeout(timer); resolve(); };
      });
      h.onPost = undefined;
    }
    if (h.stopping || this.hands.get(h.key) !== h || posted()) return;
    const last = turn.setbacks.at(-1)!;
    const more = turn.setbacks.length > 1 ? ` (+${turn.setbacks.length - 1} more — see \`peek\`)` : '';
    const notice = silentTurnNotice(h.entry.personaName, last, more);
    this.line(h, `— no post this turn; notice sent: ${last}`);
    void this.d.notifier.postHome(h.entry, notice).catch((err) => log(`${h.key}: silent-turn notice failed: ${(err as Error).message}`));
  }

  /**
   * Per-turn hang guard: no ACP event (session/update, agent request) for
   * `agyTurnIdleMs` while none of the turn's tool calls is running, or the
   * turn older than `agyTurnMaxMs`, ⇒ session/cancel and a notice in the
   * hand's topic. If the turn does not end within the cancel grace it is
   * abandoned: `turn` then stops that process and degrades the hand.
   */
  private watchdog(h: Hand, conn: AcpConnection, turn: Turn) {
    const idleMs = this.d.cfg.agyTurnIdleMs ?? AGY_TURN_IDLE_DEFAULT_MS;
    const maxMs = this.d.cfg.agyTurnMaxMs ?? 0;
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    let fired = false;
    let reason = '';
    let abandon: (v: typeof ABANDONED) => void = () => {};
    const abandoned = new Promise<typeof ABANDONED>((r) => { abandon = r; });
    const fire = (why: string, notify = true) => {
      fired = true;
      reason = why;
      log(`${h.key}: ${why} — session/cancel`);
      this.flush(h);
      this.line(h, `— ${why}: session/cancel sent`);
      if (conn.alive) conn.notify('session/cancel', { sessionId: h.sessionId });
      if (notify) void this.d.notifier.postHome(h.entry,
        `⏱️ **${h.entry.personaName}** (agy) ${why}, so the spawner asked agy to cancel the turn. Once it has ended, mention it again to continue. ` +
        `If agy does not end the turn within ${duration(this.cancelGrace)}, the spawner will try to stop its process and degrade the hand instead (a second notice says whether that worked).`)
        .catch((err) => log(`${h.key}: watchdog notice failed: ${(err as Error).message}`));
      timer = setTimeout(() => { if (!done) abandon(ABANDONED); }, this.cancelGrace);
      timer.unref?.();
    };
    const check = () => {
      if (done || fired) return;
      const now = Date.now();
      // A tool call still running may be silent for as long as it takes.
      const working = turn.tools.size > 0;
      if (idleMs > 0 && !working && now - turn.lastEventAt >= idleMs) return fire(`made no progress for ${duration(idleMs)}`);
      if (maxMs > 0 && now - turn.startedAt >= maxMs) return fire(`reached the ${duration(maxMs)} turn limit`);
      // While working, look again an idle period later: the event that ends
      // the tool call moves lastEventAt, so idleness counts from there.
      const idleAt = idleMs > 0 ? (working ? now : turn.lastEventAt) + idleMs : Infinity;
      const next = Math.min(idleAt, maxMs > 0 ? turn.startedAt + maxMs : Infinity);
      if (next === Infinity) return;
      timer = setTimeout(check, Math.max(1, next - now));
      timer.unref?.();
    };
    check();
    return {
      abandoned,
      fired: () => fired,
      cancel: (why: string): boolean => {
        if (done || fired) return false;
        if (timer) clearTimeout(timer);
        fire(why, false);
        return true;
      },
      why: () => reason,
      stop: () => { done = true; if (timer) clearTimeout(timer); },
    };
  }

  private onNotification(h: Hand, conn: AcpConnection, method: string, params: unknown): void {
    if (method !== 'session/update') return;
    // Only the hand's current connection speaks for the turn in flight: a
    // child that is being set up, or was detached, never credits a turn.
    const turn = conn === h.conn ? h.turn : undefined;
    if (turn) turn.lastEventAt = Date.now();
    const update = (params as { update?: Record<string, unknown> })?.update;
    if (turn && update?.sessionUpdate !== 'usage_update') turn.lastProgressAt = Date.now();
    // History replayed by session/load is the restored context, not new
    // output; anything from a child that is not (yet) the hand's is ignored.
    if (!update || h.loading || conn !== h.conn) return;
    const kind = update.sessionUpdate;
    if (kind !== 'usage_update') h.workedAt = Date.now();
    if (kind === 'agent_message_chunk') {
      const content = update.content as { type?: string; text?: string } | undefined;
      if (content?.type === 'text' && typeof content.text === 'string') {
        const parts = (h.partial + content.text).split('\n');
        h.partial = parts.pop() ?? '';
        for (const p of parts) this.line(h, p);
      }
    } else if (kind === 'tool_call') {
      this.flush(h);
      const id = String(update.toolCallId ?? '');
      const title = String(update.title ?? update.kind ?? 'tool');
      const status = update.status;
      h.tools.set(id, title);
      if (toolRunning(status)) turn?.tools.set(id, toolKind(update.kind));
      else turn?.tools.delete(id);
      if (status === 'failed') turn?.setbacks.push(`\`${toolName(title)}\` failed`);
      this.line(h, `🔧 ${title}${status ? ` [${String(status)}]` : ''}`);
    } else if (kind === 'tool_call_update') {
      const status = update.status;
      const call = String(update.toolCallId ?? '');
      if (status !== undefined && !toolRunning(status)) turn?.tools.delete(call);
      else if (update.kind !== undefined && turn?.tools.has(call)) turn.tools.set(call, toolKind(update.kind));
      if (status === 'completed' || status === 'failed') {
        this.flush(h);
        const id = String(update.toolCallId ?? '');
        const title = String(update.title ?? h.tools.get(id) ?? id);
        this.line(h, `   ↳ ${title}: ${String(status)}`);
        h.tools.delete(id);
        if (status === 'failed') turn?.setbacks.push(`\`${toolName(title)}\` failed`);
      }
    } else if (kind === 'usage_update') {
      h.usage = Object.fromEntries(Object.entries(update).filter(([k]) => k !== 'sessionUpdate'));
    }
  }

  /** Agent → client requests. Permission prompts follow `agyPermission`
   *  (default allow, as every hand runs today) and are logged. Only the
   *  matching *_once option is ever selected — never a persistent
   *  allow_always/reject_always — and only if it carries an optionId;
   *  otherwise the request is cancelled. */
  private async onRequest(h: Hand, conn: AcpConnection, method: string, params: unknown): Promise<unknown> {
    // As for notifications: a request from any other child credits no turn.
    const turn = conn === h.conn ? h.turn : undefined;
    if (turn) turn.lastEventAt = turn.lastProgressAt = Date.now();
    if (method !== 'session/request_permission') throw methodNotFound(method);
    const p = params as { toolCall?: { title?: string; kind?: string }; options?: unknown } | null;
    const policy = this.d.cfg.agyPermission ?? 'allow';
    const want = policy === 'allow' ? 'allow_once' : 'reject_once';
    const options = Array.isArray(p?.options) ? p.options : [];
    const chosen = options.find((o): o is { optionId: string; kind: string } =>
      isPlainObject(o) && o.kind === want && typeof o.optionId === 'string' && o.optionId !== '');
    const title = String(p?.toolCall?.title ?? p?.toolCall?.kind ?? 'tool');
    const stray = conn === h.conn ? '' : ' (from an agy process no longer in use)';
    log(`${h.key}: permission request "${title.slice(0, 200)}" → ${chosen ? chosen.optionId : 'cancelled'} (policy ${policy})${stray}`);
    this.flush(h);
    this.line(h, `🔐 ${title.slice(0, 200)} → ${chosen ? chosen.optionId : 'cancelled'} (policy ${policy})${stray}`);
    if (policy !== 'allow' || !chosen) {
      turn?.setbacks.push(policy === 'allow' ? `\`${toolName(title)}\` refused (agy offered no allow-once option)` : `\`${toolName(title)}\` refused by policy`);
    }
    return chosen ? { outcome: { outcome: 'selected', optionId: chosen.optionId } } : { outcome: { outcome: 'cancelled' } };
  }

  private onExit(h: Hand, conn: AcpConnection, info: { code: number | null; signal: NodeJS.Signals | null }): void {
    if (h.conn !== conn) return; // a setup failure already handled it
    h.conn = undefined;
    if (h.stopping) return;
    log(`${h.key}: agy acp exited unexpectedly (code ${info.code ?? '-'}, signal ${info.signal ?? '-'})`);
    this.flush(h);
    this.line(h, `— agy acp exited (code ${info.code ?? '-'}, signal ${info.signal ?? '-'})`);
    const budget = this.d.restartBudget ?? { max: 3, windowMs: 10 * 60_000 };
    const now = Date.now();
    h.exits = [...h.exits.filter((t) => now - t < budget.windowMs), now];
    if (h.exits.length > budget.max) {
      // Refuse now: prompts already queued must not revive it first.
      const reason = `its agy process exited ${h.exits.length} times within ${Math.round(budget.windowMs / 60_000)} minutes`;
      h.refusal = reason;
      void this.enqueue(h, () => this.degrade(h, reason));
      return;
    }
    void this.enqueue(h, () => this.revive(h, 'its agy process exited'));
  }

  /**
   * Respawn + session/load. Failure degrades; it never starts a new session.
   * The session is only loaded once every child the hand owned is confirmed
   * gone (a closed connection's child may still be running): otherwise two
   * agy processes would work on one conversation, so the hand degrades.
   */
  private async revive(h: Hand, why: string): Promise<void> {
    if (h.stopping || h.entry.degraded || h.refusal || h.conn?.alive) return;
    try {
      await this.killAll(h);
    } catch (err) {
      if (h.stopping) return;
      await this.degrade(h, `${why}, and it could not be confirmed stopped (${(err as Error).message}), so its conversation was not loaded again`);
      return;
    }
    // Waiting for that exit may have spent the restart budget, or met a stop.
    if (h.stopping || h.entry.degraded || h.refusal || h.conn?.alive) return;
    log(`${h.key}: restoring session ${h.sessionId || '(none)'} — ${why}`);
    try {
      await this.version(h);
      await this.connect(h, 'load');
    } catch (err) {
      if (h.stopping) return; // stop cancelled the restore: not a degradation
      await this.degrade(h, err instanceof ModelUnconfirmedError
        ? `${why}; its session was restored, but ${err.message}, so it is not prompted on a model nobody chose`
        : `${why} and its conversation could not be restored (${(err as Error).message})`);
    }
  }

  private async degrade(h: Hand, reason: string): Promise<void> {
    // A retired (stopped/replaced) hand gets no notice.
    if (h.entry.degraded || h.stopping || this.hands.get(h.key) !== h) return;
    h.refusal = reason;
    log(`${h.key}: degraded — ${reason}`);
    this.line(h, `— degraded: ${reason}`);
    let unconfirmed = '';
    await this.killAll(h).catch((err) => {
      log(`${h.key}: ${(err as Error).message} (still tracked; stop retries)`);
      unconfirmed = `Its agy process could not be confirmed stopped (${(err as Error).message}); \`stop\` retries, and the conversation is not loaded anywhere else until it succeeds. `;
    });
    try {
      this.d.registry.update(h.entry, { degraded: reason });
    } catch (err) {
      log(`${h.key}: could not record degraded state: ${(err as Error).message}`);
      h.entry.degraded = reason;
    }
    const target = this.d.registry.commandTarget(h.entry);
    await this.d.notifier.postHome(h.entry,
      `⚠️ **${h.entry.personaName}** (agy) is degraded: ${reason}. ${unconfirmed}No new session was started in its place, so mentions are not delivered. ` +
      `\`stop ${target}\` then \`spawn ${h.entry.model}${h.entry.effort ? ` effort=${h.entry.effort}` : ''} name=${target}\` retries the restore.`).catch((err) => log(`${h.key}: degraded notice failed: ${(err as Error).message}`));
  }

  /** Spawn and own a child; refused once the hand is stopping. */
  private spawnTracked(h: Hand, agyArgs: string[], label: string): { child: AcpChild; proc: Proc } {
    if (h.stopping) throw new Error('hand was stopped');
    const { cmd, args } = agyArgv(this.d.cfg, h.cwd, agyArgs);
    const child = this.spawn(cmd, args);
    // A stream error on a child's pipe (EPIPE after it exits, …) is never an
    // uncaught exception in the daemon; the connection reports its own.
    child.stdin?.on('error', (err) => log(`${h.key}: ${label} stdin: ${err.message}`));
    child.stderr?.on('error', () => {});
    const proc: Proc = {
      child, label, done: false, exited: Promise.resolve(), launcherExited: false, launch: readLaunch(child),
      // Read while it is our unreaped child: the pid can only be the launcher's.
      launcherStart: child.pid === undefined ? undefined : procStat(child.pid)?.start, members: new Map(),
    };
    proc.exited = new Promise<void>((resolve) => {
      const fin = () => {
        proc.launcherExited = true;
        this.gone(h, proc);
        resolve();
      };
      child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        proc.exit = { code, signal };
        this.recordSession(proc);
        fin();
      });
      // Without a pid the process never started (no 'exit' will come); with
      // one, an 'error' (e.g. a failed kill) is not evidence of exit.
      child.on('error', () => { if (child.pid === undefined) fin(); });
    });
    h.procs.add(proc);
    return { child, proc };
  }

  /**
   * The launch handshake, spawner side: read the record from fd 3, verify it
   * — the process it names is alive now with that start time, in the
   * launcher's own process group (so its exit can be confirmed later) — and
   * only then write the go that lets the script exec agy. `owner` is set
   * before the go is written: from that write on, agy may be running and is
   * known by pid and start time. Anything else throws without a go, and the
   * script exits without ever running agy.
   */
  private async confirmLaunch(h: Hand, proc: Proc): Promise<void> {
    const { child } = proc;
    if (child.pid === undefined) return; // in-process child: nothing to release
    const launch = await Promise.race([proc.launch, sleep(this.setupTimeout).then(() => undefined)]);
    if (!launch) {
      throw new Error(`its launcher (process ${child.pid}) gave no launch record on fd 3 (with sudo: does sudoers allow \`closefrom_override\` for \`sudo -C\`?), so agy was not started`);
    }
    if (launch.pgid !== child.pid) {
      throw new Error(`agy would run outside its launcher's process group (${launch.pgid}, not ${child.pid}; sudo with a pty?), so its exit could not be confirmed; agy was not started`);
    }
    const now = procStat(launch.pid);
    if (proc.launcherExited || now?.start !== launch.start || now.pgid !== launch.pgid) {
      throw new Error(`the launch record names process ${launch.pid}, which is not waiting in its launcher's group, so agy was not started`);
    }
    if (h.stopping) throw new Error('hand was stopped');
    const stdin = child.stdin;
    if (!stdin?.writable) throw new Error('its launcher\'s stdin is closed, so agy was not started');
    proc.owner = launch;
    proc.members.set(launch.pid, launch.start);
    stdin.write(LAUNCH_GO);
  }

  /**
   * The launcher just exited (and was reaped): until now its pid held its
   * session and process group for this launch, so what is in that session
   * this instant is of this launch. Recorded by pid and start time, it stays
   * provable after the group has lost every process the spawner knew of.
   */
  private recordSession(proc: Proc): void {
    const pid = proc.child.pid;
    // A process holding the pid already means the session is long gone.
    if (pid === undefined || present(pid)) return;
    for (const m of sessionMembers(pid) ?? []) proc.members.set(m.pid, m.start);
  }

  /**
   * The launcher's process group is still this launch's own, proven now: the
   * launcher is our unreaped child, or a process known to be of this launch
   * (same start time) is alive and in it — a group number cannot be reused
   * while it has a member. A group number that is merely present is not
   * proof: once the launch's processes are gone, it may be anybody's.
   */
  private groupOwned(proc: Proc): boolean {
    const pid = proc.child.pid;
    if (pid === undefined) return false;
    if (!proc.launcherExited) return true;
    return this.known(proc).some(([p, start]) => {
      const st = procStat(p);
      return st !== undefined && st.start === start && st.pgid === pid;
    });
  }

  /** Every process known to be of this launch, as [pid, start time]. */
  private known(proc: Proc): [number, string][] {
    const all = new Map(proc.members);
    const pid = proc.child.pid;
    if (pid !== undefined && proc.launcherStart !== undefined) all.set(pid, proc.launcherStart);
    return [...all];
  }

  /**
   * What of a child may still run — its process group, and any process known
   * to be of the launch (agy's own pid, what was in the launcher's session as
   * it exited) — and what may be killed this instant: the group (as a
   * negative pid) only while `groupOwned` proves it is ours, and a known pid
   * only while its start time still matches. An unreadable start time, or a
   * group that can no longer be tied to the launch, counts as running but is
   * never signalled.
   */
  private leftovers(proc: Proc): { running: boolean; kill: number[] } {
    const pid = proc.child.pid;
    if (pid === undefined) return { running: false, kill: [] };
    const kill: number[] = [];
    let running = false;
    // Once the launcher is reaped, a process holding its pid is a newcomer:
    // that pid could only be reused after our group emptied.
    if (present(-pid) && !(proc.launcherExited && present(pid))) {
      running = true;
      if (this.groupOwned(proc)) kill.push(-pid);
    }
    for (const [p, start] of proc.members) {
      if (p === pid || !present(p)) continue;
      const now = procStat(p)?.start;
      if (now === undefined || now === start) running = true;
      if (now === start) kill.push(p);
    }
    return { running, kill };
  }

  /**
   * Confirmed gone (and released): the launcher exited and nothing of the
   * launch is left — its group is empty and every process known to be of it
   * (agy by its verified record, once released) is gone. A launch that was
   * never released never ran agy (the script cannot exec it without the go),
   * however the launcher ended.
   */
  private gone(h: Hand, proc: Proc): boolean {
    if (proc.done) return true;
    if (!proc.launcherExited || this.leftovers(proc).running) return false;
    proc.done = true;
    h.procs.delete(proc);
    return true;
  }

  /** Waits up to `ms` for `gone`. */
  private async settle(h: Hand, proc: Proc, ms: number): Promise<boolean> {
    const end = Date.now() + ms;
    if (!(await within(proc.exited, ms))) return false;
    for (;;) {
      if (this.gone(h, proc)) return true;
      if (Date.now() >= end) return false;
      await sleep(20);
    }
  }

  /**
   * SIGKILL what is left: agy runs as the agents user, which the spawner can
   * only signal through sudo. Targets are proven right before each signal:
   * here in the same synchronous step, and across sudo by AGY_KILL_SH itself
   * (never a bare number chosen before the hop).
   */
  private async forceKill(h: Hand, proc: Proc): Promise<void> {
    const targets = this.leftovers(proc).kill;
    if (!targets.length) return;
    if (this.d.forceKill) return this.d.forceKill(targets);
    for (const t of targets) {
      try { process.kill(t, 'SIGKILL'); } catch { /* not ours to signal, or gone */ }
    }
    const user = this.d.cfg.agentsUser;
    const pid = proc.child.pid;
    if (!user || pid === undefined) return;
    // `kill` fails for any target it may not signal (sudo itself is in the
    // group); what counts is what is left afterwards.
    await (this.d.host ?? new SudoHost(user)).exec('sh', ['-c', AGY_KILL_SH, 'agy-kill', String(pid), ...this.known(proc).flat().map(String)])
      .catch((err) => log(`${h.key}: kill as ${user}: ${String((err as Error).message).split('\n')[0]}`));
  }

  /** SIGTERM, then SIGKILL; resolves only once the child is confirmed gone. */
  private async killProc(h: Hand, proc: Proc): Promise<void> {
    if (this.gone(h, proc)) return;
    if (!proc.launcherExited) {
      try { proc.child.stdin?.end(); } catch { /* closed */ }
      try { proc.child.kill('SIGTERM'); } catch { /* reported below */ }
      if (await this.settle(h, proc, this.d.stopTimeoutMs ?? 5000)) return;
      try { proc.child.kill('SIGKILL'); } catch { /* reported below */ }
    }
    // SIGKILL cannot be relayed by sudo: what is left gets it directly.
    await this.forceKill(h, proc);
    if (await this.settle(h, proc, 2000)) return;
    const pid = proc.child.pid ?? '?';
    if (!proc.launcherExited) throw new Error(`${proc.label} process ${pid} did not exit`);
    const left = this.leftovers(proc);
    if (left.running && !left.kill.length) {
      // Nothing left can be proven to be of this launch, so nothing is
      // signalled, now or on a retry: only its going away on its own, or an
      // operator, can settle it.
      throw new Error(`${proc.label} process ${pid} exited, but its process group (or a process of the launch) is still present and can no longer be tied to this launch, so the spawner will not signal it. `
        + `\`stop\` succeeds once it is gone; otherwise an operator must check for leftover agy processes of the agents user, end them, and restart the spawner's service (stopping the service ends every process it started; a bare restart of the spawner process does not)`);
    }
    throw new Error(`${proc.label} process ${pid} exited, but agy or its process group did not exit`);
  }

  /** Every child the hand owns, including one mid-setup. Throws unless all are gone. */
  private async killAll(h: Hand): Promise<void> {
    const results = await Promise.allSettled([...h.procs].map((p) => this.killProc(h, p)));
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length || h.procs.size) {
      throw new Error(failed.map((f) => (f.reason as Error).message).join('; ') || `${h.procs.size} agy process(es) did not exit`);
    }
  }
}

/** ACP tool call statuses that mean "still running" (a call starts pending, also when no status is given). */
const toolRunning = (status: unknown) => status === undefined || status === 'pending' || status === 'in_progress';

/** A signal-0 probe: false only for "no such process" (EPERM: someone else's, still there). */
function present(target: number): boolean {
  try {
    process.kill(target, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** A process's group, session and start time (clock ticks since boot) — one read — or undefined if unreadable. */
function procStat(pid: number): { pgid: number; sid: number; start: string } | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = stat.slice(stat.lastIndexOf(') ') + 2).split(' ');
    return f[19] === undefined ? undefined : { pgid: Number(f[2]), sid: Number(f[3]), start: f[19] };
  } catch {
    return undefined;
  }
}

/** Every process in session `sid`, or undefined if /proc cannot be listed. */
function sessionMembers(sid: number): { pid: number; start: string }[] | undefined {
  let names: string[];
  try {
    names = readdirSync('/proc');
  } catch {
    return undefined;
  }
  const out: { pid: number; start: string }[] = [];
  for (const n of names) {
    if (!/^\d+$/.test(n)) continue;
    const st = procStat(Number(n));
    if (st?.sid === sid) out.push({ pid: Number(n), start: st.start });
  }
  return out;
}

const LAUNCH_RECORD = /^agy-acp-launch ([1-9]\d*) ([1-9]\d*) ([1-9]\d*) (\d+)\n$/;

/**
 * The launch record from the launcher's fd 3, a pipe nothing else writes:
 * its first line must be exactly the record, else there is none. Settles
 * undefined if fd 3 closes (or errors) before a whole line arrived.
 */
function readLaunch(child: AgyChild): Promise<Launch | undefined> {
  const fd3 = child.stdio?.[3] as Readable | null | undefined;
  if (child.pid === undefined || !fd3 || typeof fd3.on !== 'function') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let buf = '';
    const finish = (launch?: Launch) => {
      fd3.off('data', onData);
      fd3.off('end', onEnd);
      fd3.off('close', onEnd);
      // Its only line is read: nothing more is wanted from it.
      fd3.destroy();
      resolve(launch);
    };
    const onData = (chunk: Buffer | string) => {
      buf += String(chunk);
      const nl = buf.indexOf('\n');
      if (nl < 0 && buf.length <= 256) return;
      const m = LAUNCH_RECORD.exec(buf.slice(0, nl + 1));
      finish(m ? { pid: Number(m[1]), pgid: Number(m[2]), sid: Number(m[3]), start: m[4] } : undefined);
    };
    const onEnd = () => finish(undefined);
    fd3.on('error', () => {});
    fd3.on('data', onData);
    fd3.once('end', onEnd);
    fd3.once('close', onEnd);
  });
}

interface SessionResult {
  sessionId?: string;
  models?: { availableModels?: (string | { modelId?: string })[]; currentModelId?: string };
  availableModels?: (string | { modelId?: string })[];
  currentModelId?: string;
}

const ABANDONED = Symbol('abandoned');

/** The kinds of tool call that ACP defines and that say something (`other` does not). */
const TOOL_KINDS = new Set(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode']);
const toolKind = (kind: unknown): string | undefined => (typeof kind === 'string' && TOOL_KINDS.has(kind) ? kind : undefined);

/** A tool title fit for one inline code span. */
const toolName = (title: string) => {
  const t = title.replace(/`/g, "'").replace(/\s+/g, ' ').trim() || 'tool';
  return t.length > 80 ? `${t.slice(0, 79)}…` : t;
};

/** The home-topic line for a turn that ended silently after a setback. */
export const silentTurnNotice = (personaName: string, setback: string, more = '') =>
  `⚠️ **${personaName}** (agy) turn ended: ${setback}${more}. It posted nothing this turn — mention it to continue.`;

/**
 * `peek`'s usage figures as `key value` pairs (nested keys dotted), cut only
 * between whole pairs: what does not fit `budget` is counted, never sliced.
 */
export function usageSummary(usage: unknown, budget = 120): string {
  const pairs: string[] = [];
  const clean = (x: string) => x.replace(/[`\r\n]+/g, ' ').trim();
  const walk = (v: unknown, path: string) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, path ? `${path}.${i}` : String(i)));
    else if (typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${clean(k)}` : clean(k));
    else pairs.push(path ? `${path} ${clean(String(v))}` : clean(String(v)));
  };
  walk(usage, '');
  const shown: string[] = [];
  let length = 0;
  for (const p of pairs) {
    const add = (shown.length ? 2 : 0) + p.length;
    if (length + add > budget) break;
    shown.push(p);
    length += add;
  }
  const rest = pairs.length - shown.length;
  return [...shown, ...(rest ? [`+${rest} more`] : [])].join(', ') || '(none)';
}
const duration = (ms: number) => (ms % 60_000 === 0 ? `${ms / 60_000} min` : ms >= 60_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 100) / 10}s`);
const sleep = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); });
/** true if `p` settles within `ms`. */
const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => true, () => true), sleep(ms).then(() => false)]);
const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Startup failures, phrased for the spawn reply (actions passes `agy …` through). */
function startError(err: unknown, resume: boolean, cfg: SpawnerConfig): Error {
  const e = err as Error;
  if (/^agy is not configured/.test(e.message)) return e;
  // ACP "auth_required" (-32000): the login in agyHome is missing or expired.
  if (e instanceof AcpError && e.code === -32000) {
    return new Error(`agy needs login: an operator must log agy in with HOME=${cfg.agyHome} as the agents user before retrying.`);
  }
  if (resume && e instanceof ModelUnconfirmedError) {
    return new Error(`agy restored the previous conversation but could not confirm its model (${e.message}); nothing was sent to it and the session id is kept — retry, or revive it with a model agy offers.`);
  }
  if (resume) {
    return new Error(`agy could not restore the previous conversation (${e.message}); no new session was started in its place — \`delete\` the hand or spawn a new name for a fresh one.`);
  }
  return new Error(`agy startup failed: ${e.message}`);
}
