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
import { join } from 'node:path';
import { AcpConnection, AcpError, methodNotFound, type AcpChild, type AcpLimits } from './acp.js';
import { AGY_EFFORTS, learnAgyModels, splitAgyModel } from './commands.js';
import { validateAgyConfig, type SpawnerConfig } from './config.js';
import { handPaths, renderBridgeConfig } from './handfiles.js';
import type { Notifier } from './notifier.js';
import type { BotEntry, Registry } from './registry.js';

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
 * `cd` into the workdir, source the operator env file (as for codex), then
 * exec agy with agy's own HOME/XDG. Positional args only: nothing is
 * interpolated into the script.
 */
export const AGY_LAUNCH_SH = 'cd "$1" || exit 97; f=$2; shift 2; if [ -n "$f" ]; then set -a; . "$f" || exit 98; set +a; fi; exec env "$@"';

export function agyArgv(cfg: SpawnerConfig, cwd: string, agyArgs: string[]): { cmd: string; args: string[] } {
  if (!cfg.agyHome) throw new Error('agy is not configured: set agyHome (the agy login HOME) in the spawner config');
  // Re-checked at every launch: a symlink changed after startup counts too.
  validateAgyConfig(cfg);
  const env = Object.entries(agyHomeEnv(cfg.agyHome)).map(([k, v]) => `${k}=${v}`);
  const inner = ['sh', '-c', AGY_LAUNCH_SH, 'agy-acp', cwd, cfg.agentsEnvFile ?? '', ...env, cfg.agyBin ?? 'agy', ...agyArgs];
  // Same one-way switch as SudoHost: hands' processes never run as the spawner.
  return cfg.agentsUser ? { cmd: 'sudo', args: ['-n', '-H', '-u', cfg.agentsUser, '--', ...inner] } : { cmd: inner[0], args: inner.slice(1) };
}

export type AgySpawn = (cmd: string, args: string[]) => AcpChild;
const defaultSpawn: AgySpawn = (cmd, args) => nodeSpawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });

const log = (msg: string) => console.log(`${new Date().toISOString()} [agy] ${msg}`);
const MAX_LINES = 500;

/** One session/prompt in flight. `setbacks`: permissions refused and tool
 *  calls failed during it, for the notice when it ends without a post. */
interface Turn { startedAt: number; lastEventAt: number; setbacks: string[] }

