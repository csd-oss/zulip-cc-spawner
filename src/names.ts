import { inferEngine } from './codex.js';
import { modelSlug } from './commands.js';

/** Effort is cosmetic: strip it when comparing hand identities, including legacy names. */
export function handIdentityName(name: string): string {
  return name.toLowerCase().replace(/^(\[[^\] /]+)\/[^\] ]+(\] )/, '$1$2');
}

export function effortAbbreviation(effort?: string): string {
  if (!effort || effort === 'default') return 'd';
  const abbreviations: Record<string, string> = {
    minimal: 'min', low: 'low', medium: 'med', high: 'h', xhigh: 'xh',
    max: 'max', ultra: 'u', ultracode: 'u', persistent: 'p',
  };
  const abbreviation = abbreviations[effort];
  if (!abbreviation) throw new Error('bad hand effort');
  return abbreviation;
}

/** Display/tmux prefix per engine: cc (claude), cx (codex), ag (agy). */
export function harnessFor(engine?: string): string {
  return engine === 'codex' ? 'cx' : engine === 'agy' ? 'ag' : 'cc';
}

/** Harness label is separate from the model; infer cc/cx/ag unless explicitly selected. */
export function handName(model: string, friendly: string, harness = harnessFor(inferEngine(model)), effort?: string) {
  if (!/^[a-z0-9-]+$/.test(harness) || !/^[A-Za-z0-9-]{1,24}$/.test(friendly)) throw new Error('bad hand name');
  const label = `${harness}-${modelSlug(model)}`;
  const personaName = `[${label}/${effortAbbreviation(effort)}] ${friendly}`;
  const shortName = `${harness}-${friendly.toLowerCase()}`;
  if (personaName.length > 49 || shortName.length > 40 || `${shortName}-bot`.length > 44) throw new Error('hand name too long');
  return { personaName, shortName };
}

/** Display name only: never derive persistent paths from a changed model.
 *  `effort` is the effort to show (default: the stored one); agy hands show
 *  the effort agy actually resolved, which a stored "default" does not name. */
export function modelDisplayName(entry: { personaName: string; suffix: string; friendlyName?: string; harness?: string; engine?: string; effort?: string }, model: string, effort = entry.effort): string {
  const harness = entry.harness ?? harnessFor(entry.engine);
  if (entry.friendlyName !== undefined) return handName(model, entry.friendlyName, harness, effort).personaName;
  const bracket = entry.personaName.match(/^\[[^\]]+\] (.+)$/);
  if (bracket) return handName(model, bracket[1], harness, effort).personaName;
  return handName(model, entry.suffix, harness, effort).personaName;
}

/** The reserved `hand:` prefix is case-insensitive; the encoded tmux name is exact. */
const HAND_TARGET_PREFIX = /^hand:/i;

export function isHandTarget(target: string): boolean {
  return HAND_TARGET_PREFIX.test(target);
}

/** Reserved, parser-safe address for imported identities with colliding aliases. */
export function canonicalHandTarget(entry: { tmuxSession: string }): string {
  return 'hand:' + encodeURIComponent(entry.tmuxSession)
    .replace(/[!'()*_.~]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
