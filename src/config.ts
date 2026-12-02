/**
 * Spawner configuration — ~/.cc-spawner/config.json (or $CC_SPAWNER_CONFIG)
 * plus env overrides for the timing knobs.
 *
 * Fail-closed by design: empty `allowedStreams` means the spawner answers
 * nowhere (`["*"]`: every stream the spawner bot is subscribed to); empty
 * `allowedUsers` + `allowedGroups` means nobody may drive it.
 * A template is written on first run so the operator has something concrete
 * to fill in. Secrets never live here: the two zuliprc files are referenced
 * by path.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface SpawnerConfig {
  /** zuliprc of the spawner's own bot — listens for commands, posts replies. */
  spawnerRc: string;
  /** zuliprc of the HUMAN account that owns the hands' bots (creates them,
   *  reads their keys back, subscribes them to streams). Bots cannot do this. */
  adminRc: string;
  /**
   * Streams the spawner answers in (names, case-insensitive). Checked before
   * every other auth leg; the spawner must also be subscribed to them, since
   * Zulip delivers stream messages to subscribers only. Empty ⇒ deny everywhere.
   */
  allowedStreams: string[];
  /** Zulip user ids allowed unconditionally. */
  allowedUsers: number[];
  /** Optional owner for other creators' hands; absent/null means no owner.
   * Still subject to the ordinary command allow-lists. */
  ownerUserId?: number | null;
  /** Force-legacy admins only; omitted falls back to ownerUserId, [] disables.
   * Does not grant other owner powers or bypass command allow-lists. */
  adminUserIds?: number[];
  /** Restrict raw keys, permission answers and rehome to creator/owner.
   * Default false preserves collaborative upstream controls. */
  creatorOnlyControls?: boolean;
  /** Zulip user-group ids whose members may drive the spawner (system groups
   *  like role:administrators work too; membership is checked recursively). */
  allowedGroups: number[];
  /** Bot user ids of RESIDENT agents allowed to summon/dismiss their own hands;
   *  `"*"` allows every bot. Hands this spawner created are always refused (no
   *  recursion). */
  allowedResidents: (number | '*')[];
  /** Max concurrently alive hands. */
  maxSessions: number;
  /** Reap a hand after this long without PUBLIC Zulip activity (default 24h). */
  inactivityMs: number;
  /** Reaper sweep interval (default 10 min). */
  reapIntervalMs: number;
  /** Transcript/dialog watch interval (default 20s). */
  watchIntervalMs: number;
  /** Legacy hands’ cwd; must remain unchanged for transcript continuity. */
  projectDir: string;
  /** Root for new hands’ empty working directories; defaults to projectDir/hands. */
  workRoot?: string;
  /** OS user the hands run as (via `sudo -n -u`). Required unless `devMode`. */
  agentsUser?: string;
  /** Run hands as the spawner's own user (dev machine only: hands can then
   *  read the operator's zuliprc). Must be set explicitly. */
  devMode: boolean;
  /** tmux socket of the agents' tmux server. On the box that server runs as its
   *  own systemd unit (cc-agents-tmux.service) so stopping the spawner never
   *  kills hands. Unset ⇒ tmux's default socket for the agents user. */
  tmuxSocket?: string;
  /** Rows of a new hand's terminal (default 50; tmux's own default is 24). A
   *  permission prompt is answered from Zulip only when it is on screen from
   *  its title down, so the taller the terminal, the fewer prompts need it
   *  grown first. */
  paneRows: number;
  /** Columns of a new hand's terminal. Unset ⇒ tmux's `default-size` (80). */
  paneCols?: number;
  /** How tall the spawner may make a hand's terminal for a prompt that does
   *  not fit it (default 1000 rows); it goes back to `paneRows` afterwards. */
  paneMaxRows: number;
  /** Home of that user: Claude Code transcripts live under <home>/.claude. */
  agentsHome: string;
  /** Per-hand files (zuliprc, bridge config, seed, zulip_mcp state), one
   *  directory per hand, owned by the agents user. */
  handsDir: string;
  /** Env file sourced into every hand (e.g. model endpoint + API key), rendered by your secret manager.
   *  Unset ⇒ the hand inherits only what the agents user's tmux server has. */
  agentsEnvFile?: string;
  /** Claude Code CLI, absolute path as the agents user sees it. */
  claudeBin: string;
  codexBin?: string;
  /** Antigravity CLI (`agy`) for `ag-` hands, absolute path as the agents user sees it (default `agy`). */
  agyBin?: string;
  /** HOME (and XDG dirs) agy runs with — where its login lives. Must be
   *  outside `agentsHome`, readable by the agents user; the login is never
   *  copied into the hands' HOME. Unset ⇒ agy hands cannot start. */
  agyHome?: string;
  /** agy permissions. `allow` (default, YOLO like codex/claude hands):
   *  `agy acp --dangerously-skip-permissions`, and any request agy still sends
   *  is answered allow_once. `deny`: launched without the flag, requests are
   *  answered reject_once. Every answer is logged. */
  agyPermission?: 'allow' | 'deny';
  /** Per-turn idle-progress timeout for agy hands (ms): no ACP event for this
   *  long, and no tool call running, ⇒ session/cancel and a notice (a turn
   *  agy does not end after it degrades the hand). Default 600000 (10 min);
   *  0 disables. */
  agyTurnIdleMs?: number;
  /** Optional hard cap on one agy turn (ms), tool calls included; same handling. Default off (0/unset). */
  agyTurnMaxMs?: number;
  /** node binary that runs zulip_mcp under the bridge. */
  nodeBin: string;
  /** zulip_mcp entry point (build/index.js). */
  zulipMcp: string;
  /** Claude Code plugin id of the MCPL bridge (dev-channel flag target). */
  bridgePlugin: string;
  /**
   * Extra HTTP headers every hand sends with its model requests
   * (ANTHROPIC_CUSTOM_HEADERS) — e.g. per-hand attribution for an inference
   * gateway's ledger. Values may use {hand}, {spawnedBy}, {stream}, {topic}.
   * Empty ⇒ none. Header names and values must be printable ASCII.
   */
  attributionHeaders: Record<string, string>;
  /** DM gate for hands (bridge `dmAllowlist`): channel or author ids whose DMs
   *  reach a hand. [] ⇒ no DMs (fail closed). */
  handDmAllowlist: string[];
  /** zulip_mcp per-channel catch-up ceiling for hands. */
  catchupLimit: number;
}

