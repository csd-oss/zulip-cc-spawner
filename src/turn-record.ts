/**
 * How a hand's turns ended, as its registry record keeps it: for `list`, for
 * `models`, and for whom the notice about an error mentions (turn-error.ts).
 *
 * Whoever is mentioned may answer in the topic, and so start a turn that fails
 * again at once. So nobody is mentioned more than twice an hour for a hand,
 * and the second time says not to wait for another. A turn that ends well does
 * not begin the count anew: with a model that fails on and off, those mentioned
 * could keep each other going.
 */
import { listText, relativeActivity } from './list-format.js';
import { zulipTime } from './notices.js';
import type { BotEntry } from './registry.js';

export interface TurnRecord {
  /** Turns before this are not counted for a model: which one the hand had then is not known. */
  since: string;
  /** Up to here (log time) the ends of turns are in this record. */
  upTo?: string;
  /** The error that ended the hand's last turn; gone once it works again. */
  error?: { at: string; reason: string };
  models: Record<string, ModelTurns>;
  /** When a turn last ended well. */
  okAt?: string;
  /** User id → when they last addressed the hand, of those who still count (whoWaits). */
  wrote?: Record<string, string>;
  /** User id → when they were mentioned for an error, within the hour before the last mention. */
  mentioned?: Record<string, string[]>;
}

interface ModelTurns {
  okAt?: string;
  /** When turns ended on an error, since `okAt`. */
  errors?: string[];
  /** Of the last of them. */
  reason?: string;
  resetsAt?: string;
}

const HOUR_MS = 3600_000;
const MENTIONS_PER_HOUR = 2;
/** A job may go on this long through several turns that end well. */
const JOB_MS = 12 * HOUR_MS;
/** An error without a reset time says nothing about a model after this long. */
const NEWS_MS = 24 * HOUR_MS;
const MAX_ERRORS = 100;
const LIST_REASON_CHARS = 60;

const iso = (ms: number): string => new Date(ms).toISOString();

export const newTurnRecord = (since: number): TurnRecord => ({ since: iso(since), models: {} });

/** A turn ended at `at`: well, or on `error`. */
export function noteEnd(was: TurnRecord, model: string, at: number, error?: { reason: string; resetsAt?: number }): TurnRecord {
  const time = iso(at);
  const r = !error && time > (was.okAt ?? '') ? { ...was, okAt: time } : was;
  if (time <= (r.upTo ?? '')) return r;
  const before = r.models[model];
  const turns: ModelTurns = error
    ? { okAt: before?.okAt, errors: [...(before?.errors ?? []), time].slice(-MAX_ERRORS), reason: error.reason, resetsAt: error.resetsAt === undefined ? undefined : iso(error.resetsAt) }
    : { okAt: time };
  return {
    ...r, upTo: time,
    error: error && { at: time, reason: error.reason },
    models: time > r.since ? { ...r.models, [model]: turns } : r.models,
  };
}

/** The model answered at `at`, in a turn that goes on. */
export const noteWork = (r: TurnRecord, at: number): TurnRecord => (r.error && r.error.at < iso(at) ? { ...r, error: undefined } : r);

const counts = (r: TurnRecord, wroteAt: string, now: number): boolean => wroteAt > (r.okAt ?? '') || wroteAt > iso(now - JOB_MS);

/** These addressed the hand: user id → when. Whoever no longer counts is dropped. */
export function noteWrote(r: TurnRecord, wrote: ReadonlyMap<number, number>, now: number): TurnRecord {
  if (!wrote.size) return r;
  const all = { ...r.wrote };
  for (const [id, at] of wrote) if (iso(at) > (all[id] ?? '')) all[id] = iso(at);
  const still = Object.fromEntries(Object.entries(all).filter(([, at]) => counts(r, at, now)));
  return JSON.stringify(still) === JSON.stringify(r.wrote ?? {}) ? r : { ...r, wrote: still };
}

export interface Mention {
  userId: number;
  /** Mentioned within the hour already. */
  again: boolean;
}

