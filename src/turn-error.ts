/**
 * A turn that a model error ended, as Claude Code and Codex write it in their
 * session logs, and the notice about it in the hand's home topic. The reason is
 * the provider's text as far as it is made of plain words, or else the engine's
 * code for the error. Only structured fields decide what the notice adds to it: a
 * limit and when it resets, a refusal that a repeat will meet again.
 *
 * A request that is retried leaves no such end: Codex writes nothing of it in
 * its rollout, Claude Code a line of another kind (`api_error`) or nothing.
 */
import { inferEngine } from './codex.js';
import { statusNote, zulipTime } from './notices.js';
import { parseDialogPane } from './question.js';
import type { BotEntry } from './registry.js';
import type { Mention } from './turn-record.js';

type LogEngine = 'claude' | 'codex';
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export interface TurnFailure {
  /** When the turn ended, as the log has it. */
  at: number;
  reason: string;
  /** The provider refused the request for what is in it. */
  refused: boolean;
  /** A usage limit was reached. */
  limit: boolean;
  /** The login is missing or no longer good. */
  login?: boolean;
  /** When that limit resets, if the log says so in a field of its own. */
  resetsAt?: number;
  /** Claude Code will go on by itself then. */
  resumes: boolean;
  /** Another turn has begun since. */
  past: boolean;
}

/** …with what the log says between the failure before it and this one. */
export interface LoggedFailure extends TurnFailure {
  /** User id → when they last addressed the hand. */
  wrote: Map<number, number>;
  /** When a turn last ended well. */
  okBefore?: number;
}

/** What the lines read so far say about turns that failed. */
export interface FailureLog {
  /** In the order of the log; whoever tells of one takes it out. */
  failures: LoggedFailure[];
  /** Claude: the prompt that the current turn answers. */
  promptId?: string;
  /** Codex: when the limit that the current turn has reached resets. */
  resetsAt?: number;
  /** User id → when they last addressed the hand, since the last failure. */
  wrote: Map<number, number>;
  /** Claude: it said that it goes on by itself once the limit that resets then
   *  has, and has not worked since. */
  resumesAt?: number;
  /** When a turn last ended well, since the last failure. */
  okAt?: number;
  /** When the model last answered. */
  workedAt?: number;
}

export const newFailureLog = (): FailureLog => ({ failures: [], wrote: new Map() });

const RESUMES_RE = /^Usage limit reached · set to continue automatically/;
/** Codex's codes for a refused request: invalid_prompt, cyber_policy, bio_policy, misalignment_policy_violation. */
const REFUSED_RE = /^invalid_prompt$|_policy(?:_violation)?$/;

/** Fold one line of the engine's log, written at `at`, into `log`. */
export function readFailureLine(engine: LogEngine, log: FailureLog, line: Json, at: number): void {
  if (engine === 'codex') codexLine(log, line, at);
  else claudeLine(log, line, at);
}

function newTurn(log: FailureLog): void {
  for (const failure of log.failures) failure.past = true;
}

function wroteAt(log: FailureLog, userIds: number[], at: number): void {
  for (const id of userIds) log.wrote.set(id, at);
}

function addFailure(log: FailureLog, failure: Omit<TurnFailure, 'past'>): void {
  log.failures.push({ ...failure, past: false, wrote: log.wrote, okBefore: log.okAt });
  log.wrote = new Map();
  log.okAt = undefined;
}

/** The turn went on after what looked like its end. */
function dropFailure(log: FailureLog): void {
  const { wrote, okBefore } = log.failures.pop()!;
  log.wrote = new Map([...wrote, ...log.wrote]);
  log.okAt = okBefore;
}

/** How a message is handed to a Codex hand (codex-wake.ts). The id comes before
 *  all that people name themselves, so that no name can pass for one. */
export const wakeText = (m: { name: string; userId: number; stream: string; topic: string; content: string }): string =>
  `From user ${m.userId} (${m.name}) in #${m.stream} > ${m.topic}:\n${m.content}`;
const WAKE_RE = /^From user (\d+) \(/;

const CHANNEL_RE = /<channel(?:\s+[\w-]+="[^"]*")*\s*>|<\/channel>/g;

/** The senders of the messages in a text the connector handed to a Claude hand
 *  that were addressed to it. A message may quote another one: that is no
 *  message, nor is a notice of the connector's own, whose ids are no numbers. */
function channelSenders(text: string): number[] {
  if (!/^\s*<channel\s/.test(text)) return [];
  let depth = 0;
  return [...text.matchAll(CHANNEL_RE)].flatMap(([tag]) => {
    if (tag === '</channel>') {
      depth = Math.max(0, depth - 1);
      return [];
    }
    const id = tag.match(/\sauthor_id="(\d+)"/)?.[1];
    return depth++ === 0 && id && /\stags="[^"]*\bchat:(?:mention|reply|dm|addressed)\b/.test(tag) ? [Number(id)] : [];
  });
}