const HOME = homedir();
export const STATE_DIR = process.env.CC_SPAWNER_STATE_DIR ?? join(HOME, '.cc-spawner');
export const REGISTRY_PATH = join(STATE_DIR, 'registry.json');
export const STATE_PATH = join(STATE_DIR, 'state.json');

const DEFAULTS: SpawnerConfig = {
  spawnerRc: join(STATE_DIR, 'spawner.zuliprc'),
  adminRc: join(STATE_DIR, 'admin.zuliprc'),
  allowedStreams: [],
  allowedUsers: [],
  creatorOnlyControls: false,
  allowedGroups: [],
  allowedResidents: [],
  devMode: false,
  maxSessions: 10,
  inactivityMs: 24 * 60 * 60 * 1000,
  reapIntervalMs: 10 * 60 * 1000,
  watchIntervalMs: 20 * 1000,
  paneRows: 50,
  paneMaxRows: 1000,
  projectDir: join(HOME, 'workspace'),
  agentsHome: HOME,
  handsDir: join(HOME, '.cc-hands'),
  claudeBin: join(HOME, '.local/bin/claude'),
  nodeBin: 'node',
  zulipMcp: join(HOME, 'zulip_mcp/build/index.js'),
  bridgePlugin: 'mcpl-bridge@mcpl-bridge-dev',
  attributionHeaders: {},
  handDmAllowlist: [],
  catchupLimit: 500,
};

export function configPath(): string {
  return process.env.CC_SPAWNER_CONFIG ?? join(STATE_DIR, 'config.json');
}