/**
 * Who may wait for a hand whose turn failed: everyone who addressed it since its
 * last turn that ended well, or within JOB_MS. If that is nobody, whoever spawned
 * it, unless it is at another turn by now (`past`). Never the hand itself, nor
 * the spawner.
 */
export function whoWaits(entry: BotEntry, past: boolean, spawnerId: number | undefined, now: number): Mention[] {
  const r = entry.turns;
  const others = (ids: number[]) => ids.filter((id) => id !== entry.botUserId && id !== spawnerId);
  const wrote = others(Object.entries(r?.wrote ?? {}).flatMap(([id, at]) => (counts(r!, at, now) ? [Number(id)] : [])));
  return (wrote.length || past || !entry.spawnedBy ? wrote : others([entry.spawnedBy.userId])).flatMap((userId) => {
    const lately = recent(r, userId, now).length;
    return lately < MENTIONS_PER_HOUR ? [{ userId, again: lately > 0 }] : [];
  });
}

const recent = (r: TurnRecord | undefined, userId: number, now: number): string[] =>
  (r?.mentioned?.[userId] ?? []).filter((at) => at > iso(now - HOUR_MS));

export function noteMentions(r: TurnRecord, mentions: Mention[], now: number): TurnRecord {
  if (!mentions.length) return r;
  const ids = new Set([...Object.keys(r.mentioned ?? {}).map(Number), ...mentions.map((m) => m.userId)]);
  const times = [...ids].map((id) => [id, [...recent(r, id, now), ...(mentions.some((m) => m.userId === id) ? [iso(now)] : [])]] as [number, string[]]);
  return { ...r, mentioned: Object.fromEntries(times.filter(([, at]) => at.length)) };
}

/** For the hand's row in `list`: nothing, or that its last turn failed. */
export function listTurnError(entry: BotEntry, now: number): string {
  const error = entry.turns?.error;
  if (!error) return '';
  const { reason } = error;
  const short = reason.length <= LIST_REASON_CHARS ? reason : `${reason.slice(0, LIST_REASON_CHARS).replace(/[\s.,:;·—–-]*(?:\s\S*)?$/, '')}…`;
  return ` · ⚠️ model error ${relativeActivity(error.at, now)}: ${listText(short)}`;
}

/**
 * For `models`: the models whose latest turns, over all of these hands, ended on
 * errors that still say something. It is known only that those turns failed, not
 * that the model does: a hand elsewhere may have another account or route.
 */
export function failingModels(hands: BotEntry[], now: number): string {
  const lines = [...new Set(hands.flatMap((e) => Object.keys(e.turns?.models ?? {})))].sort().flatMap((model) => {
    const turns = hands.flatMap((e) => e.turns?.models[model] ?? []);
    const okAt = turns.map((t) => t.okAt ?? '').sort().at(-1)!;
    const failing = turns
      .filter((t) => (t.resetsAt ? t.resetsAt > iso(now) : (t.errors?.at(-1) ?? '') > iso(now - NEWS_MS)))
      .map((t) => ({ ...t, errors: t.errors!.filter((at) => at > okAt) }))
      .filter((t) => t.errors.length)
      .sort((a, b) => (a.errors.at(-1)! < b.errors.at(-1)! ? 1 : -1));
    if (!failing.length) return [];
    const [last] = failing;
    const count = failing.reduce((n, t) => n + t.errors.length, 0);
    const what = count === 1 ? 'last turn failed' : `last ${count >= MAX_ERRORS ? `${MAX_ERRORS}+` : count} turns failed, the latest`;
    const reset = last.resetsAt ? `, the limit resets at ${zulipTime(Date.parse(last.resetsAt))}` : '';
    return [`* \`${model}\`: ${what} ${relativeActivity(last.errors.at(-1), now)}: \`${last.reason}\`${reset}`];
  });
  return lines.length ? ['⚠️ Model errors in the latest turns of hands on this server:', ...lines].join('\n') : '';
}