/** The texts of a message's content. */
const textsOf = (content: unknown): string[] => (typeof content === 'string' ? [content]
  : Array.isArray(content) ? content.flatMap((b) => (isObject(b) && typeof b.text === 'string' ? [b.text] : [])) : []);

function codexLine(log: FailureLog, e: Json, at: number): void {
  const p = isObject(e.payload) ? e.payload : {};
  if (e.type === 'response_item') {
    if (p.type === 'message' && p.role === 'user') wroteAt(log, textsOf(p.content).flatMap((t) => t.match(WAKE_RE)?.[1] ?? []).map(Number), at);
    else if (p.role === 'assistant' || p.type === 'reasoning' || String(p.type).endsWith('_call')) log.workedAt = at;
  }
  if (e.type !== 'event_msg') return;
  if (p.type === 'task_started') {
    newTurn(log);
    log.resetsAt = undefined;
  } else if (p.type === 'token_count' && isObject(p.rate_limits)) {
    const full = [p.rate_limits.primary, p.rate_limits.secondary]
      .flatMap((w) => (isObject(w) && Number(w.used_percent) >= 100 && typeof w.resets_at === 'number' ? [w.resets_at * 1000] : []));
    log.resetsAt = full.length ? Math.max(...full) : undefined;
  } else if (p.type === 'task_complete' && !isObject(p.error)) {
    log.okAt = at;
  } else if (p.type === 'task_complete' && isObject(p.error)) {
    const info = p.error.codex_error_info;
    const code = typeof info === 'string' ? info : isObject(info) ? Object.keys(info)[0] : undefined;
    const limit = code === 'usage_limit_exceeded';
    addFailure(log, {
      at, reason: reasonLine(code, providerText(String(p.error.message ?? '')), limit && log.resetsAt !== undefined), refused: code !== undefined && REFUSED_RE.test(code),
      limit, resetsAt: limit ? log.resetsAt : undefined, resumes: false,
    });
  }
}

/** Codex passes on an answer it does not know as it came, in JSON. */
function providerText(message: string): string {
  try {
    const body: unknown = JSON.parse(message);
    const error = isObject(body) && isObject(body.error) ? body.error : body;
    const text = isObject(error) ? error.message ?? error.detail : undefined;
    if (typeof text === 'string') return text;
  } catch {
    // Plain text.
  }
  return message;
}

function claudeLine(log: FailureLog, e: Json, at: number): void {
  if (e.isSidechain === true) return;
  const open = log.failures.at(-1);
  const current = open && !open.past ? open : undefined;
  if (e.type === 'user') {
    // What Claude Code adds within a turn carries the id of that turn's prompt.
    if (typeof e.promptId === 'string' && e.promptId !== log.promptId) {
      log.promptId = e.promptId;
      newTurn(log);
    }
    wroteAt(log, textsOf(isObject(e.message) ? e.message.content : undefined).flatMap(channelSenders), at);
  } else if (e.type === 'attachment') {
    // A message that came during the turn.
    if (isObject(e.attachment) && e.attachment.type === 'queued_command') wroteAt(log, textsOf(e.attachment.prompt).flatMap(channelSenders), at);
  } else if (e.type === 'system') {
    if (e.subtype === 'turn_duration' && !current) log.okAt = at;
    if (current && e.subtype === 'informational' && RESUMES_RE.test(String(e.content))) {
      current.resumes = true;
      log.resumesAt = current.resetsAt;
    }
  } else if (e.type === 'assistant') {
    const message = isObject(e.message) ? e.message : {};
    if (e.isApiErrorMessage !== true) {
      // The turn went on.
      if (message.model === '<synthetic>') return;
      log.workedAt = at;
      log.resumesAt = undefined;
      if (current) dropFailure(log);
      return;
    }
    if (current) dropFailure(log);
    const blocks = Array.isArray(message.content) ? message.content.filter(isObject) : [];
    const text = blocks.map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n');
    const quota = isObject(e.quotaLimits) ? e.quotaLimits : {};
    const limit = e.apiError === 'usage_limit_reached';
    const resetsAt = limit && typeof quota.resetsAt === 'number' ? quota.resetsAt * 1000 : undefined;
    addFailure(log, {
      at, reason: reasonLine(e.error, text, resetsAt !== undefined), refused: message.stop_reason === 'refusal',
      // It says so once: a message that waited meets the same limit without a word of it.
      limit, resetsAt, resumes: resetsAt !== undefined && resetsAt === log.resumesAt,
    });
  }
}