/** A child the hand owns, from spawn until its exit is confirmed. */
interface Proc { child: AcpChild; label: string; done: boolean; exited: Promise<void> }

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
    this.spawn = d.spawn ?? defaultSpawn;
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
  prompt(entry: BotEntry, text: string): Promise<void> {
    const h = this.hands.get(entry.tmuxSession);
    if (!h) return Promise.reject(new Error(`no agy process is managed for ${entry.tmuxSession}`));
    return this.enqueue(h, async () => {
      const refusal = h.entry.degraded ?? h.refusal;
      if (refusal) throw new Error(`hand is degraded: ${refusal}`);
      if (h.stopping) throw new Error('hand is stopping');
      if (!h.conn?.alive) await this.revive(h, 'its agy process was not running');
      if (!h.conn?.alive) throw new Error(h.entry.degraded ? `hand is degraded: ${h.entry.degraded}` : 'agy process is not running');
      await this.turn(h, text);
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

  private hand(entry: BotEntry, model: string, workDir: string | undefined, streamName: string): Hand {
    const cwd = workDir ?? this.d.cfg.projectDir;
    return {
      key: entry.tmuxSession, entry, model, cwd,
      mcpServers: agyMcpServers(this.d.cfg, { tmuxSession: entry.tmuxSession, streamName, handDir: entry.handDir, workDir }),
      sessionId: '', procs: new Set(), chain: Promise.resolve(), stopping: false, loading: false, lines: [], partial: '',
      tools: new Map(), exits: [], startedAt: Date.now(),
    };
  }

  private enqueue<T>(h: Hand, task: () => Promise<T>): Promise<T> {
    const p = h.chain.then(task);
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
      try { child.stdin?.end(); } catch { /* closed */ }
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
      onRequest: (method, params) => this.onRequest(h, method, params),
      onLog: (line) => log(`${h.key}: ${line}`),
    }, this.d.acpLimits);
    void conn.exited.then((info) => this.onExit(h, conn, info));
    try {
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
      await this.killProc(proc).catch((killErr) => log(`${h.key}: ${(killErr as Error).message} (still tracked)`));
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

  private async turn(h: Hand, text: string): Promise<void> {
    const conn = h.conn;
    if (!conn?.alive) throw new Error('agy process is not running');
    this.flush(h);
    this.line(h, `> ${text.split('\n')[0].slice(0, 200)}`);
    const turn: Turn = { startedAt: Date.now(), lastEventAt: Date.now(), setbacks: [] };
    h.turn = turn;
    const prompt = conn.request<{ stopReason?: string; usage?: unknown }>('session/prompt', {
      sessionId: h.sessionId, prompt: [{ type: 'text', text }],
    });
    const watchdog = this.watchdog(h, conn, turn);
    let silent = false;
    try {
      const result = await Promise.race([prompt, watchdog.abandoned]);
      if (result === ABANDONED) {
        // agy ignored session/cancel: the queue moves on; its late reply (if
        // any) is dropped. The child and session stay up.
        prompt.catch(() => {});
        this.flush(h);
        this.line(h, '— turn abandoned (no answer to session/cancel)');
        return;
      }
      if (result?.usage !== undefined) h.turnUsage = result.usage;
      this.flush(h);
      this.line(h, `— turn ended (${result?.stopReason ?? 'unknown'})`);
      silent = turn.setbacks.length > 0 && !watchdog.fired();
    } catch (err) {
      this.flush(h);
      this.line(h, `— turn failed: ${(err as Error).message}`);
      // A turn the watchdog already cancelled (and announced) is not a second failure.
      if (watchdog.fired()) return;
      throw err;
    } finally {
      watchdog.stop();
      if (h.turn === turn) h.turn = undefined;
    }
    // Still in the queue slot: the next turn starts only once this one's
    // post grace is over, so any post seen meanwhile is this turn's.
    if (silent) await this.reportSilentTurn(h, turn);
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
   * `agyTurnIdleMs`, or the turn older than `agyTurnMaxMs`, ⇒ session/cancel
   * and a notice in the hand's topic. The child and session stay alive; if
   * the turn does not end within the cancel grace it is abandoned locally.
   */
  private watchdog(h: Hand, conn: AcpConnection, turn: Turn) {
    const idleMs = this.d.cfg.agyTurnIdleMs ?? AGY_TURN_IDLE_DEFAULT_MS;
    const maxMs = this.d.cfg.agyTurnMaxMs ?? 0;
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    let fired = false;
    let abandon: (v: typeof ABANDONED) => void = () => {};
    const abandoned = new Promise<typeof ABANDONED>((r) => { abandon = r; });
    const fire = (why: string) => {
      fired = true;
      log(`${h.key}: ${why} — session/cancel`);
      this.flush(h);
      this.line(h, `— ${why}: session/cancel sent`);
      if (conn.alive) conn.notify('session/cancel', { sessionId: h.sessionId });
      void this.d.notifier.postHome(h.entry,
        `⏱️ **${h.entry.personaName}** (agy) ${why}, so its turn was cancelled. The hand and its session stay up — mention it again to continue.`)
        .catch((err) => log(`${h.key}: watchdog notice failed: ${(err as Error).message}`));
      timer = setTimeout(() => { if (!done) abandon(ABANDONED); }, this.d.cancelGraceMs ?? 30_000);
      timer.unref?.();
    };
    const check = () => {
      if (done || fired) return;
      const now = Date.now();
      if (idleMs > 0 && now - turn.lastEventAt >= idleMs) return fire(`made no progress for ${duration(idleMs)}`);
      if (maxMs > 0 && now - turn.startedAt >= maxMs) return fire(`reached the ${duration(maxMs)} turn limit`);
      const next = Math.min(idleMs > 0 ? turn.lastEventAt + idleMs : Infinity, maxMs > 0 ? turn.startedAt + maxMs : Infinity);
      if (next === Infinity) return;
      timer = setTimeout(check, Math.max(1, next - now));
      timer.unref?.();
    };
    check();
    return {
      abandoned,
      fired: () => fired,
      stop: () => { done = true; if (timer) clearTimeout(timer); },
    };
  }

  private onNotification(h: Hand, conn: AcpConnection, method: string, params: unknown): void {
    if (method !== 'session/update') return;
    if (conn === h.conn && h.turn) h.turn.lastEventAt = Date.now();
    const update = (params as { update?: Record<string, unknown> })?.update;
    // History replayed by session/load is the restored context, not new
    // output; anything from a child that is not (yet) the hand's is ignored.
    if (!update || h.loading || conn !== h.conn) return;
    const kind = update.sessionUpdate;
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
      if (status === 'failed') h.turn?.setbacks.push(`\`${toolName(title)}\` failed`);
      this.line(h, `🔧 ${title}${status ? ` [${String(status)}]` : ''}`);
    } else if (kind === 'tool_call_update') {
      const status = update.status;
      if (status === 'completed' || status === 'failed') {
        this.flush(h);
        const id = String(update.toolCallId ?? '');
        const title = String(update.title ?? h.tools.get(id) ?? id);
        this.line(h, `   ↳ ${title}: ${String(status)}`);
        h.tools.delete(id);
        if (status === 'failed') h.turn?.setbacks.push(`\`${toolName(title)}\` failed`);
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
  private async onRequest(h: Hand, method: string, params: unknown): Promise<unknown> {
    if (h.turn) h.turn.lastEventAt = Date.now();
    if (method !== 'session/request_permission') throw methodNotFound(method);
    const p = params as { toolCall?: { title?: string; kind?: string }; options?: unknown } | null;
    const policy = this.d.cfg.agyPermission ?? 'allow';
    const want = policy === 'allow' ? 'allow_once' : 'reject_once';
    const options = Array.isArray(p?.options) ? p.options : [];
    const chosen = options.find((o): o is { optionId: string; kind: string } =>
      isPlainObject(o) && o.kind === want && typeof o.optionId === 'string' && o.optionId !== '');
    const title = String(p?.toolCall?.title ?? p?.toolCall?.kind ?? 'tool');
    log(`${h.key}: permission request "${title.slice(0, 200)}" → ${chosen ? chosen.optionId : 'cancelled'} (policy ${policy})`);
    this.flush(h);
    this.line(h, `🔐 ${title.slice(0, 200)} → ${chosen ? chosen.optionId : 'cancelled'} (policy ${policy})`);
    if (policy !== 'allow' || !chosen) {
      h.turn?.setbacks.push(policy === 'allow' ? `\`${toolName(title)}\` refused (agy offered no allow-once option)` : `\`${toolName(title)}\` refused by policy`);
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

  /** Respawn + session/load. Failure degrades; it never starts a new session. */
  private async revive(h: Hand, why: string): Promise<void> {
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
    await this.killAll(h).catch((err) => log(`${h.key}: ${(err as Error).message} (still tracked; stop retries)`));
    try {
      this.d.registry.update(h.entry, { degraded: reason });
    } catch (err) {
      log(`${h.key}: could not record degraded state: ${(err as Error).message}`);
      h.entry.degraded = reason;
    }
    const target = this.d.registry.commandTarget(h.entry);
    await this.d.notifier.postHome(h.entry,
      `⚠️ **${h.entry.personaName}** (agy) is degraded: ${reason}. No new session was started in its place, so mentions are not delivered. ` +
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
    const proc: Proc = { child, label, done: false, exited: Promise.resolve() };
    proc.exited = new Promise<void>((resolve) => {
      const fin = () => {
        if (!proc.done) { proc.done = true; h.procs.delete(proc); }
        resolve();
      };
      child.once('exit', fin);
      // Without a pid the process never started (no 'exit' will come); with
      // one, an 'error' (e.g. a failed kill) is not evidence of exit.
      child.on('error', () => { if (child.pid === undefined) fin(); });
    });
    h.procs.add(proc);
    return { child, proc };
  }

  /** SIGTERM, then SIGKILL; resolves only on a confirmed exit. */
  private async killProc(proc: Proc): Promise<void> {
    if (proc.done) return;
    try { proc.child.stdin?.end(); } catch { /* closed */ }
    try { proc.child.kill('SIGTERM'); } catch { /* reported below */ }
    if (await within(proc.exited, this.d.stopTimeoutMs ?? 5000)) return;
    try { proc.child.kill('SIGKILL'); } catch { /* reported below */ }
    if (await within(proc.exited, 2000)) return;
    throw new Error(`${proc.label} process ${proc.child.pid ?? '?'} did not exit`);
  }

  /** Every child the hand owns, including one mid-setup. Throws unless all exited. */
  private async killAll(h: Hand): Promise<void> {
    const results = await Promise.allSettled([...h.procs].map((p) => this.killProc(p)));
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed.length || h.procs.size) {
      throw new Error(failed.map((f) => (f.reason as Error).message).join('; ') || `${h.procs.size} agy process(es) did not exit`);
    }
  }
}

interface SessionResult {
  sessionId?: string;
  models?: { availableModels?: (string | { modelId?: string })[]; currentModelId?: string };
  availableModels?: (string | { modelId?: string })[];
  currentModelId?: string;
}

const ABANDONED = Symbol('abandoned');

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
