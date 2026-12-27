/**
 * ProgressWatch — tells a hand's home topic, once per silent stretch, that the
 * hand is in the middle of a turn and has shown no progress for a while. It
 * only reads: nothing is cancelled and no key is sent.
 *
 * Is a turn running?
 *  - agy: the spawner drives the turns itself and knows (AgyRuntime).
 *  - Claude, Codex: two witnesses must agree. The session log says that the
 *    last turn it knows of has not ended, and the hand's own screen says that
 *    it is working. Neither is enough alone: a Claude turn interrupted before
 *    its first token, or cut off by a kill, leaves no end in the log; and the
 *    screen may quote the very words it is recognised by. A marker that is
 *    missing, unknown or renamed therefore ends in silence.
 *
 * What is progress? For agy, an ACP event. For Claude and Codex, a line of
 * work in the session log, or a row on the screen that this silent stretch has
 * not shown before, with timers, token counts, the status row and the input
 * box left out.
 *
 * Logs grow to hundreds of megabytes: at first sight the end of one is read,
 * after that only what was appended.
 *
 * The same lines tell of a turn that a model error ended (turn-error.ts). That
 * has a notice of its own, one for each such turn, whatever `stallMs` is.
 */
import { basename, join } from 'node:path';
import type { AgyRuntime } from './agy.js';
import { inferEngine } from './codex.js';
import type { AgentHost } from './host.js';
import { peekLine, shortName, statusNote } from './notices.js';
import type { Notifier } from './notifier.js';
import { parseDialogPane } from './question.js';
import type { BotEntry, Registry } from './registry.js';
import type { Tmux } from './tmux.js';
import type { TranscriptWatcher } from './transcript-watch.js';
import { leftMenu, newFailureLog, readFailureLine, turnErrorNotice, type FailureLog, type LoggedFailure, type TurnFailure } from './turn-error.js';
import { newTurnRecord, noteEnd, noteMentions, noteWork, noteWrote, whoWaits, type Mention, type TurnRecord } from './turn-record.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} [progress] ${msg}`);

/** The most that is read of a log in one pass. */
const TAIL_BYTES = 4 * 1024 * 1024;
/** The first look at the end of a log for the reaper; more only if that does not do. */
const END_BYTES = 256 * 1024;
/** A notice is posted on facts read within this time, or not in this pass. */
const FRESH_MS = 3000;
/** A check that takes longer than this is named in the log. */
const SLOW_CHECK_MS = 60_000;
/** A rollout that was not found is looked for again after this long. */
const ROLLOUT_RETRY_MS = 60_000;
/** An error is told of once its turn has not gone on for this long. */
const SETTLE_MS = 2000;

type LogEngine = 'claude' | 'codex';
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

// ── the session log ──

/** `work`: the hand got something done. `unclear`: a line of a kind not known
 *  here — it may be work, so silence is counted anew from it, but it is not
 *  taken as the end of a silent stretch. `none`: bookkeeping. */
type Step = 'work' | 'unclear' | 'none';

/** What the lines read so far say about the hand's last turn. */
export interface TurnLog {
  state: 'running' | 'ended' | 'unknown';
  /** Calls started and not yet answered: id → tool name. */
  tools: Map<string, string>;
  /** Codex: calls not yet answered that only ask after a command started
   *  before (see codexAsks). */
  asks: Set<string>;
  /** Codex: since the last line of work, the hand did nothing but ask. */
  asking: boolean;
  /** Codex: the tool that started the last command which went on running. */
  startedBy?: string;
}

const newTurnLog = (): TurnLog => ({ state: 'unknown', tools: new Map(), asks: new Set(), asking: false });

/** The tool of the open call: of the command that is asked after, if the hand
 *  does nothing but that. */
const openTool = (turn: TurnLog): string | undefined => [...turn.tools.values()].at(-1) ?? (turn.asking ? turn.startedBy : undefined);

const CLAUDE_BOOKKEEPING = new Set([
  'agent-name', 'ai-title', 'api-request', 'api-request-blob', 'api-request-route', 'api-request-shape', 'atis-latch', 'attachment',
  'cost-state', 'custom-title', 'file-history-snapshot', 'last-prompt', 'mode', 'permission-mode', 'queue-operation', 'summary', 'tools-used',
]);
/** What a command typed at the terminal leaves in the transcript. */
const LOCAL_COMMAND_RE = /^\s*<(?:command-(?:name|message|args)|local-command-|bash-(?:input|stdout|stderr))/;