export function loadConfig(): SpawnerConfig {
  const path = configPath();
  let fileCfg: Partial<SpawnerConfig> = {};
  if (existsSync(path)) {
    fileCfg = JSON.parse(readFileSync(path, 'utf8')) as Partial<SpawnerConfig>;
  } else {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, JSON.stringify(DEFAULTS, null, 2) + '\n', { mode: 0o600 });
    console.warn(`[config] wrote template config to ${path} — fill in allowedStreams and allowedUsers/allowedGroups (currently deny-all)`);
  }
  const cfg: SpawnerConfig = { ...DEFAULTS, ...fileCfg };

  if (cfg.adminUserIds !== undefined && (!Array.isArray(cfg.adminUserIds) ||
      cfg.adminUserIds.some(id => !Number.isSafeInteger(id) || id <= 0))) throw new Error('adminUserIds must be an array of positive user ids');
  if (cfg.ownerUserId != null && (!Number.isSafeInteger(cfg.ownerUserId) || cfg.ownerUserId <= 0)) throw new Error('ownerUserId must be a positive user id');
  if (typeof cfg.creatorOnlyControls !== 'boolean') throw new Error('creatorOnlyControls must be a boolean');

  const cells = (key: 'paneRows' | 'paneCols' | 'paneMaxRows', min: number, max: number): void => {
    const n = cfg[key];
    if (n !== undefined && (!Number.isInteger(n) || n < min || n > max)) throw new Error(`${key} must be a whole number from ${min} to ${max}`);
  };
  cells('paneRows', 24, 1000);
  cells('paneCols', 40, 500);
  cells('paneMaxRows', cfg.paneRows, 5000);

  const envNum = (name: string, current: number): number => {
    const raw = process.env[name];
    if (!raw) return current;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`bad ${name}: ${raw}`);
    return n;
  };
  cfg.inactivityMs = envNum('CC_SPAWNER_INACTIVITY_MS', cfg.inactivityMs);
  cfg.reapIntervalMs = envNum('CC_SPAWNER_REAP_INTERVAL_MS', cfg.reapIntervalMs);
  cfg.watchIntervalMs = envNum('CC_SPAWNER_WATCH_INTERVAL_MS', cfg.watchIntervalMs);

  for (const [key, file] of [['spawnerRc', cfg.spawnerRc], ['adminRc', cfg.adminRc]] as const) {
    if (!existsSync(file)) throw new Error(`${key}: no zuliprc at ${file}`);
  }
  if (cfg.allowedStreams.length === 0) {
    console.warn('[config] allowedStreams is empty — every command will be denied until it is populated');
  }
  if (cfg.allowedUsers.length === 0 && cfg.allowedGroups.length === 0) {
    console.warn('[config] allowedUsers and allowedGroups are empty — every command will be denied until one is populated');
  }
  if (!cfg.agentsUser && !cfg.devMode) {
    throw new Error('agentsUser is unset — set it (hands run as that OS user), or set "devMode": true to run hands as this user on a dev machine');
  }
  if (cfg.agentsUser && cfg.devMode) throw new Error('set either agentsUser or devMode, not both');
  validateAgyConfig(cfg);
  return cfg;
}

/**
 * Canonical form of a path that may not exist yet: realpath of the deepest
 * existing ancestor (symlinks resolved), plus the remaining components.
 * Anything other than "does not exist" (e.g. EACCES) fails closed.
 */
function canonicalPath(p: string): string {
  const missing: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(realpathSync(cur), ...missing.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new Error(`cannot verify where ${p} resolves (${code ?? (err as Error).message})`);
      const parent = dirname(cur);
      if (parent === cur) return join(cur, ...missing.reverse());
      missing.push(basename(cur));
      cur = parent;
    }
  }
}

/** `child` is `parent` or below it, compared component by component. */
function within(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

/**
 * agy's login HOME must stay apart from the hands' HOME (never inside it).
 * Checked on both the spelled and the canonical (symlink-resolved) paths, so
 * neither an in-tree name like `..agy` nor a symlink pointing into
 * agentsHome passes. Re-checked at every agy launch.
 */
export function validateAgyConfig(cfg: Pick<SpawnerConfig, 'agyHome' | 'agentsHome' | 'agyPermission' | 'agyTurnIdleMs' | 'agyTurnMaxMs'>): void {
  if (cfg.agyPermission !== undefined && cfg.agyPermission !== 'allow' && cfg.agyPermission !== 'deny') {
    throw new Error('agyPermission must be "allow" or "deny"');
  }
  for (const key of ['agyTurnIdleMs', 'agyTurnMaxMs'] as const) {
    const v = cfg[key];
    if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0)) throw new Error(`${key} must be a whole number of milliseconds (0 = off)`);
  }
  if (cfg.agyHome === undefined) return;
  if (typeof cfg.agyHome !== 'string' || !isAbsolute(cfg.agyHome)) throw new Error('agyHome must be an absolute path');
  const refuse = () => new Error('agyHome must be outside agentsHome (symlinks resolved): the agy login is never placed in the hands\' HOME');
  // As spelled first (no filesystem access needed to refuse), then canonical.
  if (within(resolve(cfg.agentsHome), resolve(cfg.agyHome))) throw refuse();
  const homes = [resolve(cfg.agentsHome), canonicalPath(cfg.agentsHome)];
  const agy = [resolve(cfg.agyHome), canonicalPath(cfg.agyHome)];
  if (homes.some((h) => agy.some((g) => within(h, g)))) throw refuse();
}