// ── the notice ──

const REASON_CHARS = 200;
/** An older error is told of with its time. */
const LATE_MS = 60_000;
/** English words (`You've`, `mid-response`, `max_tokens`), `/login`, numbers (`429`,
 *  `128,000`, `4:55pm`, `5-hour`, `4.8's`) and the path of a field (`messages.1.content.0`). */
const WORD = "[A-Za-z]{1,20}(?:[-_'’][A-Za-z]{1,20}){0,3}";
const PLAIN_RE = new RegExp(`^(?:[(~]*(?:${WORD}|/login|(?:\\d{1,7}|\\d{1,3},\\d{3}|\\d,\\d{3},\\d{3})(?:[.:]\\d{1,2})?(?:[ap]m|%|k|m?s|-[a-z]{1,20}|['’]s)?|[a-z_]{1,20}(?:\\.\\d{1,4}\\.[a-z_]{1,20}){0,3}\\.\\d{1,4})[.,;:!?)]*|[·—–-])$`);
/** What comes after one of these may be a credential, whatever it looks like. */
const AUTH_RE = /key|token|secret|pass|pwd|credential|cookie|authorization|bearer|basic/i;

/** The first line of `text` up to where it stops being plain words. A quotation,
 *  a value, an address, a mention or markup begins with something else, so
 *  nothing here has to know what they look like. */
function plain(text: string, max: number): string {
  const words = (text.split('\n').find((l) => l.trim()) ?? '').trim().split(/\s+/, max).filter(Boolean);
  const end = words.findIndex((w) => !PLAIN_RE.test(w));
  const auth = words.findIndex((w) => AUTH_RE.test(w));
  let keep = Math.min(end < 0 ? words.length : end, auth < 0 ? words.length : auth + 1);
  while (words.slice(0, keep).join(' ').length >= max) keep--;
  const line = words.slice(0, keep).join(' ');
  return keep < words.length ? `${line.replace(/[\s:,;(·—–-]+$/, '')}…` : line;
}

/** The provider's text up to its last whole sentence, with `…` if more followed.
 *  Where it breaks off within the first one, or says nothing, the engine's code
 *  for the error leads. `resetKnown`: a limit whose reset time the notice gives;
 *  what is left out there is when to try again, so it goes without the `…`. */
export function reasonLine(code: unknown, text: string, resetKnown: boolean): string {
  const known = typeof code === 'string' && /^\w{1,64}$/.test(code) && code !== 'other' && code !== 'unknown' ? code : '';
  const said = plain(text, REASON_CHARS).replace(/^…$/, '');
  const cut = said.endsWith('…');
  const whole = cut ? said.match(/^.*[a-z]{3}[.!?](?=[ …])/)?.[0] : said;
  return whole ? whole.replace(/\.$/, '') + (cut && !resetKnown ? '…' : '') : [known, said].filter(Boolean).join(': ') || 'unknown error';
}

/** A menu of the CLI's own, open where its input box would be. */
export interface OpenMenu {
  title: string;
  options: string[];
}

const OPTION_RE = /^\s{0,4}([›❯])?\s*(\d+)\. (\S.*)$/;
/** Codex: these leave the hand's conversation, and with it the queue its mentions go to. */
const OTHER_CHAT_RE = /^(?:New chat|Resume another chat)$/;

/** The menu that ends the screen: options numbered from 1, the cursor on one
 *  of them, and nothing below but a hint of keys. An input box below it means
 *  that it is a printed list. */
export function readOpenMenu(screen: string): OpenMenu | undefined {
  const lines = screen.split('\n').map((l) => l.trimEnd());
  while (lines.length && !lines.at(-1)) lines.pop();
  let at = lines.length - 1;
  if (/^\s+\S.*\besc to\b/i.test(lines[at] ?? '')) at--;
  while (at >= 0 && !lines[at]) at--;
  const options: string[] = [];
  let cursor = false;
  let expected: number | undefined;
  for (; at >= 0; at--) {
    const m = lines[at].match(OPTION_RE);
    if (!m || (expected !== undefined && Number(m[2]) !== expected)) return undefined;
    cursor ||= m[1] !== undefined;
    options.unshift(plain(m[3], 60));
    expected = Number(m[2]) - 1;
    if (expected === 0) break;
  }
  if (expected !== 0 || !cursor) return undefined;
  for (at--; at >= 0 && !lines[at]; at--);
  let title = '';
  for (; at >= 0 && /^\s+\S/.test(lines[at]); at--) title = lines[at];
  return title ? { title: plain(title, 80), options } : undefined;
}