function claudeStep(turn: TurnLog, e: Json): Step {
  const end = (): Step => {
    turn.state = 'ended';
    turn.tools.clear();
    return 'work';
  };
  if (e.isSidechain === true) return 'work';
  if (e.type === 'system') {
    if (e.subtype === 'turn_duration') return end();
    if (e.subtype === 'api_error' || e.subtype === 'local_command') return 'none';
    return e.subtype === 'compact_boundary' || e.subtype === 'stop_hook_summary' ? 'work' : 'unclear';
  }
  if (e.type !== 'assistant' && e.type !== 'user') return CLAUDE_BOOKKEEPING.has(String(e.type)) ? 'none' : 'unclear';
  const message = isObject(e.message) ? e.message : {};
  const blocks: Json[] = typeof message.content === 'string' ? [{ type: 'text', text: message.content }]
    : Array.isArray(message.content) ? message.content.filter(isObject) : [];
  if (e.type === 'assistant') {
    // An API error is an assistant line of its own, and the turn's last.
    if (e.isApiErrorMessage === true || message.model === '<synthetic>') return end();
    // Any stop but "I called a tool" is the end, unless more lines follow.
    if (typeof message.stop_reason === 'string' && message.stop_reason !== 'tool_use') return end();
    turn.state = 'running';
    for (const b of blocks) if (b.type === 'tool_use') turn.tools.set(String(b.id), String(b.name));
    return 'work';
  }
  const texts = blocks.filter((b) => b.type === 'text').map((b) => String(b.text));
  if (texts.some((t) => t.startsWith('[Request interrupted by user'))) return end();
  const results = blocks.filter((b) => b.type === 'tool_result');
  if (!results.length && texts.some((t) => LOCAL_COMMAND_RE.test(t))) return 'none';
  for (const b of results) turn.tools.delete(String(b.tool_use_id));
  turn.state = 'running';
  return 'work';
}

/** `tools.write_stdin({…})` in a script, plainly with nothing to write: each
 *  property is written out, and `chars`, if there, is an empty literal and no
 *  more. A spread, a variable for the whole, an expression do not match. */
const PLAIN_ASK_RE = /\btools\.write_stdin\(\s*\{\s*(?:(?:(["']?)chars\1\s*:\s*(?:""|''|``)|(?!["']?chars\b)(["']?)\w+\2(?:\s*:[^,{}()"'`\\]+)?)\s*(?:,\s*|(?=\})))*\}\s*\)/g;

/** Is this call nothing but the question whether a command goes on? Those are
 *  `wait` for a script's cell, `write_stdin` with nothing to write, and a script
 *  that calls only the latter. Anything not plainly so is work. */
function codexAsks(p: Json): boolean {
  if (p.name === 'exec' && typeof p.input === 'string') {
    const rest = p.input.replace(PLAIN_ASK_RE, '');
    return rest !== p.input && !/\b(?:tools|chars)\b/.test(rest);
  }
  if (p.name !== 'wait' && p.name !== 'write_stdin') return false;
  try {
    const args: unknown = JSON.parse(String(p.arguments));
    return isObject(args) && (args.chars ?? '') === '' && !args.terminate;
  } catch {
    return false;
  }
}

const CODEX_SCRIPT_RE = /^Script (?:running with cell ID \S+|completed)\nWall time [\d.]+ seconds\nOutput:\n?/;
const CODEX_RUNNING_RE = /^(?:Chunk ID: .*\n)?Wall time: [\d.]+ seconds\nProcess running with session ID \d+\n(?:Original token count: \d+\n)?Output:\n?/;

/** What a call answered, in parts; undefined for a part that is no text. */
const codexOutput = (output: unknown): (string | undefined)[] => (Array.isArray(output)
  ? output.map((part) => (isObject(part) && typeof part.text === 'string' ? part.text : undefined)) : [typeof output === 'string' ? output : undefined]);

/** Does the answer to such a question say only "still running, nothing new"?
 *  A script may also show nothing at all; that the command finished is then a
 *  line of its own (`item_completed`). */
function codexSaysNothingNew(output: unknown): boolean {
  const [head, ...rest] = codexOutput(output);
  const m = head?.match(CODEX_SCRIPT_RE) ?? head?.match(CODEX_RUNNING_RE);
  if (!m) return false;
  return [head!.slice(m[0].length), ...rest].every((part) => {
    if (part === undefined) return false;
    if (!part.trim()) return true;
    try {
      const r: unknown = JSON.parse(part);
      return isObject(r) && typeof r.session_id === 'number' && r.exit_code == null && r.output === '';
    } catch {
      return false;
    }
  });
}

/** Does a call's answer leave a command running? */
const codexGoesOn = (output: unknown): boolean => codexOutput(output).some((part) =>
  part !== undefined && (/^Script running with cell ID /.test(part) || CODEX_RUNNING_RE.test(part) || /^\{.*"session_id":\d+/.test(part)));

function codexStep(turn: TurnLog, e: Json): Step {
  const step = codexLine(turn, e);
  if (step === 'work') turn.asking = false;
  return step;
}

function codexLine(turn: TurnLog, e: Json): Step {
  const p = isObject(e.payload) ? e.payload : {};
  const kind = String(p.type);
  if (e.type === 'event_msg') {
    if (kind === 'task_started' || kind === 'task_complete' || kind === 'turn_aborted') {
      turn.state = kind === 'task_started' ? 'running' : 'ended';
      turn.tools.clear();
      turn.asks.clear();
      turn.startedBy = undefined;
      return 'work';
    }
    if (kind === 'item_completed') return turn.asking && isObject(p.item) && p.item.type === 'Reasoning' ? 'none' : 'work';
    return kind === 'token_count' || kind === 'thread_settings_applied' ? 'none' : 'unclear';
  }
  if (e.type === 'response_item') {
    const id = String(p.call_id);
    if (kind.endsWith('_call_output')) {
      if (turn.asks.delete(id)) return codexSaysNothingNew(p.output) ? 'none' : 'work';
      if (codexGoesOn(p.output)) turn.startedBy = turn.tools.get(id);
      turn.tools.delete(id);
    } else if (kind.endsWith('_call') && p.call_id !== undefined) {
      if (codexAsks(p)) {
        turn.asks.add(id);
        turn.asking = true;
        return 'none';
      }
      turn.tools.set(id, String(p.name ?? kind));
    }
    // Codex's own note on which commands run, not the hand's; and thinking
    // between one question and the next leads to no more than the question.
    if (p.role === 'developer' || (turn.asking && kind === 'reasoning')) return 'none';
    return 'work';
  }
  return ['session_meta', 'turn_context', 'token_usage_record', 'world_state'].includes(String(e.type)) ? 'none' : 'unclear';
}

/** The connector's own notice that its connection dropped or came back; it
 *  tells every hand. What it relays from people has a number for message_id. */
function isConnectionNotice(text: string): boolean {
  const tags = text.match(/<channel\s[^>]*>/g) ?? [];
  // Several messages may arrive as one text.
  return /^\s*<channel\s/.test(text) && tags.every((tag) => /\smessage_id="system:zulip:/.test(tag));
}

/** Does this line of a Claude log say that the hand was addressed, by anything
 *  but such a notice, or that it called a tool or got the result? A turn that
 *  only answers a notice in words has no such line. */
function claudeWork(e: Json): boolean {
  const content = isObject(e.message) ? e.message.content : undefined;
  if (e.type === 'assistant') return Array.isArray(content) && content.some((b) => isObject(b) && b.type === 'tool_use');
  // What arrives during a turn is queued, then attached to it.
  const said = e.type === 'user' ? content
    : e.type === 'queue-operation' ? e.content
    : e.type === 'attachment' && isObject(e.attachment) && e.attachment.type === 'queued_command' ? e.attachment.prompt : undefined;
  if (typeof said === 'string') return !isConnectionNotice(said);
  return Array.isArray(said) && said.some((b) => !isObject(b) || typeof b.text !== 'string' || !isConnectionNotice(b.text));
}

/**
 * Does this Claude log, a session's or a subagent's, show work since `from`, or
 * else a call that is still open? By the times in it: Claude Code touches the file
 * of an idle session too. It is read from its end, as far back as it takes:
 * past `from`, and to the end of a turn, before which no call is open. What is
 * older than `launched` went with an earlier process.
 */
async function readClaudeEnd(host: AgentHost, path: string, launched: number, from: number): Promise<'work' | 'open' | 'idle'> {
  const size = await host.size(path);
  if (size === undefined) throw new Error(`a session log is gone (${path})`);
  for (let bytes = END_BYTES; ; bytes *= 8) {
    const start = Math.max(0, size - bytes);
    const lines = (await host.readFrom(path, start)).toString('utf8').split('\n');
    if (start > 0) lines.shift(); // cut short
    const turn = newTurnLog();
    const subagent = path.includes('/subagents/');
    let past = start === 0;
    let settled = start === 0;
    for (const text of lines) {
      let line: unknown;
      try {
        line = JSON.parse(text);
      } catch {
        continue;
      }
      if (!isObject(line)) continue;
      const time = Date.parse(String(line.timestamp));
      if (time < launched) {
        past = settled = true;
        continue;
      }
      if (time >= from && claudeWork(line)) return 'work';
      // An attachment has the time it was queued at, which may be long before.
      if (time < from && line.type !== 'attachment') past = true;
      claudeStep(turn, subagent ? { ...line, isSidechain: false } : line);
      if (turn.state === 'ended') settled = true;
    }
    if (past && settled) return turn.tools.size ? 'open' : 'idle';
  }
}

/** Fold one line of the engine's log into `turn`. */
export function readLogLine(engine: LogEngine, turn: TurnLog, line: Json): Step {
  return engine === 'codex' ? codexStep(turn, line) : claudeStep(turn, line);
}

// ── the screen ──

export interface WorkScreen {
  /** The TUI says that it is working (and so that Esc interrupts it). */
  running: boolean;
  /** What the hand has on screen, without what redraws by itself. */
  rows: string[];
  /** A resize wraps and reveals rows: screens of two shapes do not compare. */
  shape: string;
}

const RULE_RE = /^─{10,}/;
/** Claude's status row: `✻ Brewing… (12s · ↓ 9 tokens)`; a finished turn
 *  leaves `✻ Brewed for 12s · done 3:20 PM`. */
const CLAUDE_STATUS_RE = /^[·✢✳✶✻✽*] /;
const CLAUDE_WORKING_RE = /^[·✢✳✶✻✽*] [^…(]+…(?: \(|$)/;
const CLAUDE_RETRY_RE = /^[·✢✳✶✻✽*] .* retrying in /;
/** Codex's: `• Working (12s • esc to interrupt)`, `◦ Reconnecting... 3/5 (…)`. */
const CODEX_WORKING_RE = /^[•◦] .*\((?:\d+[hms] ?)+ • esc to interrupt\)(?: ·|$)/;
/** What Codex shows under its status row: messages that wait their turn. */
const CODEX_QUEUE_RE = /^• (?:Queued |Messages to be submitted )/;

/**
 * Is the status row at `at` the live one, not one that was printed? The live
 * row starts at the left edge and nothing else does below it, but for Codex's
 * list of queued messages. Claude indents or prefixes all it prints. Codex
 * writes a message that reads like its status row just like that row, but
 * closes the turn with a `Worked for 9s` row under it.
 */
function isLive(engine: LogEngine, body: string[], at: number): boolean {
  if (at < 0) return false;
  const below = body.slice(at + 1);
  const next = below.find((l) => /^\S/.test(l));
  if (engine === 'claude') return next === undefined;
  return (next === undefined || CODEX_QUEUE_RE.test(next)) && !below.some((l) => /^ {2}Worked for /.test(l));
}

/** A row with its clocks, durations and token counts masked. */
const steady = (row: string): string => row
  .replace(/^[\s●⏺•◦○]+/, '')
  .replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)?\b/gi, '#')
  .replace(/[↑↓]?\s*\b[\d.,]+k? tokens?\b/gi, '#')
  .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|m|h|d)\b/g, '#')
  .replace(/#(?:\s+#)+/g, '#')
  .replace(/\s+/g, ' ')
  .trim();

export function readWorkScreen(engine: LogEngine, screen: string): WorkScreen {
  const lines = screen.split('\n').map((l) => l.trimEnd());
  // The input box is between the last two rules; its footer is under them.
  const rules = lines.flatMap((l, i) => (RULE_RE.test(l) ? [i] : []));
  const bottom = rules.at(-1);
  if (bottom === undefined) return { running: false, rows: [], shape: '' };
  const body = lines.slice(0, rules.at(-2) ?? bottom);
  const last = (...res: RegExp[]) => body.reduce((at, l, i) => (res.some((re) => re.test(l)) ? i : at), -1);
  let status: number;
  let running: boolean;
  if (engine === 'codex') {
    status = last(CODEX_WORKING_RE);
    running = isLive(engine, body, status);
  } else {
    status = last(CLAUDE_WORKING_RE, CLAUDE_RETRY_RE);
    // Text typed into the input box hides the footer's hint, not the status row.
    running = isLive(engine, body, last(CLAUDE_WORKING_RE)) || lines.slice(bottom + 1).some((l) => l.includes('esc to interrupt'));
  }
  // Under the status row: tips, queued messages.
  const rows = (status >= 0 ? body.slice(0, status) : body)
    .filter((l) => !CLAUDE_STATUS_RE.test(l) && !/^\s*\(ctrl\+/.test(l)).map(steady).filter(Boolean);
  return { running, rows, shape: `${lines.length}x${lines[bottom].length}` };
}

// ── texts ──

const minutes = (ms: number): string => (ms < 60_000 ? `${Math.floor(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min`);

const TOOL_NAME_RE = /^[A-Za-z][\w.:-]{0,63}$/;

export function stallNotice(s: { entry: BotEntry; hand: string; silentMs: number; atLeast?: boolean; tool?: string }): string {
  const name = shortName(s.entry);
  // A tool's name, never words that may be a command's.
  const tool = s.tool && TOOL_NAME_RE.test(s.tool) ? s.tool : undefined;
  return statusNote(name, [
    `⏳ **${name}** has shown no progress for ${s.atLeast ? 'at least ' : ''}${minutes(s.silentMs)}${tool ? ` while running \`${tool}\`` : ''}. ` +
      `It may be stuck, or ${tool ? 'the command is just long' : 'just busy with something long'}.`,
    peekLine(s.entry, s.hand),
    `- \`interrupt ${s.hand}\`: stop this turn, the conversation is kept`,
  ].join('\n'));
}

// ── the watch ──

const writtenIn = (ms: number): string[] => ['-mmin', `-${Math.ceil(ms / 60_000)}`];

interface Track {
  turn: TurnLog;
  failed: FailureLog;
  path?: string;
  /** When the rollout was last looked for in vain. */
  missedAt?: number;
  /** How far the log has been read. */
  offset?: number;
  /** Its size then: more than `offset` if its last line was not whole. */
  size?: number;
  /** The time of the last line of work, as the log has it. */
  workAt?: number;
  /** No progress since then; undefined while no turn is running. */
  since?: number;
  /** …or longer: this is when the watch began, not when work was seen. */
  atLeast: boolean;
  /** Every row this silent stretch has shown. */
  rows?: Set<string>;
  shape?: string;
}

export class ProgressWatch {
  private readonly tracks = new WeakMap<BotEntry, Track>();
  /** agy: the silent stretch (turn and last event) that was told of. */
  private readonly told = new WeakMap<BotEntry, string>();
  /** Checks under way: when each began; Infinity once the log named it slow. */
  private readonly busy = new Map<BotEntry, number>();
  /** Set for good by what start() returns. A check that was waiting then may
   *  still come back: it posts nothing and writes nothing to the registry. */
  private stopped = false;
  private readonly began: number;

  constructor(private readonly d: {
    registry: Registry;
    host: AgentHost;
    tmux: Tmux;
    notifier: Notifier;
    watcher: Pick<TranscriptWatcher, 'transcriptPath' | 'handPane' | 'handLogs'>;
    agy?: Pick<AgyRuntime, 'turnInFlight'>;
    agentsHome: string;
    /** config.stallNoticeMs; 0 = off. */
    stallMs: number;
    /** The spawner's own Zulip user id. */
    spawnerId?: () => number | undefined;
    now?: () => number;
  }) {
    this.began = this.now();
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /**
   * Look at every hand each `everyMs`, beside the queue of commands and dialogs
   * and never in it: what this watch waits for, nothing else waits for.
   * Returns what stops it, at once: it does not wait for checks under way.
   */
  start(everyMs: number): () => void {
    const timer = setInterval(() => void this.sweep(), everyMs);
    return () => {
      this.stopped = true;
      clearInterval(timer);
    };
  }

  /** One look at every hand, each on its own. A hand whose last check has not
   *  come back is left out, so a hanging one holds up no other hand and there
   *  is never more than one per hand. */
  async sweep(): Promise<void> {
    if (this.stopped) return;
    await Promise.all(this.d.registry.alive().map(async (entry) => {
      const began = this.busy.get(entry);
      if (began !== undefined) {
        if (this.now() - began < SLOW_CHECK_MS) return;
        log(`${entry.personaName}: its progress check has not come back for ${minutes(this.now() - began)}; no notice until it does`);
        this.busy.set(entry, Infinity);
        return;
      }
      this.busy.set(entry, this.now());
      try {
        const engine = entry.engine ?? inferEngine(entry.model);
        if (engine === 'agy') await this.checkAgy(entry);
        else await this.checkLog(entry, engine);
      } catch (err) {
        log(`sweep error for ${entry.personaName}: ${(err as Error).message}`);
      } finally {
        this.busy.delete(entry);
      }
    }));
  }

  private async checkAgy(entry: BotEntry): Promise<void> {
    if (this.d.stallMs <= 0) return;
    const turn = this.d.agy?.turnInFlight(entry.tmuxSession);
    if (!turn || turn.cancelling) return;
    const silentMs = this.now() - turn.lastProgressAt;
    const stretch = `${turn.startedAt}/${turn.lastProgressAt}`;
    if (silentMs < this.d.stallMs || this.told.get(entry) === stretch) return;
    if (await this.post(entry, silentMs, false, turn.tools.at(-1))) this.told.set(entry, stretch);
  }

  private async checkLog(entry: BotEntry, engine: LogEngine): Promise<void> {
    let t = this.tracks.get(entry);
    if (!t) this.tracks.set(entry, (t = { turn: newTurnLog(), failed: newFailureLog(), atLeast: true }));
    try {
      if (this.d.stallMs > 0) await this.checkStall(entry, engine, t);
      else await this.readLog(entry, engine, t);
    } finally {
      await this.tellFailures(entry, engine, t);
    }
  }

  /** Tell of each turn that ended on an error, once. What was told of is known
   *  by the time of its line, which outlives a restart and a log that was cut.
   *  A hand's first look sets that time: what failed before is not told of. */
  private async tellFailures(entry: BotEntry, engine: LogEngine, t: Track): Promise<void> {
    if (this.stopped) return;
    if (entry.turnErrorsSeen === undefined || entry.turns === undefined) {
      const first = Math.max(Date.parse(entry.spawnedAt) || 0, this.began);
      this.d.registry.update(entry, { turnErrorsSeen: entry.turnErrorsSeen ?? new Date(first).toISOString(), turns: entry.turns ?? newTurnRecord(first) });
    }
    const { failures } = t.failed;
    const latest = failures.at(-1);
    while (failures.length) {
      const failure = failures[0];
      const seen = entry.turnErrorsSeen!;
      // Of what failed while the spawner was away, only how it stands now.
      if (failure.at <= Date.parse(seen) || (failure.past && failure.at < this.began)) {
        this.note(entry, this.withFailure(entry, entry.turns!, failure));
        failures.shift();
        continue;
      }
      if (!latest!.past && this.now() - latest!.at < SETTLE_MS) return;
      const menu = failure.past ? undefined : await this.menuOf(entry);
      if (this.stopped || !this.d.registry.alive().includes(entry)) return;
      // Noted before it is posted: a spawner that ends in between does not repeat it.
      const turns = this.withFailure(entry, entry.turns!, failure);
      // Who counts for the last one of these too is told how things stand by that one.
      const rest = failures.slice(1);
      const later = rest.length ? this.waiting(entry, rest.reduce((r, f) => this.withFailure(entry, r, f), turns), latest!.past).map((m) => m.userId) : [];
      const mentions = this.waiting(entry, turns, failure.past).filter((m) => !later.includes(m.userId));
      this.d.registry.update(entry, { turnErrorsSeen: new Date(failure.at).toISOString(), turns: noteMentions(turns, mentions, this.now()) });
      if (!(await this.postFailure(entry, engine, failure, menu, mentions))) {
        if (!this.stopped) this.d.registry.update(entry, { turnErrorsSeen: seen, turns });
        return;
      }
      failures.shift();
    }
    const { okAt, workedAt, wrote } = t.failed;
    const turns = this.withSince(entry, entry.turns!, okAt, wrote);
    this.note(entry, workedAt === undefined ? turns : noteWork(turns, workedAt));
  }

  private waiting(entry: BotEntry, turns: TurnRecord, past: boolean): Mention[] {
    return whoWaits({ ...entry, turns }, past, this.d.spawnerId?.(), this.now());
  }

  /** `turns` with what the log says since: a turn that ended well, and who wrote. */
  private withSince(entry: BotEntry, turns: TurnRecord, okAt: number | undefined, wrote: Map<number, number>): TurnRecord {
    return noteWrote(okAt === undefined ? turns : noteEnd(turns, entry.model, okAt), wrote, this.now());
  }

  private withFailure(entry: BotEntry, turns: TurnRecord, failure: LoggedFailure): TurnRecord {
    return noteEnd(this.withSince(entry, turns, failure.okBefore, failure.wrote), entry.model, failure.at, failure);
  }

  private note(entry: BotEntry, turns: TurnRecord): void {
    if (turns !== entry.turns && !this.stopped) this.d.registry.update(entry, { turns });
  }

  private async menuOf(entry: BotEntry): Promise<ReturnType<typeof leftMenu>> {
    try {
      return leftMenu(entry, await this.d.tmux.capturePane(await this.d.watcher.handPane(entry)));
    } catch (err) {
      log(`${entry.personaName}: could not read its screen after an error (${(err as Error).message})`);
      return undefined;
    }
  }

  private async postFailure(entry: BotEntry, engine: LogEngine, failure: TurnFailure, menu: ReturnType<typeof leftMenu>, mentions: Mention[]): Promise<boolean> {
    const content = turnErrorNotice({ name: shortName(entry), engine, hand: this.d.registry.commandTarget(entry), failure, menu, mentions, now: this.now() });
    log(`${entry.personaName}: ${content.replace(/\n+/g, ' ')}`);
    return (await this.d.notifier.postHome(entry, content)) !== undefined;
  }

  private async checkStall(entry: BotEntry, engine: LogEngine, t: Track): Promise<void> {
    if (!(await this.silent(entry, engine, t))) return;
    if (engine === 'claude' && (await this.subagentsWork(entry, this.d.stallMs))) return this.restart(t);
    // The reads may have taken long, and commands went on meanwhile: the turn
    // may have ended, the hand may be stopped. Only fresh facts are told.
    const began = this.now();
    if (!(await this.silent(entry, engine, t))) return;
    // The turn may have ended while the screen was read. What the log has
    // gained since is for the next pass to read.
    if ((await this.d.host.size(t.path!)) !== t.size || this.now() - began > FRESH_MS) return;
    if (!this.d.registry.alive().includes(entry) || entry.pendingQuestion) return;
    if (await this.post(entry, this.now() - t.since!, t.atLeast, openTool(t.turn)) && !this.stopped) {
      const work = t.workAt === undefined ? undefined : new Date(t.workAt).toISOString();
      this.d.registry.update(entry, { stallNotice: { at: new Date(this.now()).toISOString(), work } });
    }
  }

  /** Read the hand's log, then its screen: is it in the middle of a turn, with
   *  no progress for long enough, and not told of yet? */
  private async silent(entry: BotEntry, engine: LogEngine, t: Track): Promise<boolean> {
    const { step, first, at } = await this.readLog(entry, engine, t);
    if (t.turn.state !== 'running') {
      t.since = t.rows = undefined;
      if (t.turn.state === 'ended') this.forget(entry);
      return false;
    }
    if (first) {
      // What came before is known from the log only: count from here. Work
      // later than what the notice knew of ended the stretch it told of. That
      // goes by time, not by place: the log may have been cut or replaced.
      this.restart(t);
      const told = entry.stallNotice;
      if (told && t.workAt !== undefined && t.workAt > Date.parse(told.work ?? told.at)) this.forget(entry);
    } else if (step === 'work') {
      this.forget(entry);
      this.restart(t, at);
      return false;
    } else if (step === 'unclear' || t.since === undefined) this.restart(t);

    const over = (): false => {
      this.restart(t);
      return false;
    };
    if (entry.pendingQuestion) return over();
    const text = await this.d.tmux.capturePane(await this.d.watcher.handPane(entry));
    const screen = readWorkScreen(engine, text);
    if (!screen.running || (engine === 'claude' && parseDialogPane(text).kind !== 'none')) return over();
    if (!t.rows || t.shape !== screen.shape) t.rows = new Set(screen.rows);
    else if (screen.rows.some((row) => !t.rows!.has(row))) {
      this.forget(entry);
      this.restart(t, this.now());
      t.rows = new Set(screen.rows);
    }
    t.shape = screen.shape;

    return !entry.stallNotice && this.now() - t.since! >= this.d.stallMs;
  }

  /** Count silence from `at`, when work was seen; without it, from now, when
   *  it is only known that no silence was seen before. */
  private restart(t: Track, at?: number): void {
    t.since = Math.min(at ?? this.now(), this.now());
    t.atLeast = at === undefined;
    t.rows = undefined;
  }

  /** The stretch that was told of is over. */
  private forget(entry: BotEntry): void {
    if (entry.stallNotice && !this.stopped) this.d.registry.update(entry, { stallNotice: undefined });
  }

  private async post(entry: BotEntry, silentMs: number, atLeast: boolean, tool?: string): Promise<boolean> {
    if (this.stopped) return false;
    const content = stallNotice({ entry, hand: this.d.registry.commandTarget(entry), silentMs, atLeast, tool });
    log(`${entry.personaName}: ${content.replace(/\n+/g, ' ')}`);
    return (await this.d.notifier.postHome(entry, content)) !== undefined;
  }

  /** Read what the log has gained. `at`: the time of its last line of work. */
  private async readLog(entry: BotEntry, engine: LogEngine, t: Track): Promise<{ step: Step; first: boolean; at?: number }> {
    const lost = () => {
      t.turn = newTurnLog();
      t.failed = newFailureLog();
      t.offset = t.workAt = undefined;
    };
    if (t.path === undefined && (t.missedAt === undefined || this.now() - t.missedAt >= ROLLOUT_RETRY_MS)) {
      t.path = await this.logPath(entry, engine);
      t.missedAt = t.path ? undefined : this.now();
    }
    const size = t.path === undefined ? undefined : await this.d.host.size(t.path);
    if (size === undefined) {
      lost();
      if (engine === 'codex') t.path = undefined;
      return { step: 'none', first: false };
    }
    if (t.offset !== undefined && (size < t.offset || size - t.offset > TAIL_BYTES)) lost();
    const first = t.offset === undefined;
    t.size = size;
    const from = t.offset ?? Math.max(0, size - TAIL_BYTES);
    if (size === from) {
      t.offset = from;
      return { step: 'none', first };
    }
    const chunk = await this.d.host.readFrom(t.path!, from);
    t.size = from + chunk.length;
    // From mid-file, the first line is cut short.
    let pos = first && from > 0 ? chunk.indexOf(10) + 1 : 0;
    const launched = Date.parse(entry.spawnedAt);
    let step: Step = 'none';
    let at: number | undefined;
    for (let nl = chunk.indexOf(10, pos); nl !== -1; pos = nl + 1, nl = chunk.indexOf(10, pos)) {
      let line: unknown;
      try {
        line = JSON.parse(chunk.toString('utf8', pos, nl));
      } catch {
        continue;
      }
      if (!isObject(line)) continue;
      const time = Date.parse(String(line.timestamp));
      // A turn of an earlier launch went with that launch's process.
      if (time < launched) continue;
      if (Number.isFinite(time)) readFailureLine(engine, t.failed, line, time);
      const s = readLogLine(engine, t.turn, line);
      if (s === 'work') {
        if (Number.isFinite(time)) t.workAt = time;
        at = Number.isFinite(time) ? time : this.now();
      }
      if (s === 'work' || step === 'none') step = s;
    }
    t.offset = from + pos;
    return { step, first, at };
  }

  /**
   * Has a Claude or Codex hand, or a subagent or workflow of its, worked in the
   * last `ms`? Codex writes to a rollout only then; for Claude see
   * readClaudeEnd. Rejects when the log is not found or cannot be looked at.
   */
  async worked(entry: BotEntry, ms: number): Promise<boolean> {
    if ((entry.engine ?? inferEngine(entry.model)) !== 'codex') {
      const logs = await this.d.watcher.handLogs(entry);
      if (!logs) throw new Error(`its session log was not found (${this.d.watcher.transcriptPath(entry.sessionId, entry.workDir)})`);
      const open = new Map<string, boolean>();
      for (const path of logs) {
        const end = await readClaudeEnd(this.d.host, path, Date.parse(entry.spawnedAt), this.now() - ms);
        if (end === 'work') return true;
        // After `/clear` a running subagent's log goes on in the new session's
        // folder. The old one ends in the middle: its last call is not open
        // if the other's is not.
        open.set(basename(path), end === 'open' && open.get(basename(path)) !== false);
      }
      return [...open.values()].includes(true);
    }
    const path = await this.logPath(entry, 'codex');
    if (path === undefined) throw new Error('its session log was not found');
    if ((await this.find(path, ...writtenIn(ms))) !== undefined) return true;
    // A Codex subagent has a rollout of its own; its first line names the session it belongs to.
    return (await this.find(this.rollouts, '-name', 'rollout-*.jsonl', ...writtenIn(ms),
      '-exec', 'sh', '-c', 'head -n 1 "$1" | grep -qF "$2"', 'sh', '{}', `"session_id":"${entry.sessionId}"`, ';')) !== undefined;
  }

  private get rollouts(): string {
    return join(this.d.agentsHome, '.codex', 'sessions');
  }

  /** Where the hand's log is. Codex files a session under the day it began:
   *  sessions/Y/M/D/rollout-<time>-<id>.jsonl. */
  private async logPath(entry: BotEntry, engine: LogEngine): Promise<string | undefined> {
    if (engine === 'claude') return this.d.watcher.transcriptPath(entry.sessionId, entry.workDir);
    if (!/^[0-9a-f-]{36}$/i.test(entry.sessionId)) return undefined;
    return this.find(this.rollouts, '-name', `rollout-*-${entry.sessionId}.jsonl`);
  }

  /** Subagents and workflows write logs of their own, in a folder named after the session. */
  private async subagentsWork(entry: BotEntry, ms: number): Promise<boolean> {
    const dir = this.d.watcher.transcriptPath(entry.sessionId, entry.workDir).replace(/\.jsonl$/, '');
    return (await this.find(dir, ...writtenIn(ms))) !== undefined;
  }

  /** The first file at or under `path` that passes `tests`. */
  private async find(path: string, ...tests: string[]): Promise<string | undefined> {
    const { stdout } = await this.d.host.exec('sh', ['-c', '[ -e "$1" ] || exit 0; exec find -H "$@" -print -quit', 'sh', path, '-type', 'f', ...tests]);
    return stdout.trim() || undefined;
  }
}