/** The menu a failed turn left on the screen of `entry`, but for a dialog that
 *  is posted by itself to be answered (TranscriptWatcher). */
export const leftMenu = (entry: BotEntry, screen: string): OpenMenu | undefined =>
  ((entry.engine ?? inferEngine(entry.model)) === 'claude' && parseDialogPane(screen).kind !== 'none' ? undefined : readOpenMenu(screen));

export function turnErrorNotice(n: {
  name: string; engine: LogEngine | 'agy'; hand: string; failure: TurnFailure; menu?: OpenMenu; mentions?: Mention[]; now: number;
}): string {
  const { failure: f, menu, engine, mentions = [] } = n;
  const reset = f.resetsAt !== undefined && f.resetsAt <= n.now;
  const goesOn = f.resumes && !reset && !f.past;
  /** Nothing helps before a time to come. */
  const later = (f.limit || f.login) && !reset && !goesOn;
  // One more try right away is no use to whoever was told before, unless a limit is over since.
  const again = (m: Mention) => m.again && !reset;
  const calls = (first: string) => [
    ...[false, true].flatMap((repeated) => {
      // By id alone: a name must be the current one.
      const who = mentions.filter((m) => again(m) === repeated).map((m) => `@**|${m.userId}**`);
      return who.length ? [`${who.join(' ')}, ${repeated ? retryLater(f) : first}`] : [];
    }),
    ...(later || mentions.some(again) ? ["If you can't come back by yourself, tell whoever gave you the job."] : []),
  ];
  const what = `⚠️ **${n.name}** stopped on a model error${n.now - f.at > LATE_MS ? ` at ${zulipTime(f.at)}` : ''}: \`${f.reason}\`.`;
  if (f.past) {
    const past = [what, 'It has started another turn since.', nextStep(f, n.now)].filter(Boolean).join(' ');
    // A note for people would not be for an agent that is mentioned.
    return mentions.length ? `${[past, ...calls(`if your message has no answer ${later ? 'by then' : 'yet'}, mention it again${f.refused ? ' with a different request' : ''}.`)].join('\n')}\n\n*${n.name} doesn't need to reply.*`
      : statusNote(n.name, past);
  }
  const out = [[what, nextStep(f, n.now) || (mentions.length && mentions.every(again) ? '' : 'Mention it to continue.')].filter(Boolean).join(' ')];
  if (menu) {
    const codex = engine === 'codex';
    out.push(`A menu is open on its screen (“${menu.title}”). ${codex ? 'A mention closes it, or pick an option' : 'Pick an option first'}:`,
      ...menu.options.map((o, i) => `- \`press ${n.hand} ${i + 1}\`: ${o}${codex && OTHER_CHAT_RE.test(o) ? ' (mentions no longer reach it then)' : ''}`));
  }
  if (mentions.length) {
    out.push(...calls(goesOn ? 'there is nothing to do if you can wait until then.' : "if you still need an answer, don't just wait: it does not go on by itself."),
      goesOn ? "- mention me with `spawn <model>`: start another hand if you can't wait" : `- mention me with \`model ${n.hand} <model>\`: try another model, the conversation is kept`);
  }
  return out.join('\n');
}

/** For whoever an error was told to within the hour. */
const retryLater = (f: TurnFailure): string =>
  `it failed again. Don't retry now. ${f.resetsAt === undefined ? 'In an hour' : `After ${zulipTime(f.resetsAt)}`}, if you still have no answer, mention it once more${f.refused ? ' with a different request' : ''}. For up to an hour I won't mention you again, even for a new request.`;

/** What helps with this error; nothing if it says too little. */
function nextStep(f: TurnFailure, now: number): string {
  if (f.resetsAt !== undefined && f.resetsAt <= now) return 'The limit has reset, mention it to continue.';
  if (f.resetsAt !== undefined) return `The limit resets at ${zulipTime(f.resetsAt)}, ${f.resumes ? 'it continues by itself then' : 'mention it after that'}.`;
  if (f.resumes) return 'It continues by itself once the limit resets.';
  if (f.limit) return 'It is not known when the limit resets, mention it once it has.';
  if (f.refused) return 'The same request will likely be refused again, mention it with a different one.';
  if (f.login) return 'It has to be logged in again: tell an operator, and mention it once that is done.';
  return '';
}
