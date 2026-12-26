import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { after, test } from 'node:test';
import { AcpClosedError, AcpConnection, AcpError, AcpProtocolError, methodNotFound } from '../src/acp.js';
import { SpawnerActions } from '../src/actions.js';
import { AGY_FAILURE, AGY_KILL_SH, AGY_LAUNCH_SH, AGY_TURN_IDLE_DEFAULT_MS, AgyRuntime, agyAcpArgs, agySpawn, type AgySpawn, agyArgv, agyMcpServers, isAgyModel, resolveAgyModel, silentTurnNotice, usageSummary, turnError, oneLine } from '../src/agy.js';
import { CodexWake, addressed } from '../src/codex-wake.js';
import { codexArgs, inferEngine } from '../src/codex.js';
import { effortError, learnAgyModels, modelCapability, modelsListing, parseCommand, resolveModel } from '../src/commands.js';
import { commandHelp, commandPage, enginesHelp } from '../src/help.js';
import { validateAgyConfig, type SpawnerConfig } from '../src/config.js';
import { handPaths } from '../src/handfiles.js';
import { LocalHost } from '../src/host.js';
import { ClaudeLauncher } from '../src/launcher.js';
import { handName } from '../src/names.js';
import { announced, type Notifier } from '../src/notifier.js';
import type { Provisioner } from '../src/provision.js';
import { Reaper } from '../src/reaper.js';
import { Registry, type BotEntry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import type { ZulipMessage } from '../src/zulip.js';
import { ControlState, ZulipControl } from '../src/control.js';
import { testConfig, tmp, withHandPanes } from './helpers.js';

const FAKE_AGY = resolve(import.meta.dirname, 'fixtures/fake-agy.mjs');
const FORK_LAUNCHER = resolve(import.meta.dirname, 'fixtures/fork-launcher.mjs');
// Whatever a failing test leaves running, no fake child outlives the file.
const runtimes: AgyRuntime[] = [];
after(() => Promise.all(runtimes.map((r) => r.shutdown())));

type Logged = { ev: string; pid: number; alive?: number[]; child?: number; argv?: string[]; msg?: { id?: unknown; method?: string; params?: any; result?: any }; text?: string; answer?: any; cancelled?: boolean; cwd?: string; env?: Record<string, string> };

function setup(overrides: Partial<SpawnerConfig> = {}) {
  const dir = tmp('agy-');
  const agyHome = join(dir, 'agy-home');
  mkdirSync(agyHome, { recursive: true });
  const cfg = testConfig(dir, { agyBin: FAKE_AGY, agyHome, ...overrides });
  const registry = new Registry(join(dir, 'registry.json'));
  const posts: string[] = [];
  const notifier = { postHome: async (_e: unknown, text: string) => { posts.push(text); return 1; }, reply: async () => {}, dm: async () => {} } as Notifier;
  const workDir = join(dir, 'work', 'ag-scout');
  mkdirSync(workDir, { recursive: true });
  const entry = {
    suffix: 'scout', personaName: '[ag-gemini-4-neo/d] scout', botUserId: 42, botEmail: 'ag-scout-bot@x',
    tmuxSession: 'ag-scout', streamName: 'cc-hands', streamId: 7, topic: 't', handDir: join(cfg.handsDir, 'ag-scout'),
    workDir, harness: 'ag', engine: 'agy', model: 'gemini-4-neon-high', sessionId: '', spawnedAt: new Date().toISOString(),
    lastActivity: new Date().toISOString(), status: 'alive', seedFile: join(cfg.handsDir, 'ag-scout', 'seed.txt'),
  } as BotEntry;
  registry.add(entry);
  const runtime = (extra: Partial<ConstructorParameters<typeof AgyRuntime>[0]> = {}) => {
    const rt = new AgyRuntime({ cfg, registry, notifier, setupTimeoutMs: 10_000, stopTimeoutMs: 2000, ...extra });
    runtimes.push(rt);
    return rt;
  };
  const log = (): Logged[] => existsSync(join(agyHome, 'log.jsonl'))
    ? readFileSync(join(agyHome, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const sent = (method: string) => log().filter((l) => l.ev === 'recv' && l.msg?.method === method).map((l) => l.msg!);
  return { dir, cfg, agyHome, registry, posts, notifier, entry, workDir, runtime, log, sent };
}

const start = (s: ReturnType<typeof setup>, rt: AgyRuntime, seed = 'seed hello') =>
  rt.start(s.entry, { model: s.entry.model, resume: false, sessionId: '', seed, workDir: s.workDir, streamName: s.entry.streamName });

async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('engine selection: gemini-* → agy, ag- names; agy ids split into family + effort', () => {
  assert.equal(inferEngine('gemini-4-neon-high'), 'agy');
  assert.equal(inferEngine('Gemini-4-carbon'), 'agy');
  assert.equal(inferEngine('gpt-5.5'), 'codex');
  assert.equal(inferEngine('claude-opus-5-5'), 'claude');
  assert.equal(inferEngine('my-gemini-4'), 'claude'); // explicit prefix only, no guessing
  assert.equal(isAgyModel('gemini-4-hydrogen-xhigh'), true);
  assert.deepEqual(handName('gemini-4-neon', 'Scout', 'ag', 'high'), { personaName: '[ag-neon-4/h] Scout', shortName: 'ag-scout' });
  // A legacy exact id (no stored effort) still names its effort in the slug.
  assert.deepEqual(handName('gemini-4-neon-high', 'Scout'), { personaName: '[ag-neon-4-high/d] Scout', shortName: 'ag-scout' });
  assert.deepEqual(parseCommand('spawn gemini-4-neon-high name=scout'), { kind: 'spawn', model: 'gemini-4-neon', friendly: 'scout', effort: 'high' });
  assert.deepEqual(parseCommand('spawn other engine=agy'), { kind: 'spawn', model: 'other', friendly: undefined, effort: undefined, engine: 'agy' });
  assert.ok(commandPage(commandHelp('spawn')!).includes('`claude`, `codex` or `agy`'));
  assert.match(String((parseCommand('spawn x engine=gemini') as { error?: string }).error), /claude, codex or agy/);
});

test('config: agyHome must be absolute and outside the hands HOME; permission policy is allow|deny', () => {
  assert.doesNotThrow(() => validateAgyConfig({ agentsHome: '/home/cc-agents', agyHome: '/srv/agy-home' }));
  assert.doesNotThrow(() => validateAgyConfig({ agentsHome: '/home/cc-agents' }));
  assert.throws(() => validateAgyConfig({ agentsHome: '/home/cc-agents', agyHome: '/home/cc-agents' }), /outside agentsHome/);
  assert.throws(() => validateAgyConfig({ agentsHome: '/home/cc-agents', agyHome: '/home/cc-agents/.agy' }), /outside agentsHome/);
  assert.throws(() => validateAgyConfig({ agentsHome: '/home/cc-agents', agyHome: 'rel/agy' }), /absolute/);
  assert.throws(() => validateAgyConfig({ agentsHome: '/h', agyPermission: 'ask' as never }), /allow" or "deny/);
});

test('argv: agy runs as the agents user in the workdir with agy-only HOME/XDG', () => {
  const s = setup();
  const dev = agyArgv(s.cfg, '/w', ['acp']);
  assert.equal(dev.cmd, 'sh');
  assert.deepEqual(dev.args.slice(0, 5), ['-c', AGY_LAUNCH_SH, 'agy-acp', '/w', s.cfg.agentsEnvFile]);
  assert.ok(dev.args.includes(`HOME=${s.agyHome}`));
  assert.ok(dev.args.includes(`XDG_CONFIG_HOME=${s.agyHome}/.config`));
  assert.deepEqual(dev.args.slice(-2), [FAKE_AGY, 'acp']);
  assert.ok(!dev.args.some((a) => a.includes(s.cfg.agentsHome) && a.startsWith('HOME=')));
  const sudo = agyArgv({ ...s.cfg, agentsUser: 'cc-agents', devMode: false }, '/w', ['acp']);
  // `-C 4`: sudo keeps fd 3, the launch record's pipe (needs closefrom_override).
  assert.deepEqual(sudo.args.slice(0, 8), ['-n', '-H', '-C', '4', '-u', 'cc-agents', '--', 'sh']);
  assert.equal(sudo.cmd, 'sudo');
  assert.throws(() => agyArgv({ ...s.cfg, agyHome: undefined }, '/w', ['acp']), /agyHome/);
});

test('MCP transport per session: same command/args/env as the codex hand gets', () => {
  const s = setup();
  const [server] = agyMcpServers(s.cfg, { tmuxSession: 'ag-scout', streamName: 'cc-hands', handDir: s.entry.handDir, workDir: s.workDir });
  const p = handPaths(s.cfg.handsDir, 'ag-scout', s.entry.handDir);
  const codex = codexArgs(s.cfg, { personaName: 'x', workDir: s.workDir, model: 'gpt-5', sessionId: '', resume: false, tmuxSession: 'ag-scout',
    bridgeConfig: p.bridgeConfig, seedFile: p.seed, spawnedBy: 'u', streamName: 'cc-hands', topic: 't' });
  assert.equal(codex.find((a) => a.startsWith('mcp_servers.zulip.command=')), `mcp_servers.zulip.command=${JSON.stringify(server.command)}`);
  assert.equal(codex.find((a) => a.startsWith('mcp_servers.zulip.args=')), `mcp_servers.zulip.args=${JSON.stringify(server.args)}`);
  const env = Object.fromEntries(server.env.map((e) => [e.name, e.value]));
  assert.equal(codex.find((a) => a.startsWith('mcp_servers.zulip.env=')),
    `mcp_servers.zulip.env={${Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',')}}`);
  assert.equal(env.HOME, s.cfg.agentsHome);
  assert.equal(env.MCPL_ENABLED, 'false');
  assert.equal(env.ZULIP_RC_PATH, p.zuliprc);
});

test('start: version logged, initialize → session/new {cwd, mcpServers} → set_model → seed prompt streamed', async () => {
  const s = setup();
  const rt = s.runtime();
  const { sessionId } = await start(s, rt);
  assert.equal(sessionId, 'sess-1');
  await rt.idle('ag-scout');
  const log = s.log();
  assert.ok(log.some((l) => l.ev === 'version'), 'agy --version at hand start');
  const spawn = log.find((l) => l.ev === 'spawn')!;
  assert.equal(spawn.cwd, s.workDir);
  assert.equal(spawn.env!.HOME, s.agyHome);
  assert.equal(spawn.env!.XDG_CONFIG_HOME, join(s.agyHome, '.config'));
  const methods = log.filter((l) => l.ev === 'recv' && l.msg?.method).map((l) => l.msg!.method);
  // agy's default (gemini-4-neon-high) is already the requested model: confirmed, no set_model.
  assert.deepEqual(methods, ['initialize', 'session/new', 'session/prompt']);
  assert.ok(spawn.argv!.includes('--disable-telemetry'));
  const created = s.sent('session/new')[0];
  assert.equal(created.params.cwd, s.workDir);
  assert.deepEqual(created.params.mcpServers, agyMcpServers(s.cfg, { ...s.entry, workDir: s.workDir }));
  assert.deepEqual(s.sent('session/prompt')[0].params, { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'seed hello' }] });
  const view = rt.peek('ag-scout', 50)!;
  assert.equal(view.version, 'agy 9.9.9-fake');
  assert.deepEqual(view.usage, { used: 10, size: 1000 });
  assert.deepEqual(view.turnUsage, { inputTokens: 1, outputTokens: 2 });
  const text = view.lines.join('\n');
  assert.match(text, /echo: seed hello \(turn 1\)/);
  assert.match(text, /🔧 Read file \[pending\]/);
  assert.match(text, /↳ Read file: completed/);
  assert.match(text, /— turn ended \(end_turn\)/);
  assert.equal(rt.models(s.entry)?.length, 20);
  assert.equal(rt.modelId('ag-scout'), 'gemini-4-neon-high');
  await rt.stop('ag-scout');
  assert.equal(rt.running('ag-scout'), false);
});

test('start refuses a model agy does not offer, and leaves no child behind', async () => {
  const s = setup();
  const rt = s.runtime();
  s.entry.model = 'gemini-9-nope';
  await assert.rejects(start(s, rt), /agy startup failed: agy does not offer model `gemini-9-nope`/);
  assert.equal(rt.has('ag-scout'), false);
  await until(() => s.log().some((l) => l.ev === 'sigterm' || l.ev === 'stdin-end'));
  assert.equal(s.sent('session/prompt').length, 0);
});

test('start reports a missing login as such (ACP auth_required)', async () => {
  const s = setup();
  writeFileSync(join(s.agyHome, 'auth-required'), '');
  await assert.rejects(start(s, s.runtime()), /^Error: agy needs login: an operator must log agy in with HOME=/);
});

test('turns are serialized per hand: a second prompt waits for the first to end', async () => {
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  await Promise.all([rt.prompt(s.entry, 'first WAIT300'), rt.prompt(s.entry, 'second')]);
  const order = s.log().filter((l) => l.ev === 'prompt-start' || l.ev === 'prompt-end').map((l) => `${l.ev}:${l.text!.split(' ')[0]}`);
  assert.deepEqual(order, ['prompt-start:seed', 'prompt-end:seed', 'prompt-start:first', 'prompt-end:first', 'prompt-start:second', 'prompt-end:second']);
  await rt.stop('ag-scout');
});

test('mention wake: agy wake prompts through the runtime; codex and agy wakes ignore each other', async () => {
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const m = { id: 5, type: 'stream', stream_id: 7, subject: 'T', sender_id: 1, sender_full_name: 'Tester', content: 'please look', flags: ['mentioned'] } as ZulipMessage;
  assert.equal(addressed(s.entry, m, 'agy'), true);
  assert.equal(addressed(s.entry, m), false, 'the codex predicate keeps matching codex hands only');
  assert.equal(addressed(s.entry, { ...m, sender_id: 42 }, 'agy'), false);
  const codexQueued: string[] = [];
  const codexWake = new CodexWake(s.registry, s.notifier, async (_e, id) => ({ ...m, id }), async (_e, t) => { codexQueued.push(t); }, async () => {});
  const agyWake = new CodexWake(s.registry, s.notifier, async (_e, id) => ({ ...m, id }), (e, t) => rt.prompt(e, t), async () => {}, Date.now, 'agy', AGY_FAILURE);
  codexWake.onMessage(m);
  agyWake.onMessage(m);
  agyWake.onMessage({ ...m, id: 6, subject: 'elsewhere' });
  await Promise.all([codexWake.drain(), agyWake.drain()]);
  assert.deepEqual(codexQueued, []);
  const prompts = s.sent('session/prompt').map((p) => p.params.prompt[0].text);
  assert.deepEqual(prompts, ['seed hello', 'From Tester in #cc-hands > T:\nplease look']);
  assert.deepEqual(s.posts, []);
  await rt.stop('ag-scout');
});

test('wake failure posts the fixed agy notice (bounded like codex)', async () => {
  const s = setup();
  s.registry.update(s.entry, { sessionId: 'sess-x' });
  const rt = s.runtime(); // nothing started: prompt rejects
  const m = { id: 5, type: 'stream', stream_id: 7, subject: 't', sender_id: 1, sender_full_name: 'Tester', content: 'hi', flags: ['mentioned'] } as ZulipMessage;
  const wake = new CodexWake(s.registry, s.notifier, async () => m, (e, t) => rt.prompt(e, t), async () => {}, Date.now, 'agy', AGY_FAILURE);
  wake.onMessage(m);
  wake.onMessage({ ...m, id: 6 });
  await wake.drain();
  assert.deepEqual(s.posts, [AGY_FAILURE]);
});

test('permission requests are answered per policy (default allow) and logged', async () => {
  // The handler is the fallback: here agy is launched without the YOLO flag
  // (deny), or sends a request anyway (allow; see the inproc policy test).
  for (const [policy, option] of [['deny', 'opt-reject-once']] as const) {
    const s = setup(policy ? { agyPermission: policy } : {});
    const rt = s.runtime();
    await start(s, rt);
    await rt.prompt(s.entry, 'do it PERMISSION');
    const answer = s.log().find((l) => l.ev === 'permission-answer')!.answer;
    assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: option } });
    const text = rt.peek('ag-scout', 50)!.lines.join('\n');
    assert.match(text, new RegExp(`🔐 Run shell: ls → ${option} \\(policy ${policy ?? 'allow'}\\)`));
    assert.match(text, new RegExp(`permission: ${option}`));
    await rt.stop('ag-scout');
  }
});

test('stop sends session/cancel for the turn in flight, then terminates the child', async () => {
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  await rt.idle('ag-scout');
  const turn = rt.prompt(s.entry, 'long SLOW');
  await until(() => s.log().some((l) => l.ev === 'prompt-start' && l.text === 'long SLOW'));
  await rt.stop('ag-scout');
  await turn.catch(() => {});
  assert.deepEqual(s.sent('session/cancel').map((m) => m.params), [{ sessionId: 'sess-1' }]);
  const end = s.log().find((l) => l.ev === 'prompt-end' && l.text === 'long SLOW');
  assert.equal(end?.cancelled, true);
  assert.equal(rt.running('ag-scout'), false);
  assert.equal(rt.has('ag-scout'), false);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(s.sent('initialize').length, 1, 'a stopped hand is not revived');
});

test('child death: respawn + session/load {sessionId, cwd, mcpServers}; context persists', async () => {
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  await assert.rejects(rt.prompt(s.entry, 'please DIE'), /exited/);
  await rt.idle('ag-scout');
  assert.equal(rt.running('ag-scout'), true);
  const load = s.sent('session/load');
  assert.equal(load.length, 1);
  assert.deepEqual(load[0].params, { sessionId: 'sess-1', cwd: s.workDir, mcpServers: agyMcpServers(s.cfg, { ...s.entry, workDir: s.workDir }) });
  assert.equal(s.sent('session/new').length, 1, 'never a silent new session');
  await rt.prompt(s.entry, 'after');
  const text = rt.peek('ag-scout', 100)!.lines.join('\n');
  assert.match(text, /echo: after \(turn 3\)/, 'the restored session continues the same history');
  assert.doesNotMatch(text, /REPLAYED HISTORY/, 'load replay is not shown as new output');
  assert.match(text, /— session sess-1 restored \(session\/load\)/);
  assert.equal(s.entry.degraded, undefined);
  assert.deepEqual(s.posts, []);
  assert.equal(s.log().filter((l) => l.ev === 'version').length, 2, 'version logged at each (re)start');
  await rt.stop('ag-scout');
});

test('load failure after child death → degraded with a notice; no new session, later prompts refused', async () => {
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  writeFileSync(join(s.agyHome, 'fail-load'), '');
  await assert.rejects(rt.prompt(s.entry, 'DIE'));
  await rt.idle('ag-scout');
  assert.match(String(s.entry.degraded), /could not be restored \(session\/load failed \(-32002\): session sess-1 not found\)/);
  assert.equal(JSON.parse(readFileSync(join(s.dir, 'registry.json'), 'utf8'))[0].degraded, s.entry.degraded, 'persisted');
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0], /is degraded: .* No new session was started in its place, so mentions are not delivered\. `stop scout` then `spawn gemini-4-neon-high name=scout` retries the restore\./);
  assert.equal(s.sent('session/new').length, 1);
  await assert.rejects(rt.prompt(s.entry, 'hello?'), /degraded/);
  assert.equal(rt.running('ag-scout'), false);
  await rt.stop('ag-scout');
});

test('a child that keeps dying exhausts the restart budget and degrades', async () => {
  const s = setup();
  const rt = s.runtime({ restartBudget: { max: 1, windowMs: 60_000 } });
  await start(s, rt);
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  await assert.rejects(rt.prompt(s.entry, 'DIE'));
  await rt.idle('ag-scout');
  assert.equal(rt.running('ag-scout'), true);
  await assert.rejects(rt.prompt(s.entry, 'DIE again'));
  await rt.idle('ag-scout');
  assert.match(String(s.entry.degraded), /exited 2 times/);
  assert.equal(s.posts.length, 1);
});

test('spawner restart: a new runtime resumes the stored session with session/load', async () => {
  const s = setup();
  const first = s.runtime();
  await start(s, first);
  await first.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  await first.shutdown();
  const second = s.runtime();
  await second.resume(s.entry);
  assert.equal(second.running('ag-scout'), true);
  assert.equal(s.sent('session/load')[0].params.sessionId, 'sess-1');
  await second.prompt(s.entry, 'back');
  assert.match(second.peek('ag-scout', 20)!.lines.join('\n'), /echo: back \(turn 2\)/);
  await second.stop('ag-scout');
  // …and when the session is gone, the hand is degraded, not replaced.
  const third = s.runtime();
  writeFileSync(join(s.agyHome, 'fail-load'), '');
  await third.resume(s.entry);
  assert.match(String(s.entry.degraded), /the spawner restarted and its conversation could not be restored/);
  assert.equal(s.sent('session/new').length, 1);
  assert.equal(s.posts.length, 1);
});

test('reaper: agy hands are restored on reconcile, never marked died for lack of tmux; idle reap stops the child', async () => {
  const s = setup();
  const calls: string[] = [];
  const agy = { owns: (e: Pick<BotEntry, 'engine'>) => e.engine === 'agy', resume: async (e: BotEntry) => { calls.push(`resume:${e.tmuxSession}`); }, stop: async (k: string) => { calls.push(`stop:${k}`); } };
  const tmux = { hasSession: async () => false, listSessions: async () => [], killSession: async (k: string) => { calls.push(`kill:${k}`); } } as unknown as Tmux;
  const reaper = new Reaper(s.registry, tmux, s.notifier, { inactivityMs: 1000 }, async () => undefined, agy);
  await reaper.reconcile();
  assert.equal(s.entry.status, 'alive');
  assert.deepEqual(calls, ['resume:ag-scout']);
  s.registry.update(s.entry, { lastActivity: new Date(Date.now() - 60_000).toISOString(), firstPostAt: new Date().toISOString() });
  await reaper.sweep();
  assert.equal(s.entry.status, 'reaped');
  assert.equal(s.entry.endReason, 'reaped-idle');
  assert.deepEqual(calls, ['resume:ag-scout', 'stop:ag-scout']);
});

function actionsFixture(s: ReturnType<typeof setup>) {
  const registry = new Registry(join(s.dir, 'actions-registry.json'));
  const host = new LocalHost();
  const tmux = { otherPaneRoots: async () => [], hasSession: async () => false, listSessions: async () => [], killSession: async () => {} } as unknown as Tmux;
  const watcher = new TranscriptWatcher(registry, host, withHandPanes(tmux, registry), s.notifier, s.cfg, () => 'spawner');
  const provisioner = {
    ensure: async (_full: string, short: string) => ({ bot: { userId: 100, email: `${short}-bot@x`, apiKey: 'fake' }, created: true }),
    subscribe: async () => {}, rename: async () => {}, credsFor: () => ({ email: 'fake@x', key: 'fake', site: 'https://x' }),
  } as unknown as Provisioner;
  const ready: string[] = [];
  const runtime = new AgyRuntime({ cfg: s.cfg, registry, notifier: s.notifier, setupTimeoutMs: 10_000, stopTimeoutMs: 2000 });
  runtimes.push(runtime);
  const actions = new SpawnerActions({ config: s.cfg, registry, host, tmux, launcher: new ClaudeLauncher(s.cfg, tmux), notifier: s.notifier, watcher, provisioner,
    groupCheck: async () => false, realm: 'x', codexBoundary: async () => 99, agy: runtime, agyWake: { ready: (e) => { ready.push(e.status); } } });
  const run = async (body: string) => (await actions.run({ body, cmd: parseCommand(body), where: { kind: 'stream', streamName: 'cc-hands', streamId: 7, topic: 't' }, invoker: { userId: 1, name: 'Tester', kind: 'user' } })).content;
  return { registry, runtime, run, ready };
}

test('commands: spawn/peek/press/show/model/list/stop/revive an ag- hand end to end', async () => {
  const s = setup();
  const a = actionsFixture(s);
  const spawned = await a.run('spawn gemini-4-neon-high name=Scout');
  assert.match(spawned, /^Spawned @\*\*\[ag-neon-4\/h\] Scout\*\* \(gemini-4-neon, effort high; agy id `gemini-4-neon-high`\) in agy acp process `ag-scout`/);
  const e = a.registry.all()[0];
  assert.equal(e.engine, 'agy');
  assert.equal(e.harness, 'ag');
  assert.equal(e.tmuxSession, 'ag-scout');
  assert.equal(e.sessionId, 'sess-1');
  assert.equal(e.codexCatchupThrough, 99);
  assert.deepEqual(a.ready, ['alive']);
  await a.runtime.idle('ag-scout');
  assert.match(s.sent('session/prompt')[0].params.prompt[0].text, /Catch-up boundary: message id <= 99/);
  assert.equal(s.sent('session/new')[0].params.cwd, e.workDir);
  assert.match(await a.run('peek scout'), /agy acp `ag-scout` \(agy 9\.9\.9-fake\)[\s\S]*idle · up[\s\S]*echo: You're connected/);
  assert.match(await a.run('press scout enter'), /no terminal to send keys to/);
  assert.match(await a.run('show scout'), /agy hand: it has no terminal.*\(allow: launched with --dangerously-skip-permissions;/);
  assert.match(await a.run('model scout'), /runs `gemini-4-neon, effort high` \(agy id `gemini-4-neon-high`\)\. agy offers: `gemini-4-neon-low`, `gemini-4-neon-medium`/);
  assert.match(await a.run('model scout gemini-4-neon-high effort=low'), /already names effort `high`/);
  assert.match(await a.run('model scout gpt-5.5'), /Cannot change engine/);
  assert.match(await a.run('model scout gemini-4-neon-low'), /Changed .* to `gemini-4-neon, effort low` \(agy id `gemini-4-neon-low`\) without stopping/);
  assert.deepEqual(s.sent('session/set_model').at(-1)!.params, { sessionId: 'sess-1', modelId: 'gemini-4-neon-low' });
  assert.equal(e.model, 'gemini-4-neon');
  assert.equal(e.effort, 'low');
  assert.match(await a.run('list'), /\*\*scout\*\* \| gemini-4-neon, effort low/);
  assert.match(await a.run('stop scout'), /^Stopped/);
  assert.equal(a.runtime.running('ag-scout'), false);
  assert.equal(e.status, 'reaped');
  // Revive: same identity, session/load of the stored id — never session/new.
  const revived = await a.run('spawn neon-4 name=scout');
  assert.match(revived, /^Revived .* in agy acp process `ag-scout` — same identity \*\*and\*\* same conversation/);
  assert.equal(s.sent('session/new').length, 1);
  assert.equal(s.sent('session/load')[0].params.sessionId, 'sess-1');
  assert.match(await a.run('stop scout'), /^Stopped/);
  // A stored session that cannot be loaded fails the revival loudly.
  writeFileSync(join(s.agyHome, 'fail-load'), '');
  const failed = await a.run('spawn neon-4 name=scout');
  assert.match(failed, /^Spawn of .* failed: agy could not restore the previous conversation \(session\/load failed/);
  assert.match(failed, /no new session was started in its place/);
  assert.equal(s.sent('session/new').length, 1);
  assert.equal(a.runtime.has('ag-scout'), false);
  await a.runtime.shutdown();
});

test('commands: an agy spawn without agyHome fails clearly and cannot cross engines on revival', async () => {
  const s = setup({ agyHome: undefined });
  const a = actionsFixture(s);
  assert.match(await a.run('spawn gemini-4-neon-high name=solo'), /failed: agy is not configured: set agyHome/);
  assert.match(await a.run('spawn opus-5-5 name=solo'), /Cannot change engine: agy, Claude and Codex sessions are incompatible/);
});

// ── R1 hardening: in-process fake children (no subprocess), so each failure
// mode — bad stdout, a stalled/broken stdin, a child that ignores signals, a
// restore that hangs — can be staged exactly. ──

type FakeChild = EventEmitter & { stdin: Writable | null; stdout: PassThrough; pid?: number; kills: string[]; exitedFlag: boolean; ignoreKill: boolean; kill(sig?: string): boolean; send(o: object): void };

function fakeChild(stdin: Writable | null = new PassThrough()): FakeChild {
  const c = Object.assign(new EventEmitter(), {
    stdin, stdout: new PassThrough(), kills: [] as string[], exitedFlag: false, ignoreKill: false,
    kill(this: FakeChild, sig = 'SIGTERM') {
      this.kills.push(sig);
      if (!this.ignoreKill && !this.exitedFlag) queueMicrotask(() => this.exit(null, sig));
      return true;
    },
    exit(this: FakeChild, code: number | null, sig: string | null) { if (!this.exitedFlag) { this.exitedFlag = true; this.emit('exit', code, sig); } },
    send(this: FakeChild, o: object) { this.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n'); },
  }) as unknown as FakeChild & { exit(code: number | null, sig: string | null): void };
  return c;
}
const exitFake = (c: FakeChild, code = 0) => (c as unknown as { exit(code: number | null, sig: string | null): void }).exit(code, null);
const tick = () => new Promise((r) => setImmediate(r));
const sinkStdin = (sent: any[]) => new Writable({ write(b, _e, done) { sent.push(JSON.parse(String(b))); done(); } });

test('acp envelope: null/non-object lines are ignored, invalid replies reject their call, a null result is a legitimate empty one', async () => {
  const sent: any[] = [];
  const logs: string[] = [];
  const c = fakeChild(sinkStdin(sent));
  const conn = new AcpConnection(c, { onRequest: async () => ({}), onNotification: () => {}, onLog: (l) => logs.push(l) });
  // Valid JSON that is not an object must neither throw into the stream nor kill the connection.
  assert.doesNotThrow(() => c.stdout.write('null\n42\n[1,2]\n"str"\n'));
  await tick();
  assert.equal(conn.alive, true);
  assert.equal(logs.filter((l) => /non-object/.test(l)).length, 4);
  const wrongVersion = conn.request('session/load', {});
  const empty = conn.request('session/load', {});
  const both = conn.request('x', {});
  const badError = conn.request('y', {});
  const nullResult = conn.request('session/load', {});
  const realError = conn.request('z', {});
  c.stdout.write('{"jsonrpc":"1.0","id":1,"result":{}}\n{"jsonrpc":"2.0","id":2}\n{"jsonrpc":"2.0","id":3,"result":1,"error":{"code":1,"message":"m"}}\n');
  c.stdout.write('{"jsonrpc":"2.0","id":4,"error":"boom"}\n{"jsonrpc":"2.0","id":5,"result":null}\n{"jsonrpc":"2.0","id":6,"error":{"code":-32002,"message":"gone"}}\n');
  await assert.rejects(wrongVersion, (e) => e instanceof AcpProtocolError && /jsonrpc is not "2.0"/.test(e.message));
  await assert.rejects(empty, (e) => e instanceof AcpProtocolError && /neither result nor error/.test(e.message));
  await assert.rejects(both, (e) => e instanceof AcpProtocolError && /both result and error/.test(e.message));
  await assert.rejects(badError, (e) => e instanceof AcpProtocolError && /malformed error/.test(e.message));
  assert.equal(await nullResult, null);
  await assert.rejects(realError, (e) => e instanceof AcpError && e.code === -32002);
  // An invalid agent request gets -32600; a handler that throws synchronously
  // becomes an error reply instead of an exception in the stdout listener.
  c.stdout.write('{"jsonrpc":"1.0","id":"r1","method":"m"}\n');
  const sync = new AcpConnection(fakeChild(sinkStdin(sent)), { onRequest: ((m: string) => { throw methodNotFound(m); }) as never, onNotification: () => { throw new Error('bad'); } });
  assert.doesNotThrow(() => (sync.child as FakeChild).stdout.write('{"jsonrpc":"2.0","id":"r2","method":"odd"}\n{"jsonrpc":"2.0","method":"n"}\n'));
  await tick(); await tick();
  assert.deepEqual(sent.filter((m) => m.id === 'r1' || m.id === 'r2').map((m) => [m.id, m.error?.code]), [['r1', -32600], ['r2', -32601]]);
  assert.equal(conn.alive, true);
  assert.equal(sync.alive, true);
});

test('runtime: an invalid session/load reply is a failed restore, not an empty success', async () => {
  for (const reply of [{}, { result: 'garbage' }]) {
    const s = inproc({ loadReply: reply });
    await s.rt.resume(s.entry);
    assert.match(String(s.entry.degraded), /could not be restored \((session\/load: invalid reply|session\/load returned an invalid result)/);
    assert.equal(s.calls.filter((m) => m.method === 'session/prompt').length, 0);
    assert.equal(s.rt.running('ag-probe'), false);
  }
  const ok = inproc({ loadReply: { result: null }, currentModel: 'gemini-4-neon-high' });
  await ok.rt.resume(ok.entry);
  assert.equal(ok.rt.running('ag-probe'), true, 'a null load result is legitimate (model then confirmed by set_model)');
  assert.equal(ok.calls.filter((m) => m.method === 'session/set_model').length, 1);
  await ok.rt.stop('ag-probe');
});

test('acp I/O: a broken stdin fails pending requests at once and closes the connection', async () => {
  const c = fakeChild(new PassThrough());
  const conn = new AcpConnection(c, { onRequest: async () => ({}), onNotification: () => {} }, { killGraceMs: 50 });
  const prompt = conn.request('session/prompt', {}); // no timeout: only the I/O failure can end it
  c.stdin!.destroy(new Error('EPIPE'));
  await assert.rejects(prompt, (e) => e instanceof AcpClosedError && /stdin error: EPIPE/.test(e.message));
  assert.equal(conn.alive, false);
  assert.match(String(conn.closed), /EPIPE/);
  assert.deepEqual(c.kills, ['SIGTERM'], 'the child is terminated so its exit drives recovery');
  await assert.rejects(conn.request('again', {}), AcpClosedError);
  // An absent stdin is not a silent no-op either.
  const noStdin = new AcpConnection(fakeChild(null), { onRequest: async () => ({}), onNotification: () => {} });
  await assert.rejects(noStdin.request('initialize', {}), /stdin is not writable/);
});

test('acp I/O: outbound writes honor backpressure, in order, and are bounded', async () => {
  const chunks: string[] = [];
  let release: (() => void) | undefined;
  const stdin = new Writable({ highWaterMark: 16, write(b, _e, done) { chunks.push(String(b)); release = done; } });
  const c = fakeChild(stdin);
  const conn = new AcpConnection(c, { onRequest: async () => ({}), onNotification: () => {} }, { maxOutboundBytes: 4000 });
  for (let i = 0; i < 10; i++) conn.notify('n', { i });
  assert.ok(stdin.writableLength < 100, `stdin is not overfilled once it asks to wait (${stdin.writableLength})`);
  for (let i = 0; i < 20 && release; i++) { const r = release; release = undefined; r(); await tick(); }
  assert.deepEqual(chunks.map((ch) => JSON.parse(ch).params.i), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  // A child that stops reading: the queue hits the bound and the connection closes.
  const stalled = fakeChild(new Writable({ highWaterMark: 1, write() { /* never completes */ } }));
  const s = new AcpConnection(stalled, { onRequest: async () => ({}), onNotification: () => {} }, { maxOutboundBytes: 10_000, killGraceMs: 50 });
  const pending = s.request('session/prompt', {});
  for (let i = 0; i < 2000 && s.alive; i++) s.notify('x', { x: 'a'.repeat(100) });
  assert.equal(s.alive, false);
  assert.ok(stalled.stdin!.writableLength + 0 < 10_000);
  await assert.rejects(pending, /outbound buffer limit \(10000 bytes\) exceeded/);
  assert.deepEqual(stalled.kills, ['SIGTERM']);
});

test('acp I/O: an endless stdout line is cut off at the frame limit', async () => {
  const c = fakeChild(new PassThrough());
  const conn = new AcpConnection(c, { onRequest: async () => ({}), onNotification: () => {} }, { maxLineChars: 1000, killGraceMs: 50 });
  const failed = assert.rejects(conn.request('initialize', {}), /longer than 1000 characters/);
  c.stdout.write(`{"jsonrpc":"2.0","method":"n","params":"${'a'.repeat(500)}"}\n`); // under the limit: fine
  await tick();
  assert.equal(conn.alive, true);
  for (let i = 0; i < 5; i++) c.stdout.write('b'.repeat(300)); // no newline, ever
  await tick();
  assert.equal(conn.alive, false);
  await failed;
  assert.deepEqual(c.kills, ['SIGTERM']);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(c.exitedFlag, true);
});

/** AgyRuntime over in-process fake children, scripted per method. */
function inproc(o: { rejectSet?: boolean; hangLoad?: boolean; hangVersion?: boolean; ignoreKill?: boolean; loadReply?: object; models?: string[]; currentModel?: string; policy?: 'allow' | 'deny'; budget?: { max: number; windowMs: number } } = {}) {
  const calls: any[] = [];
  const acps: FakeChild[] = [];
  const versions: FakeChild[] = [];
  const notices: string[] = [];
  const low = 'gemini-4-neon-low', high = 'gemini-4-neon-high';
  let active = o.currentModel ?? low;
  const entry = { tmuxSession: 'ag-probe', model: high, sessionId: 'saved', status: 'alive', streamName: 'test', personaName: 'probe' } as BotEntry;
  const cfg = { agyHome: '/fake/agy', projectDir: '/fake/work', handsDir: '/fake/hands', agentsHome: '/fake/agents', agyPermission: o.policy } as SpawnerConfig;
  const rt = new AgyRuntime({
    cfg, registry: { update: Object.assign as never, commandTarget: () => 'probe' }, notifier: { postHome: async (_e, m) => { notices.push(m); return 1; } },
    setupTimeoutMs: 2000, stopTimeoutMs: 20, restartBudget: o.budget,
    spawn(_cmd, args) {
      if (args.at(-1) === '--version') {
        const v = fakeChild();
        versions.push(v);
        if (!o.hangVersion) queueMicrotask(() => exitFake(v));
        return v as never;
      }
      const c = fakeChild();
      c.ignoreKill = Boolean(o.ignoreKill);
      acps.push(c);
      c.stdin = new Writable({ write(buf, _e, done) {
        const m = JSON.parse(String(buf)); calls.push(m); done();
        if (m.method === undefined) return;
        queueMicrotask(() => {
          const reply = (result: unknown) => c.send({ id: m.id, result });
          const models = { currentModelId: active, availableModels: o.models ?? [low, high] };
          switch (m.method) {
            case 'initialize': return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
            case 'session/new': return reply({ sessionId: 'saved', models });
            case 'session/load':
              if (o.hangLoad) return;
              if (o.loadReply) return c.send({ id: m.id, ...o.loadReply });
              return reply({ models });
            case 'session/set_model':
              if (o.rejectSet) return c.send({ id: m.id, error: { code: -32601, message: 'unsupported' } });
              active = m.params.modelId; return reply({});
            case 'session/prompt':
              if (m.params.prompt[0].text === 'die') return exitFake(c, 3);
              // Some output, as any real turn has: a turn without any is reported.
              c.send({ method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok\n' } } } });
              return reply({ stopReason: active });
          }
        });
      } });
      return c as never;
    },
  });
  runtimes.push(rt);
  const begin = (resume = false) => rt.start(entry, { resume, model: high, seed: 'seed', sessionId: resume ? 'saved' : '', streamName: 'test' });
  return { rt, entry, calls, acps, versions, notices, begin, sent: (method: string) => calls.filter((m) => m.method === method) };
}

test('restore never runs a hand on an unconfirmed model: automatic recovery degrades (id kept), manual revival refuses before the seed', async () => {
  // set_model rejected after a successful session/load.
  const auto = inproc({ rejectSet: true });
  await auto.rt.resume(auto.entry);
  assert.equal(auto.rt.running('ag-probe'), false);
  assert.match(String(auto.entry.degraded), /the spawner restarted; its session was restored, but agy could not select model `gemini-4-neon-high`.*unsupported.*not prompted on a model nobody chose/);
  assert.equal(auto.entry.sessionId, 'saved', 'the id is kept for a retry');
  assert.equal(auto.notices.length, 1);
  await assert.rejects(auto.rt.prompt(auto.entry, 'hello'), /degraded/);
  assert.equal(auto.sent('session/prompt').length, 0);
  assert.equal(auto.sent('session/new').length, 0);
  // Requested model not offered by the restored session.
  const notOffered = inproc({ models: ['gemini-4-neon-low'] });
  await notOffered.rt.resume(notOffered.entry);
  assert.match(String(notOffered.entry.degraded), /agy does not offer model `gemini-4-neon-high`/);
  assert.equal(notOffered.sent('session/prompt').length, 0);
  // Manual revival: refused with an explicit message, no seed, nothing left managed.
  const manual = inproc({ rejectSet: true });
  await assert.rejects(manual.begin(true), /^Error: agy restored the previous conversation but could not confirm its model \(agy could not select model `gemini-4-neon-high`: .*unsupported\); nothing was sent to it and the session id is kept/);
  assert.equal(manual.sent('session/prompt').length, 0);
  assert.equal(manual.rt.has('ag-probe'), false);
  assert.ok(manual.acps.every((c) => c.exitedFlag));
  // Control: the session already on the requested model needs no set_model.
  const current = inproc({ rejectSet: true, currentModel: 'gemini-4-neon-high' });
  await current.begin(true);
  await current.rt.idle('ag-probe');
  assert.equal(current.sent('session/prompt').length, 1);
  await current.rt.stop('ag-probe');
});

test('stop during an in-progress restore cancels it: exit confirmed before stop resolves, nothing respawned, no notice', async () => {
  const s = inproc({ hangLoad: true });
  const resumed = s.rt.resume(s.entry);
  await until(() => s.sent('session/load').length === 1);
  await s.rt.stop('ag-probe');
  assert.equal(s.acps[0].exitedFlag, true, 'the setup child is owned and terminated');
  assert.equal(s.rt.has('ag-probe'), false);
  await resumed;
  await tick();
  assert.equal(s.entry.degraded, undefined, 'a retired entry is not degraded');
  assert.deepEqual(s.notices, []);
  assert.equal(s.acps.length, 1);
  // Same during the version probe: it is owned too, and no acp child follows.
  const v = inproc({ hangVersion: true });
  const r2 = v.rt.resume(v.entry);
  await until(() => v.versions.length === 1);
  await v.rt.stop('ag-probe');
  assert.equal(v.versions[0].exitedFlag, true);
  await r2;
  await tick();
  assert.equal(v.acps.length, 0, 'no agy acp spawned after stop');
  assert.deepEqual(v.notices, []);
});

test('stop and failed-start cleanup report success only on a confirmed exit, and stay retryable', async (t) => {
  // The runtime's kill-wait timers are unref'd (they never hold the daemon
  // open); with in-process children nothing else keeps this test's loop alive.
  const keepAlive = setInterval(() => {}, 100);
  t.after(() => clearInterval(keepAlive));
  const s = inproc({ ignoreKill: true });
  await s.begin();
  await s.rt.idle('ag-probe');
  await assert.rejects(s.rt.stop('ag-probe'), /agy acp process \? did not exit/);
  assert.equal(s.rt.has('ag-probe'), true, 'still managed');
  assert.equal(s.rt.running('ag-probe'), true, 'and honestly still running');
  await assert.rejects(s.rt.stop('ag-probe'), /did not exit/, 'a retry is not a false success');
  assert.ok(s.acps[0].kills.filter((k) => k === 'SIGKILL').length >= 2, 'the retry signals the same child again');
  s.acps[0].ignoreKill = false;
  await s.rt.stop('ag-probe');
  assert.equal(s.acps[0].exitedFlag, true);
  assert.equal(s.rt.has('ag-probe'), false);
  assert.deepEqual(s.notices, []);
  // A start that fails while its child ignores signals stays managed for `stop`.
  const f = inproc({ ignoreKill: true, rejectSet: true });
  await assert.rejects(f.begin(), /agy startup failed: agy could not select model/);
  assert.equal(f.rt.has('ag-probe'), true, 'unconfirmed cleanup keeps ownership');
  await assert.rejects(f.rt.stop('ag-probe'), /did not exit/);
  f.acps[0].ignoreKill = false;
  await f.rt.stop('ag-probe');
  assert.equal(f.rt.has('ag-probe'), false);
  assert.equal(f.sent('session/prompt').length, 0);
});

test('the restart budget refuses prompts already queued behind the exit that spent it', async () => {
  const s = inproc({ budget: { max: 1, windowMs: 60_000 } });
  await s.begin();
  await s.rt.idle('ag-probe');
  await assert.rejects(s.rt.prompt(s.entry, 'die'));
  await s.rt.idle('ag-probe');
  assert.equal(s.rt.running('ag-probe'), true, 'first exit is within budget');
  const results = await Promise.allSettled([s.rt.prompt(s.entry, 'die'), s.rt.prompt(s.entry, 'already queued')]);
  await s.rt.idle('ag-probe');
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
  assert.match(String((results[1] as PromiseRejectedResult).reason), /degraded: its agy process exited 2 times/);
  assert.equal(s.sent('session/load').length, 1, 'no restore after the budget is spent');
  assert.equal(s.sent('session/prompt').filter((m) => m.params.prompt[0].text === 'already queued').length, 0);
  assert.match(String(s.entry.degraded), /exited 2 times/);
  assert.equal(s.notices.length, 1);
});

test('permission policy selects only a valid matching *_once option, otherwise cancels', async () => {
  for (const policy of ['allow', 'deny'] as const) {
    const s = inproc({ policy });
    await s.rt.resume(s.entry);
    const once = policy === 'allow' ? 'allow_once' : 'reject_once';
    const always = policy === 'allow' ? 'allow_always' : 'reject_always';
    const other = policy === 'allow' ? 'reject_once' : 'allow_once';
    const cases: [string, unknown, object][] = [
      ['prefer-once', [{ kind: always, optionId: 'persist' }, { kind: once, optionId: 'one' }], { outcome: 'selected', optionId: 'one' }],
      ['always-only', [{ kind: always, optionId: 'persist' }], { outcome: 'cancelled' }],
      ['opposite', [{ kind: other, optionId: 'x' }], { outcome: 'cancelled' }],
      ['missing', undefined, { outcome: 'cancelled' }],
      ['no-id', [{ kind: once }], { outcome: 'cancelled' }],
      ['empty-id', [{ kind: once, optionId: '' }], { outcome: 'cancelled' }],
      ['junk', [null, 7, { kind: once, optionId: 'ok' }], { outcome: 'selected', optionId: 'ok' }],
    ];
    for (const [id, options, expected] of cases) {
      s.acps[0].send({ id, method: 'session/request_permission', params: { options, toolCall: { title: 't' } } });
      await until(() => s.calls.some((m) => m.id === id));
      assert.deepEqual(s.calls.find((m) => m.id === id).result, { outcome: expected }, `${policy}/${id}`);
    }
    await s.rt.stop('ag-probe');
  }
});

test('agyHome containment is component-wise on canonical paths: symlinks and ..-names into agentsHome are refused', () => {
  const dir = realpathSync(tmp('agy-home-'));
  const agentsHome = join(dir, 'hands');
  const inside = join(agentsHome, 'token-holder');
  mkdirSync(inside, { recursive: true });
  const alias = join(dir, 'alias');
  symlinkSync(inside, alias);
  assert.throws(() => validateAgyConfig({ agentsHome, agyHome: alias }), /outside agentsHome \(symlinks resolved\)/);
  assert.throws(() => validateAgyConfig({ agentsHome, agyHome: join(alias, 'not-yet', 'created') }), /outside agentsHome/, 'missing tail under a symlinked parent');
  assert.throws(() => validateAgyConfig({ agentsHome, agyHome: join(agentsHome, '..agy') }), /outside agentsHome/);
  assert.throws(() => validateAgyConfig({ agentsHome, agyHome: join(agentsHome, '..', 'hands', 'x') }), /outside agentsHome/);
  // agentsHome given through a symlink: the real directory is what counts.
  const homeLink = join(dir, 'home-link');
  symlinkSync(agentsHome, homeLink);
  assert.throws(() => validateAgyConfig({ agentsHome: homeLink, agyHome: inside }), /outside agentsHome/);
  // Outside, including a sibling sharing the name as a prefix.
  assert.doesNotThrow(() => validateAgyConfig({ agentsHome, agyHome: join(dir, 'hands-agy') }));
  assert.doesNotThrow(() => validateAgyConfig({ agentsHome, agyHome: join(dir, 'agy') }));
  // Re-checked at launch: a symlink swapped in after startup is caught.
  const late = join(dir, 'late');
  const cfg = { agentsHome, agyHome: late, projectDir: dir, handsDir: dir } as SpawnerConfig;
  assert.doesNotThrow(() => agyArgv(cfg, dir, ['acp']));
  symlinkSync(inside, late);
  assert.throws(() => agyArgv(cfg, dir, ['acp']), /outside agentsHome/);
});

test('commands: a revival whose model cannot be confirmed after session/load is refused — no seed, registry model and session id kept', async () => {
  const s = setup();
  const a = actionsFixture(s);
  assert.match(await a.run('spawn gemini-4-neon-high name=Scout'), /^Spawned/);
  await a.runtime.idle('ag-scout');
  assert.match(await a.run('stop scout'), /^Stopped/);
  const prompts = s.sent('session/prompt').length;
  writeFileSync(join(s.agyHome, 'fail-set-model'), '');
  // The session is on neon-high; asking for low needs a set_model, which fails.
  const refused = await a.run('spawn neon-4 effort=low name=scout');
  assert.match(refused, /^Spawn of .* failed: agy restored the previous conversation but could not confirm its model \(agy could not select model `gemini-4-neon-low`: session\/set_model failed \(-32601\)/);
  assert.match(refused, /nothing was sent to it and the session id is kept/);
  assert.equal(s.sent('session/load').length, 1);
  assert.equal(s.sent('session/prompt').length, prompts, 'no seed on an unconfirmed model');
  const e = a.registry.all()[0];
  assert.equal(e.sessionId, 'sess-1');
  assert.equal(e.model, 'gemini-4-neon');
  assert.equal(e.effort, 'high');
  assert.equal(a.runtime.has('ag-scout'), false);
  await a.runtime.shutdown();
});

// ── Round 2: effort parity, short names, YOLO launch, per-turn hang guard ──

const LIVE = [
  'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
  'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
  'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
  'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
];
const spawnCmd = (body: string) => parseCommand(body) as { kind: string; model?: string; effort?: string; engine?: string; error?: string };

test('effort: family + effort resolve to an exact id from availableModels; unknown efforts list the valid ones', () => {
  const def = 'gemini-4-neon-high';
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-neon', 'high'), 'gemini-4-neon-high');
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-hydrogen', 'xhigh'), 'gemini-4-hydrogen-xhigh');
  assert.throws(() => resolveAgyModel(LIVE, def, 'gemini-4-carbon', 'xhigh'),
    /agy does not offer model `gemini-4-carbon-xhigh` — `gemini-4-carbon` efforts: low, medium, high, default/);
  // default = agy's default for the family.
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-neon'), 'gemini-4-neon-high');
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-neon', 'default'), 'gemini-4-neon-high');
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-carbon', 'default'), 'gemini-4-carbon-high');
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-pro-orchestrator'), 'gemini-pro-orchestrator');
  assert.throws(() => resolveAgyModel(LIVE, def, 'gemini-pro-orchestrator', 'high'), /`gemini-pro-orchestrator` efforts: default/);
  // Exact ids (older registry entries) pass through; a conflicting effort does not.
  assert.equal(resolveAgyModel(LIVE, def, 'gemini-4-neon-low'), 'gemini-4-neon-low');
  assert.throws(() => resolveAgyModel(LIVE, def, 'gemini-4-neon-low', 'high'), /already names effort `low`/);
  assert.throws(() => resolveAgyModel(LIVE, def, 'gemini-9-nope', 'high'), /agy does not offer model `gemini-9-nope` \(available: /);
  // agy's own claude-* ids resolve the same way (reachable with engine=agy).
  assert.equal(resolveAgyModel(LIVE, def, 'claude-opus-5-5', 'medium'), 'claude-opus-5-5-medium');
  assert.throws(() => resolveAgyModel(LIVE, def, 'claude-opus-5-5', 'xhigh'), /`claude-opus-5-5` efforts: low, medium, high, default/);
});

test('effort: spawn/model parse accept agy efforts (incl. default) and keep the family; invalid efforts are refused', () => {
  assert.deepEqual(spawnCmd('spawn gemini-4-neon effort=high name=a'), { kind: 'spawn', model: 'gemini-4-neon', friendly: 'a', effort: 'high' });
  assert.equal(spawnCmd('spawn gemini-4-neon effort=default').effort, 'default');
  assert.equal(effortError('default', 'gemini-4-neon'), undefined);
  assert.equal(effortError('xhigh', 'gemini-4-neon'), undefined);
  for (const bad of ['max', 'ultra', 'ultracode', 'minimal']) {
    assert.match(String(spawnCmd(`spawn gemini-4-neon effort=${bad}`).error), /not an agy effort — agy efforts: low, medium, high, xhigh \(as offered per model\), or default/);
  }
  assert.match(String(spawnCmd('spawn gemini-4-neon-high effort=low').error), /already names effort `high`/);
  assert.match(String(spawnCmd('spawn other engine=agy effort=max').error), /not an agy effort/);
  assert.deepEqual(parseCommand('model scout effort=xhigh'), { kind: 'model', target: 'scout', model: undefined, effort: 'xhigh' });
  assert.deepEqual(parseCommand('model scout gemini-4-carbon-low'), { kind: 'model', target: 'scout', model: 'gemini-4-carbon', effort: 'low' });
  assert.match(modelsListing(), /neon-4[^\n]*— agy: low, medium, high, xhigh, default/);
  assert.match(enginesHelp(), /Effort: low, medium, high, xhigh, default — each model offers some/);
  assert.match(enginesHelp(), /`neon-4 effort=high` runs `gemini-4-neon-high`/);
});

test('short names: neon-4/carbon-4/hydrogen-4 select agy; gpt-* and claude names keep their engines', () => {
  assert.equal(resolveModel('neon-4'), 'gemini-4-neon');
  assert.equal(resolveModel('carbon-4'), 'gemini-4-carbon');
  assert.equal(resolveModel('Hydrogen-4-xhigh'), 'gemini-4-hydrogen-xhigh');
  assert.deepEqual(spawnCmd('spawn neon-4 effort=high name=n'), { kind: 'spawn', model: 'gemini-4-neon', friendly: 'n', effort: 'high' });
  assert.deepEqual(spawnCmd('spawn hydrogen-4-low'), { kind: 'spawn', model: 'gemini-4-hydrogen', friendly: undefined, effort: 'low' });
  assert.equal(inferEngine(spawnCmd('spawn carbon-4').model!), 'agy');
  assert.equal(handName('gemini-4-carbon', 'c', 'ag', 'medium').personaName, '[ag-carbon-4/med] c');
  // Not swallowed: other engines' names.
  assert.equal(inferEngine(spawnCmd('spawn gpt-5.5').model!), 'codex');
  assert.equal(spawnCmd('spawn gpt-6-astra effort=ultra').effort, 'ultra');
  for (const [name, id] of [['opus-5-5', 'claude-opus-5-5'], ['sonnet-5', 'claude-sonnet-5'], ['haiku-4-5', 'claude-haiku-4-5'], ['opus6', 'claude-opus-6']]) {
    assert.equal(spawnCmd(`spawn ${name}`).model, id);
    assert.equal(inferEngine(id), 'claude');
  }
  assert.equal(spawnCmd('spawn opus-5-5 effort=max').effort, 'max', 'Claude efforts unchanged');
  // agy's claude-* ids: only with engine=agy, then split into family + effort.
  assert.deepEqual(spawnCmd('spawn claude-opus-5-5-high engine=agy'), { kind: 'spawn', model: 'claude-opus-5-5', friendly: undefined, effort: 'high', engine: 'agy' });
  assert.deepEqual(spawnCmd('spawn opus-5-5 engine=agy effort=low'), { kind: 'spawn', model: 'claude-opus-5-5', friendly: undefined, effort: 'low', engine: 'agy' });
  assert.equal(modelCapability('claude-opus-5-5-high').engine, 'claude');
  // Families are learned from a live session's list; Claude/gpt names never are.
  assert.equal(resolveModel('argon-5'), 'argon-5');
  learnAgyModels(['gemini-5-argon-high', 'gemini-5-opus-high', 'gemini-5-gpt-low']);
  assert.equal(resolveModel('argon-5'), 'gemini-5-argon');
  assert.equal(resolveModel('opus-5'), 'claude-opus-5');
  assert.equal(resolveModel('gpt-5'), 'gpt-5');
});

test('effort end to end: spawn neon-4 effort=low, effort-only and family switches over set_model, display shows model and effort', async () => {
  const s = setup();
  const a = actionsFixture(s);
  assert.match(await a.run('spawn neon-4 effort=low name=Scout'), /^Spawned @\*\*\[ag-neon-4\/low\] Scout\*\* \(gemini-4-neon, effort low; agy id `gemini-4-neon-low`\)/);
  assert.deepEqual(s.sent('session/set_model').map((m) => m.params.modelId), ['gemini-4-neon-low']);
  const e = a.registry.all()[0];
  assert.deepEqual([e.model, e.effort], ['gemini-4-neon', 'low']);
  await a.runtime.idle('ag-scout');
  // Effort-only: same family.
  assert.match(await a.run('model scout effort=xhigh'), /Changed .* to `gemini-4-neon, effort xhigh` \(agy id `gemini-4-neon-xhigh`\)/);
  assert.equal(e.personaName, '[ag-neon-4/xh] Scout');
  // Family switch keeps the stored effort; carbon has no xhigh → explicit error, nothing changed.
  assert.match(await a.run('model scout carbon-4'), /Could not change .*agy does not offer model `gemini-4-carbon-xhigh` — `gemini-4-carbon` efforts: low, medium, high, default/);
  assert.match(await a.run('model scout carbon-4 effort=xhigh'), /`gemini-4-carbon` efforts: low, medium, high, default/);
  assert.deepEqual([e.model, e.effort], ['gemini-4-neon', 'xhigh']);
  // default = agy's default for the family (agy's default model is neon-high → carbon-high).
  assert.match(await a.run('model scout carbon-4 effort=default'), /to `gemini-4-carbon` \(agy id `gemini-4-carbon-high`\)/);
  assert.deepEqual([e.model, e.effort], ['gemini-4-carbon', undefined]);
  assert.equal(e.personaName, '[ag-carbon-4/h] Scout', 'the name shows the effort agy resolved, not `d`');
  assert.match(await a.run('model scout effort=medium'), /to `gemini-4-carbon, effort medium` \(agy id `gemini-4-carbon-medium`\)/);
  // agy's claude ids are reachable on an agy hand (agy lists them); gpt is another engine.
  assert.match(await a.run('model scout opus-5-5 effort=high'), /to `claude-opus-5-5, effort high` \(agy id `claude-opus-5-5-high`\)/);
  assert.match(await a.run('model scout gpt-5.5'), /Cannot change engine/);
  assert.deepEqual(s.sent('session/set_model').map((m) => m.params.modelId),
    ['gemini-4-neon-low', 'gemini-4-neon-xhigh', 'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'claude-opus-5-5-high']);
  // Revival inherits the stored family + effort and re-resolves it.
  assert.match(await a.run('stop scout'), /^Stopped/);
  assert.match(await a.run('spawn opus-5-5 engine=agy name=scout'), /^Revived .*\(claude-opus-5-5, effort high; agy id `claude-opus-5-5-high`\)/);
  await a.runtime.shutdown();
});

test('effort at spawn: an effort the family does not offer fails the spawn with the valid list', async () => {
  const s = setup();
  const a = actionsFixture(s);
  const out = await a.run('spawn carbon-4 effort=xhigh name=c');
  assert.match(out, /^Spawn of .* failed: agy startup failed: agy does not offer model `gemini-4-carbon-xhigh` — `gemini-4-carbon` efforts: low, medium, high, default/);
  assert.equal(s.sent('session/prompt').length, 0);
  await a.runtime.shutdown();
});

test('YOLO parity: allow (default) launches agy acp --dangerously-skip-permissions --disable-telemetry; deny drops the flag', async () => {
  assert.deepEqual(agyAcpArgs({}), ['acp', '--disable-telemetry', '--dangerously-skip-permissions']);
  assert.deepEqual(agyAcpArgs({ agyPermission: 'allow' }), ['acp', '--disable-telemetry', '--dangerously-skip-permissions']);
  assert.deepEqual(agyAcpArgs({ agyPermission: 'deny' }), ['acp', '--disable-telemetry']);
  for (const policy of [undefined, 'allow', 'deny'] as const) {
    const s = setup(policy ? { agyPermission: policy } : {});
    const rt = s.runtime();
    await start(s, rt);
    await rt.prompt(s.entry, 'do it PERMISSION');
    const argv = s.log().find((l) => l.ev === 'spawn')!.argv!;
    assert.ok(argv.includes('--disable-telemetry'));
    if (policy === 'deny') {
      assert.ok(!argv.includes('--dangerously-skip-permissions'));
      assert.deepEqual(s.log().find((l) => l.ev === 'permission-answer')!.answer, { outcome: { outcome: 'selected', optionId: 'opt-reject-once' } });
    } else {
      assert.ok(argv.includes('--dangerously-skip-permissions'));
      assert.ok(s.log().some((l) => l.ev === 'permission-skipped'), 'agy auto-approves: no request reaches the handler');
      assert.ok(!s.log().some((l) => l.ev === 'permission-answer'));
    }
    await rt.stop('ag-scout');
  }
  // The flag rides on the long-lived child only; the version probe is unchanged.
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  assert.equal(s.log().filter((l) => l.ev === 'version').length, 1);
  await rt.stop('ag-scout');
});

test('hang guard: no ACP event for agyTurnIdleMs → session/cancel + notice; hand and session stay; next mention proceeds', async () => {
  const s = setup({ agyTurnIdleMs: 300 });
  const rt = s.runtime({ cancelGraceMs: 3000 });
  await start(s, rt);
  await rt.idle('ag-scout');
  const t0 = Date.now();
  await rt.prompt(s.entry, 'quiet STALL5000');
  assert.ok(Date.now() - t0 < 3000, 'cancelled well before the stall ends');
  assert.deepEqual(s.sent('session/cancel').map((m) => m.params), [{ sessionId: 'sess-1' }]);
  assert.equal(s.log().find((l) => l.ev === 'prompt-end' && l.text === 'quiet STALL5000')?.cancelled, true);
  assert.equal(s.posts.length, 1);
  assert.equal(s.posts[0], '⏱️ **[ag-gemini-4-neo/d] scout** (agy) made no progress for 0.3s, so the spawner asked agy to cancel the turn. Once it has ended, mention it again to continue. '
    + 'If agy does not end the turn within 3s, the spawner will try to stop its process and degrade the hand instead (a second notice says whether that worked).');
  assert.equal(rt.running('ag-scout'), true);
  assert.match(rt.peek('ag-scout', 50)!.lines.join('\n'), /— made no progress for 0\.3s: session\/cancel sent[\s\S]*— turn ended \(cancelled\)/);
  await rt.prompt(s.entry, 'next one');
  assert.equal(s.log().find((l) => l.ev === 'prompt-end' && l.text === 'next one')?.cancelled, false);
  assert.equal(s.sent('initialize').length, 1, 'same child, same session');
  assert.equal(s.sent('session/load').length, 0);
  assert.equal(s.posts.length, 1);
  await rt.stop('ag-scout');
});

test('hang guard: progress events keep a long turn alive; agyTurnMaxMs caps it; a turn that ignores cancel is abandoned', async () => {
  // Events every 100ms for ~800ms: never idle for 300ms, no cancel.
  const busy = setup({ agyTurnIdleMs: 300 });
  const rt1 = busy.runtime();
  await start(busy, rt1);
  await rt1.prompt(busy.entry, 'work TRICKLE8x100');
  assert.equal(busy.sent('session/cancel').length, 0);
  assert.deepEqual(busy.posts, []);
  await rt1.stop('ag-scout');
  // Same turn under a 400ms hard cap: cancelled despite the progress.
  const capped = setup({ agyTurnIdleMs: 300, agyTurnMaxMs: 400 });
  const rt2 = capped.runtime();
  await start(capped, rt2);
  await rt2.idle('ag-scout');
  await rt2.prompt(capped.entry, 'work TRICKLE20x100');
  assert.equal(capped.sent('session/cancel').length, 1);
  assert.match(capped.posts[0], /reached the 0\.4s turn limit, so the spawner asked agy to cancel the turn/);
  assert.equal(rt2.running('ag-scout'), true);
  await rt2.stop('ag-scout');
  // agy ignores session/cancel and never answers: after the grace its
  // process is stopped and the hand degraded; the next mention is refused.
  const hung = setup({ agyTurnIdleMs: 200 });
  const rt3 = hung.runtime({ cancelGraceMs: 200 });
  await start(hung, rt3);
  await rt3.idle('ag-scout');
  hung.registry.update(hung.entry, { sessionId: 'sess-1' });
  await rt3.prompt(hung.entry, 'stuck HANG');
  assert.equal(hung.sent('session/cancel').length, 1);
  assert.equal(hung.posts.length, 2, 'the watchdog notice, then the degraded one');
  assert.equal(hung.posts[1], '⚠️ **[ag-gemini-4-neo/d] scout** (agy) is degraded: its turn made no progress for 0.2s and agy did not end it within 0.2s of session/cancel. '
    + 'No new session was started in its place, so mentions are not delivered. `stop scout` then `spawn gemini-4-neon-high name=scout` retries the restore.');
  assert.match(rt3.peek('ag-scout', 50)!.lines.join('\n'), /— turn abandoned \(no answer to session\/cancel\): stopping agy, degrading the hand/);
  assert.equal(rt3.running('ag-scout'), false);
  assert.match(String(hung.entry.degraded), /did not end it within 0\.2s of session\/cancel/);
  await assert.rejects(rt3.prompt(hung.entry, 'after the hang'), /hand is degraded/);
  assert.ok(!hung.log().some((l) => l.ev === 'prompt-start' && l.text === 'after the hang'));
  assert.equal(hung.sent('session/load').length, 0, 'nothing is restored on its own');
  await rt3.stop('ag-scout');
});

test('hang guard config: 10 min idle default, cap off by default, whole non-negative ms only', () => {
  assert.equal(AGY_TURN_IDLE_DEFAULT_MS, 600_000);
  assert.doesNotThrow(() => validateAgyConfig({ agentsHome: '/h', agyTurnIdleMs: 0, agyTurnMaxMs: 3_600_000 }));
  assert.throws(() => validateAgyConfig({ agentsHome: '/h', agyTurnIdleMs: -1 }), /agyTurnIdleMs must be a whole number/);
  assert.throws(() => validateAgyConfig({ agentsHome: '/h', agyTurnMaxMs: 1.5 }), /agyTurnMaxMs must be a whole number/);
  assert.throws(() => validateAgyConfig({ agentsHome: '/h', agyTurnIdleMs: '600000' as never }), /agyTurnIdleMs/);
});

// `help spawn` starts atlas on agy; each `help model` example for atlas then
// switches it live (the Claude and Codex ones run in rehome-model.test.ts).
test('`help spawn`/`help model` agy examples work on an agy hand', async () => {
  const s = setup();
  const a = actionsFixture(s);
  const spawn = commandHelp('spawn')!.examples.find((x) => x.includes('name=atlas'))!;
  assert.match(await a.run(spawn), /^Spawned @\*\*\[ag-neon-4\/low\] atlas\*\*/);
  await a.runtime.idle('ag-atlas');
  const examples = commandHelp('model')!.examples.filter((x) => x.startsWith('model atlas '));
  assert.ok(examples.length > 0);
  for (const example of examples) {
    assert.match(await a.run(example), /without stopping/, example);
  }
  const e = a.registry.findAlive('atlas')!;
  assert.deepEqual([e.model, e.effort], ['gemini-4-neon', 'high']);
});

test('default effort: the name shows the effort agy resolved after spawn, model and revival; "default" stays stored', async () => {
  const s = setup();
  const a = actionsFixture(s);
  // agy's default is gemini-4-neon-high, so hydrogen's default resolves to its `high` variant.
  const spawned = await a.run('spawn hydrogen-4 name=H');
  assert.match(spawned, /^Spawned @\*\*\[ag-hydrogen-4\/h\] H\*\* \(gemini-4-hydrogen; agy id `gemini-4-hydrogen-high`\)/);
  const e = a.registry.all()[0];
  assert.deepEqual([e.model, e.effort, e.personaName], ['gemini-4-hydrogen', undefined, '[ag-hydrogen-4/h] H']);
  assert.ok(e.nameAliases?.includes('[ag-hydrogen-4/d] H'), 'the provisional name stays an alias');
  await a.runtime.idle('ag-h');
  assert.match(await a.run('model h effort=low'), /to `gemini-4-hydrogen, effort low` \(agy id `gemini-4-hydrogen-low`\)/);
  assert.equal(e.personaName, '[ag-hydrogen-4/low] H');
  assert.match(await a.run('model h effort=default'), /to `gemini-4-hydrogen` \(agy id `gemini-4-hydrogen-high`\)/);
  assert.deepEqual([e.effort, e.personaName], [undefined, '[ag-hydrogen-4/h] H']);
  // A revival re-resolves agy's default; a name that still says `d` is corrected.
  assert.match(await a.run('stop h'), /^Stopped/);
  a.registry.update(a.registry.all().at(-1)!, { personaName: '[ag-hydrogen-4/d] H' });
  const revived = await a.run('spawn hydrogen-4 name=h');
  assert.match(revived, /^Revived \*\*\[ag-hydrogen-4\/h\] H\*\* \(gemini-4-hydrogen; agy id `gemini-4-hydrogen-high`\)/);
  assert.equal(a.registry.findAlive('h')!.effort, undefined);
  await a.runtime.shutdown();
});

test('default effort: agy listing no models sends the id as asked and says so; no family default is refused clearly', async () => {
  const s = setup();
  writeFileSync(join(s.agyHome, 'models.json'), '[]');
  writeFileSync(join(s.agyHome, 'accept-any-model'), '');
  const a = actionsFixture(s);
  const out = await a.run('spawn hydrogen-4 name=H');
  assert.match(out, /^Spawned @\*\*\[ag-hydrogen-4\/d\] H\*\* \(gemini-4-hydrogen; agy id `gemini-4-hydrogen` — agy listed no models, so this id was sent as asked and agy picks its effort\)/);
  assert.deepEqual(s.sent('session/set_model').map((m) => m.params.modelId), ['gemini-4-hydrogen']);
  await a.runtime.shutdown();
  // agy's default is of another family and has no effort that family offers.
  assert.throws(() => resolveAgyModel(['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-neon-xhigh'], 'gemini-4-neon-xhigh', 'gemini-4-carbon'),
    /^Error: agy reports no default effort for `gemini-4-carbon` \(its default model is `gemini-4-neon-xhigh`\), so no model was selected — pick one with effort=: low, medium$/);
});

test('effort-only model on an agy hand checks the effort against agy before set_model, with or without a model list', async () => {
  for (const listed of [false, true]) {
    const s = setup();
    if (!listed) {
      writeFileSync(join(s.agyHome, 'models.json'), '[]');
      writeFileSync(join(s.agyHome, 'accept-any-model'), '');
    }
    const a = actionsFixture(s);
    assert.match(await a.run('spawn hydrogen-4 name=H'), /^Spawned /);
    await a.runtime.idle('ag-h');
    const e = a.registry.findAlive('h')!;
    const before = [e.model, e.effort, e.personaName];
    const sent = s.sent('session/set_model').length;
    for (const bad of ['persistent', 'ultra', 'max', 'minimal', 'ultracode']) {
      assert.match(await a.run(`model h effort=${bad}`), new RegExp(`effort \`${bad}\` is not an agy effort`), `listed=${listed} ${bad}`);
    }
    assert.equal(s.sent('session/set_model').length, sent, 'nothing forwarded over ACP');
    assert.deepEqual([e.model, e.effort, e.personaName], before);
    await a.runtime.shutdown();
  }
});

test('peek: usage lines are whole key/value pairs, cut only between pairs, never mid-JSON', async () => {
  assert.equal(usageSummary({ inputTokens: 1, outputTokens: 2 }), 'inputTokens 1, outputTokens 2');
  assert.equal(usageSummary({ a: { b: 1, c: [2, 3] }, d: 'x`y\nz' }), 'a.b 1, a.c.0 2, a.c.1 3, d x y z');
  assert.equal(usageSummary({ a: 'x'.repeat(50), b: 1, c: 2 }, 20), '+3 more');
  assert.equal(usageSummary({ a: 1, b: 'x'.repeat(50), c: 2 }, 20), 'a 1, +2 more');
  assert.equal(usageSummary({}), '(none)');
  const s = setup();
  const a = actionsFixture(s);
  await a.run('spawn neon-4 name=scout');
  await a.runtime.idle('ag-scout');
  await a.runtime.prompt(a.registry.findAlive('scout')!, 'count BIGUSAGE');
  const header = (await a.run('peek scout')).split('\n')[1];
  const last = header.split(' · last turn ')[1];
  assert.ok(last, header);
  assert.match(last, /^inputTokens 123456, outputTokens 7890, totalTokens 131346, cachedReadTokens 100000, thoughtTokens 4321, (perModel\.[^,]+ \d+, )*\+\d+ more$/);
  assert.ok(last.length <= 120 + ', +9 more'.length, last);
  assert.doesNotMatch(header, /[{}"]|xxxx/);
  assert.match(header, / · context used \d+, size 1000 · /);
  await a.runtime.shutdown();
});

test('silent turn: a refused permission or failed tool with no post ends in one line in the home topic', async () => {
  // deny: the permission is refused and the hand posts nothing.
  const denied = setup({ agyPermission: 'deny' });
  const rt1 = denied.runtime({ postGraceMs: 50 });
  await start(denied, rt1);
  await rt1.idle('ag-scout');
  await rt1.prompt(denied.entry, 'do it PERMISSION');
  await until(() => denied.posts.length > 0);
  assert.deepEqual(denied.posts, ['⚠️ **[ag-gemini-4-neo/d] scout** (agy) turn ended: `Run shell: ls` refused by policy. It posted nothing this turn — mention it to continue.']);
  assert.equal(denied.posts[0], silentTurnNotice('[ag-gemini-4-neo/d] scout', '`Run shell: ls` refused by policy'));
  // The same, but the hand's own post arrives (even just after the turn ended): no notice.
  const again = rt1.prompt(denied.entry, 'again PERMISSION');
  await until(() => /turn ended[^\n]*$/.test(rt1.peek('ag-scout', 1)!.lines.join('')));
  rt1.onMessage({ sender_id: 999 });
  rt1.onMessage({ sender_id: denied.entry.botUserId });
  await again;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(denied.posts.length, 1);
  // A turn without setbacks never posts.
  await rt1.prompt(denied.entry, 'plain');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(denied.posts.length, 1);
  await rt1.stop('ag-scout');
  // allow: a failed tool call, then a refused one: the last is named, the rest counted.
  const failed = setup();
  const rt2 = failed.runtime({ postGraceMs: 50 });
  await start(failed, rt2);
  await rt2.idle('ag-scout');
  await rt2.prompt(failed.entry, 'make FAILTOOL');
  await until(() => failed.posts.length > 0);
  assert.deepEqual(failed.posts, ["⚠️ **[ag-gemini-4-neo/d] scout** (agy) turn ended: `Run shell: make 'all'` failed. It posted nothing this turn — mention it to continue."]);
  await rt2.stop('ag-scout');
  const both = setup({ agyPermission: 'deny' });
  const rt3 = both.runtime({ postGraceMs: 50 });
  await start(both, rt3);
  await rt3.idle('ag-scout');
  // (the fake asks for the permission first, then runs the failing tool)
  await rt3.prompt(both.entry, 'PERMISSION then FAILTOOL');
  await until(() => both.posts.length > 0);
  assert.equal(both.posts[0], "⚠️ **[ag-gemini-4-neo/d] scout** (agy) turn ended: `Run shell: make 'all'` failed (+1 more — see `peek`). It posted nothing this turn — mention it to continue.");
  assert.match(rt3.peek('ag-scout', 50)!.lines.join('\n'), /— no post this turn; notice sent: `Run shell: make 'all'` failed/);
  // A stopped hand gets no late notice.
  const last = rt3.prompt(both.entry, 'last PERMISSION');
  await until(() => /turn ended[^\n]*$/.test(rt3.peek('ag-scout', 1)!.lines.join('')));
  await rt3.stop('ag-scout');
  await last;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(both.posts.length, 1);
});

// ── A turn that ends on an error agy reports (quota/429, transport, …) ──
// How agy reports a failed model call over ACP could not be probed without
// spending quota, so every error the spawner can see is reported the same
// way: a JSON-RPC error on session/prompt, an error in the result or as its
// stopReason, an "error" session/update. The notice leads with that error's
// code and message as one line; "quota" only from a structured 429 /
// RESOURCE_EXHAUSTED, never from text.
const AGY_429 = 'agent executor error: transport error (ResourceExhausted, HTTP 429): RESOURCE_EXHAUSTED: Individual quota reached for user someone@example.com on model gemini-4-neon-high. Resets in 4h27m21s.';
const HAND = '⚠️ **[ag-gemini-4-neo/d] scout** (agy)';
const ERR = (line: string) => `${HAND} turn ended on an error: \`${line}\`.`;
const NOTHING = ' It posted nothing this turn — mention it to continue.';
const NOTHING_QUOTA = ' It posted nothing this turn — mention it to continue once the quota has reset.';
const EARLIER = ' Earlier in the turn: `File repos/app/test/held-turn.test.ts` failed (+1 more — see `peek`).';
/** Each shape's error line (agy's text, as given: none of it is a structured status). */
const SHAPES: Record<string, string> = { stop: AGY_429, stopraw: `stopReason ${AGY_429}`, update: AGY_429, rpc: '-32603: agent executor error' };
const isAnnounced = (code: number) => (err: Error) => err instanceof AcpError && err.code === code && announced(err);

test('turn error: two recovered tool failures, then an error ⇒ one notice leading with the error, setbacks second (every shape)', async () => {
  for (const [shape, line] of Object.entries(SHAPES)) {
    const s = setup();
    const rt = s.runtime({ postGraceMs: 50 });
    await start(s, rt);
    await rt.idle('ag-scout');
    const p = rt.prompt(s.entry, `fix it FAILFILES PROVERR=${shape}`);
    // An RPC error without a structured status rejects as before — announced, so no second notice.
    if (shape === 'rpc') await assert.rejects(p, isAnnounced(-32603));
    else await p;
    await until(() => s.posts.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    // agy's text says 429 and RESOURCE_EXHAUSTED: still no quota wording.
    assert.deepEqual(s.posts, [`${ERR(line)}${EARLIER}${NOTHING}`], shape);
    assert.ok(rt.peek('ag-scout', 50)!.lines.join('\n').includes(`— turn ended on an error: ${line}; notice sent`), shape);
    // The hand keeps working: the next mention is an ordinary turn.
    await rt.prompt(s.entry, 'plain');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s.posts.length, 1, shape);
    await rt.stop('ag-scout');
  }
});

test('turn error: a lone error (no setbacks) yields a notice; no output at all yields the unchanged hint', async () => {
  for (const [shape, line] of Object.entries(SHAPES)) {
    const s = setup();
    const rt = s.runtime({ postGraceMs: 50 });
    await start(s, rt);
    await rt.idle('ag-scout');
    await rt.prompt(s.entry, `again PROVERR=${shape}`).catch(() => {});
    await until(() => s.posts.length > 0);
    assert.deepEqual(s.posts, [`${ERR(line)}${NOTHING}`], shape);
    await rt.stop('ag-scout');
  }
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  await rt.prompt(s.entry, 'QUIET PROVERR=none');
  await until(() => s.posts.length > 0);
  assert.deepEqual(s.posts, [`${HAND} turn ended: agy reported no output from the model (possibly a provider error such as a used-up quota — see \`peek\`).${NOTHING}`]);
  await rt.stop('ag-scout');
});

test('turn error: quota only from a structured 429 / RESOURCE_EXHAUSTED, reset only from a structured field', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  // A Google API error object in data.error with RetryInfo: resolves, quota, reset.
  await rt.prompt(s.entry, 'x PROVERR=rpc:google');
  await until(() => s.posts.length === 1);
  const google = '429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric requests. Resets in 2h5m. (-32603: model call failed)';
  assert.equal(s.posts[0], `${ERR(google)} Quota or rate limit reached, resets in ~2h5m.${NOTHING_QUOTA}`);
  // The same without RetryInfo: the reset in its text is not read.
  await rt.prompt(s.entry, 'x PROVERR=rpc:googletext');
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${ERR(google)} Quota or rate limit reached.${NOTHING_QUOTA}`);
  // "429 Too Many Requests" only in the message text: the error, not quota (and it rejects).
  await assert.rejects(rt.prompt(s.entry, 'x PROVERR=rpc:tmr'), isAnnounced(-32603));
  await until(() => s.posts.length === 3);
  assert.equal(s.posts[2], `${ERR('-32603: 429 Too Many Requests for account private@example.test')}${NOTHING}`);
  // The hand posted before the error: the turn was still cut short.
  const p = rt.prompt(s.entry, 'x PAUSE300 PROVERR=stop');
  await until(() => s.log().some((l) => l.ev === 'pause'));
  rt.onMessage({ sender_id: s.entry.botUserId });
  await p;
  await until(() => s.posts.length === 4);
  assert.equal(s.posts[3], `${ERR(AGY_429)} Its last post may be unfinished — mention it to continue.`);
  await rt.stop('ag-scout');
});

test('turn error (R3 witnesses): echoed "HTTP 429" over a data.error 503 is that 503; -32603 ENOENT is the error, no provider wording; RPC code 429 is quota', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  // RPC 429 on the first prompt: one quota notice, not "did not finish its first turn".
  await start(s, rt, 'seed RPC429');
  await until(() => s.posts.length > 0);
  await rt.idle('ag-scout');
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(s.posts, [`${ERR('429: Too Many Requests')} Quota or rate limit reached.${NOTHING_QUOTA}`]);
  // Input echoed in the error says HTTP 429; the structured status is 503.
  await rt.prompt(s.entry, 'please document HTTP 429 handling ECHO429');
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${ERR('503 UNAVAILABLE: upstream unavailable (-32603: Request for "please document HTTP 429 handling ECHO429" failed)')}${NOTHING}`);
  assert.doesNotMatch(s.posts[1], /quota/i);
  // agy's own filesystem failure: rejects as before, shown once, no provider/quota wording.
  await assert.rejects(rt.prompt(s.entry, 'x LOCALFILE'), isAnnounced(-32603));
  await until(() => s.posts.length === 3);
  assert.equal(s.posts[2], `${ERR('ENOENT: session directory not found (-32603: Could not save session)')}${NOTHING}`);
  assert.doesNotMatch(s.posts[2], /quota|provider|model call/i);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(s.posts.length, 3);
  await rt.stop('ag-scout');
});

test('turn error (R4 witnesses): the explicit error wins over a bare stopReason; later model output clears an error update, a bare end does not', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  const UPD = `${ERR('429: capacity reached')} Quota or rate limit reached, resets in ~1m.`;
  // BOTH: error update, then a result with only stopReason "error": the update is named.
  await rt.prompt(s.entry, 'QUIET UPD429 BOTH');
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0], `${UPD}${NOTHING_QUOTA}`);
  assert.doesNotMatch(s.posts[0], /stopReason/);
  // A bare end_turn after the update: still that error.
  await rt.prompt(s.entry, 'QUIET UPD429');
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${UPD}${NOTHING_QUOTA}`);
  // An empty thought chunk is not the model going on.
  await rt.prompt(s.entry, 'QUIET UPD429 THOUGHTEMPTY');
  await until(() => s.posts.length === 3);
  assert.equal(s.posts[2], `${UPD}${NOTHING_QUOTA}`);
  // RECOVER: a thought after the update — the model carried on: no error notice.
  await rt.prompt(s.entry, 'QUIET UPD429 THOUGHT');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(s.posts.length, 3);
  // A bare stopReason "error" alone is still the fallback.
  await rt.prompt(s.entry, 'QUIET PROVERR=stopraw');
  await until(() => s.posts.length === 4);
  assert.match(s.posts[3], /turn ended on an error: `stopReason /);
  await rt.stop('ag-scout');
});

test('turn error (R4 witnesses): an earlier error update does not make a later local RPC failure resolve', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  const LOCAL = `${ERR('ENOENT: session directory not found (-32603: Could not save session)')}${NOTHING}`;
  await assert.rejects(rt.prompt(s.entry, 'x LOCALFILE'), isAnnounced(-32603));
  await until(() => s.posts.length === 1);
  await assert.rejects(rt.prompt(s.entry, 'x ERRUPDATE LOCALFILE'), isAnnounced(-32603));
  await until(() => s.posts.length === 2);
  assert.deepEqual(s.posts, [LOCAL, LOCAL]);
  // The same for an update with a structured 429 before an unrelated -32603.
  await assert.rejects(rt.prompt(s.entry, 'x ERRUPDATE WORDYFAIL'), isAnnounced(-32603));
  await until(() => s.posts.length === 3);
  assert.equal(s.posts[2], `${ERR('-32603: Internal error')}${NOTHING}`);
  await rt.stop('ag-scout');
});

test('turn error (R4 witnesses): structured fields on the RPC error itself reach the notice over the wire; "429" and 429 decide alike', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  // EXTSTATUS: status and retryAfter on the error object: quota with reset, and the wake resolves.
  await rt.prompt(s.entry, 'x EXTSTATUS');
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0], `${ERR('-32603 RESOURCE_EXHAUSTED: request refused')} Quota or rate limit reached, resets in ~1m.${NOTHING_QUOTA}`);
  // STRSTATUS: data.error.httpStatus "429": quota, and resolves like a numeric 429.
  await rt.prompt(s.entry, 'x STRSTATUS');
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${ERR('429: capacity reached (-32603: request refused)')} Quota or rate limit reached.${NOTHING_QUOTA}`);
  await rt.stop('ag-scout');
});

test('turn error (R4 witness): a notice the notifier did not confirm does not suppress the first-turn fallback', async () => {
  const s = setup();
  const attempts: string[] = [];
  s.notifier.postHome = async (_e, text) => {
    attempts.push(text);
    if (attempts.length === 1) return undefined;
    s.posts.push(text);
    return 123;
  };
  const rt = s.runtime({ postGraceMs: 5 });
  await start(s, rt, 'LOCALFILE');
  await until(() => s.posts.length === 1);
  await rt.idle('ag-scout');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(attempts.length, 2);
  assert.deepEqual(s.posts, [`⚠️ **${s.entry.personaName}** did not finish its first turn (session/prompt failed (-32603): Could not save session).`]);
  assert.match(rt.peek('ag-scout', 50)!.lines.join('\n'), /turn ended on an error: ENOENT/);
  // A confirmed notice still suppresses it.
  await assert.rejects(rt.prompt(s.entry, 'x LOCALFILE'), isAnnounced(-32603));
  await until(() => s.posts.length === 2);
  await rt.stop('ag-scout');
});

test('turn error: JSON-RPC protocol errors still reject, and are shown once (no generic wake notice on top)', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  await assert.rejects(rt.prompt(s.entry, 'x BADPARAMS'), isAnnounced(-32602));
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0], `${ERR('-32602: Invalid params')}${NOTHING}`);
  await assert.rejects(rt.prompt(s.entry, 'x WORDYFAIL'), isAnnounced(-32603));
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${ERR('-32603: Internal error')}${NOTHING}`);
  // An error update earlier in the turn: the RPC error the turn ended on is the one shown.
  await assert.rejects(rt.prompt(s.entry, 'x ERRUPDATE BADPARAMS'), isAnnounced(-32602));
  await until(() => s.posts.length === 3);
  assert.equal(s.posts[2], `${ERR('-32602: Invalid params')}${NOTHING}`);
  // Through the wake queue: the rejection posts no AGY_FAILURE besides the notice.
  const m = { id: 5, type: 'stream', stream_id: 7, subject: 't', sender_id: 1, sender_full_name: 'Tester', content: 'x BADPARAMS', flags: ['mentioned'] } as ZulipMessage;
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const wake = new CodexWake(s.registry, s.notifier, async () => m, (e, t) => rt.prompt(e, t), async () => {}, Date.now, 'agy', AGY_FAILURE);
  wake.onMessage(m);
  await wake.drain();
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(s.posts.slice(3), [`${ERR('-32602: Invalid params')}${NOTHING}`]);
  // The hand still works.
  await rt.prompt(s.entry, 'plain');
  assert.match(rt.peek('ag-scout', 50)!.lines.join('\n'), /turn failed: session\/prompt failed \(-32602\): Invalid params/);
  assert.equal(s.posts.length, 4);
  await rt.stop('ag-scout');
});

test('turn error: the model\'s text is never taken for one — prose naming RESOURCE_EXHAUSTED, cancelled, agy\'s error line as message text', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  await rt.prompt(s.entry, 'QUIET PROSE');
  await rt.prompt(s.entry, 'QUIET PROSECANCEL');
  await rt.prompt(s.entry, 'x QUOTEERR');
  for (const shape of ['chunk', 'split']) await rt.prompt(s.entry, `x PROVERR=${shape}`);
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(s.posts, []);
  // With setbacks, such a line is just output: the setback notice, nothing more.
  await rt.prompt(s.entry, 'x FAILFILES PROVERR=chunk');
  await until(() => s.posts.length === 1);
  assert.equal(s.posts[0], `${HAND} turn ended: \`File repos/app/test/held-turn.test.ts\` failed (+1 more — see \`peek\`).${NOTHING}`);
  // An RPC error after an error-like message line: that RPC error, no quota.
  await assert.rejects(rt.prompt(s.entry, 'x PROVERR=chunk THENRPCFAIL'), isAnnounced(-32603));
  await until(() => s.posts.length === 2);
  assert.equal(s.posts[1], `${ERR('-32603: session state corrupted')}${NOTHING}`);
  await rt.stop('ag-scout');
});

test('turn error: an image-only answer is output, not an empty turn', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  await rt.prompt(s.entry, 'QUIET IMAGE');
  await new Promise((r) => setTimeout(r, 150));
  assert.deepEqual(s.posts, []);
  assert.match(rt.peek('ag-scout', 5)!.lines.join('\n'), /\[image block\]/);
  await rt.stop('ag-scout');
});

test('turn error: `peek` shows the provider\'s text as agy sent it — every shape, a line still streaming included', async () => {
  for (const shape of ['chunk', 'split', 'stop', 'stopraw', 'update']) {
    const s = setup();
    const a = actionsFixture(s);
    assert.match(await a.run('spawn gemini-4-neon-high name=Scout'), /^Spawned/);
    await a.runtime.idle('ag-scout');
    const e = a.registry.all()[0];
    await a.runtime.prompt(e, `x PROVERR=${shape}`);
    await new Promise((r) => setTimeout(r, 150));
    const shown = await a.run('peek scout 100');
    assert.ok(shown.includes('someone@example.com'), shape);
    await a.runtime.shutdown();
  }
});

test('turn error public route: Zulip → wake queue → runtime; one notice per errored turn, none for prose or a plain wake', async () => {
  const s = setup();
  const rt = s.runtime({ postGraceMs: 50 });
  const texts = new Map<number, string>([[1, 'fix FAILFILES RPC429'], [2, 'x LOCALFILE'], [3, 'QUIET PROSE'], [4, 'plain']]);
  const wake = new CodexWake(s.registry, s.notifier, async (_e, id) => ({
    id, type: 'stream', stream_id: 7, subject: 't', sender_id: 1, sender_full_name: 'Tester', content: texts.get(id), flags: ['mentioned'],
  } as ZulipMessage), (e, msg) => rt.prompt(e, msg), async () => {}, Date.now, 'agy', AGY_FAILURE);
  const c = controlFixture(s, rt, wake);
  await c.ctrl.start();
  try {
    await start(s, rt);
    s.registry.update(s.entry, { sessionId: 'sess-1' });
    await rt.idle('ag-scout');
    for (const text of texts.values()) await c.inject(1, text);
    await wake.drain();
    await rt.idle('ag-scout');
    await new Promise((r) => setTimeout(r, 150));
    assert.deepEqual(s.posts, [
      `${ERR('429: Too Many Requests')} Quota or rate limit reached.${EARLIER}${NOTHING_QUOTA}`,
      `${ERR('ENOENT: session directory not found (-32603: Could not save session)')}${NOTHING}`,
    ]);
  } finally { c.stop(); }
  await rt.stop('ag-scout');
});

test('turn error line: code and message, data.error (or data) first; quota and reset from structured fields only', () => {
  assert.deepEqual(turnError(AGY_429), { line: AGY_429, quota: false });
  assert.deepEqual(turnError({ code: 429, message: 'Too Many Requests' }), { line: '429: Too Many Requests', quota: true });
  assert.deepEqual(turnError({ code: -32603, message: 'x', data: { error: { code: 503, status: 'UNAVAILABLE', message: 'HTTP 429 quota' } } }), { line: '503 UNAVAILABLE: HTTP 429 quota (-32603: x)', quota: false });
  assert.deepEqual(turnError({ code: -32603, message: 'x', data: { error: { status: 'RESOURCE_EXHAUSTED', message: 'm', details: [{ retryDelay: '16045s' }] } } }), { line: 'RESOURCE_EXHAUSTED: m (-32603: x)', quota: true, reset: '4h27m' });
  assert.deepEqual(turnError({ httpStatus: 429, message: 'slow', retryAfter: 90 }), { line: '429: slow', quota: true, reset: '1m' });
  // Text is never a status: not in the message, not a nested JSON string, not an upper-case word.
  assert.equal(turnError('{"error":{"code":429}}').quota, false);
  assert.equal(turnError({ code: -32603, message: 'HTTP 429 RESOURCE_EXHAUSTED', data: { code: 'ENOENT', message: 'quota' } }).quota, false);
  assert.equal(turnError({ code: 'RATE_LIMITED', message: 'x' }).quota, false);
  // One line, at most 300 characters.
  assert.equal(turnError({ code: 503, message: `a\nb ${'x'.repeat(400)}` }).line, '503: a');
  assert.equal(turnError('y'.repeat(400)).line.length, 300);
  assert.equal(oneLine('\n  first   line\nsecond'), 'first line');
});

// The real event path: Zulip events through ZulipControl into the agy wake
// queue and the runtime, as main.ts wires them.
function controlFixture(s: ReturnType<typeof setup>, rt: AgyRuntime, wake: CodexWake) {
  let receiver: (r: { events: unknown[] }) => void = () => {};
  let current = 0;
  let seen = 0;
  const ctrl = new ZulipControl({
    me: async () => ({ user_id: 999, is_bot: true, full_name: 'spawner' }),
    register: async () => ({ queue_id: 'test', last_event_id: 0 }),
    events: async () => new Promise((r) => { receiver = r as typeof receiver; }),
  } as never, { isHand: () => false } as never, s.notifier, s.cfg, new ControlState(join(s.dir, 'control.json')), {
    onMessage(m) { seen++; wake.onMessage(m); rt.onMessage(m); },
  });
  const inject = async (sender: number, content: string) => {
    const id = ++current;
    receiver({ events: [{ id, type: 'message', message: { id, timestamp: Math.floor(Date.now() / 1000), type: 'stream', sender_id: sender, stream_id: 7, subject: 't', sender_full_name: 'Tester', content } }] });
    await until(() => seen >= id);
  };
  return { ctrl, inject, stop() { ctrl.stop(); receiver({ events: [] }); } };
}

test('silent turn: a reply by the next queued turn does not hide the notice for the silent one before it', async () => {
  const s = setup({ agyPermission: 'deny' });
  // Longer than the wake queue's pause between mentions, so B could overlap A's grace.
  const rt = s.runtime({ postGraceMs: 1500 });
  const texts = new Map<number, string>([[1, 'A PERMISSION'], [2, 'B WAIT200']]);
  const wake = new CodexWake(s.registry, s.notifier, async (_e, id) => ({
    id, type: 'stream', stream_id: 7, subject: 't', sender_id: 1, sender_full_name: 'Tester', content: texts.get(id), flags: ['mentioned'],
  } as ZulipMessage), (e, msg) => rt.prompt(e, msg), undefined, undefined, 'agy');
  const c = controlFixture(s, rt, wake);
  await c.ctrl.start();
  try {
    await start(s, rt);
    s.registry.update(s.entry, { sessionId: 'sess-1' });
    await rt.idle('ag-scout');
    // A is refused and posts nothing; B is clean and replies while it runs.
    await c.inject(1, 'A PERMISSION');
    await c.inject(1, 'B WAIT200');
    await until(() => s.log().some((l) => l.ev === 'prompt-start' && l.text?.endsWith('B WAIT200')));
    await c.inject(s.entry.botUserId, 'a reply');
    await wake.drain();
    await until(() => s.posts.length > 0, 4000);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(s.posts.length, 1, 'A was silent; B posting must not suppress its notice');
    assert.match(s.posts[0], /`Run shell: ls` refused by policy/);
    // B started only after A's grace.
    const ends = s.log().filter((l) => l.ev === 'prompt-end' || l.ev === 'prompt-start');
    const aEnd = ends.find((l) => l.ev === 'prompt-end' && l.text?.endsWith('A PERMISSION'))!;
    const bStart = ends.find((l) => l.ev === 'prompt-start' && l.text?.endsWith('B WAIT200'))!;
    assert.ok((bStart as { t: number }).t - (aEnd as { t: number }).t >= 1400, 'B waited out A\'s grace');
  } finally { c.stop(); }
  // The hand's own post ends the grace at once: the next turn is not held up.
  const t0 = Date.now();
  const p = rt.prompt(s.entry, 'again PERMISSION');
  await until(() => /turn ended[^\n]*$/.test(rt.peek('ag-scout', 1)!.lines.join('')));
  rt.onMessage({ sender_id: s.entry.botUserId });
  await p;
  assert.ok(Date.now() - t0 < 1200, 'released by the post, not the grace');
  assert.equal(s.posts.length, 1);
  await rt.stop('ag-scout');
});

// ── A silent tool call, abandoned prompts, and who owns the session ──

/** The production argv (`sudo … -- sh -c …`) through a stand-in for sudo
 *  without a pty: it forks agy, passes on SIGTERM, and SIGKILL ends only it;
 *  fds from 3 up reach the command only as `sudo -C` allows (see the fixture). */
const viaForkLauncher = (...shim: string[]): AgySpawn => (cmd, args) => {
  assert.equal(cmd, 'sudo');
  return agySpawn(process.execPath, [FORK_LAUNCHER, ...shim, ...args]);
};
/** The runtime's kill-wait timers are unref'd (they never hold the daemon
 *  open); what it waits for here is not this process's child, so keep the
 *  test's loop alive meanwhile. */
const keepAlive = (t: { after(fn: () => void): void }) => { const i = setInterval(() => {}, 100); t.after(() => clearInterval(i)); };
const isAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pgidOf = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[2]);
/** No agy acp child ever started while an earlier one — or what it left in its group — still ran. */
const neverTwo = (s: ReturnType<typeof setup>) => assert.deepEqual(s.log().filter((l) => l.ev === 'spawn').flatMap((l) => l.alive ?? []), []);
const acpPids = (s: ReturnType<typeof setup>) => s.log().filter((l) => l.ev === 'spawn').map((l) => l.pid);
/** What `stop` + `spawn … name=` does for the runtime: the stored session on a fresh entry. */
async function revival(s: ReturnType<typeof setup>, rt: AgyRuntime): Promise<BotEntry> {
  const entry = { ...s.entry, degraded: undefined };
  await rt.start(entry, { model: entry.model, resume: true, sessionId: 'sess-1', seed: 'welcome back', workDir: s.workDir, streamName: entry.streamName });
  await rt.idle(entry.tmuxSession);
  return entry;
}

test('hang guard: a silent tool call in flight is work, not idleness; agyTurnMaxMs still cancels it', async () => {
  const s = setup({ agyTurnIdleMs: 200 });
  const rt = s.runtime({ cancelGraceMs: 2000 });
  await start(s, rt);
  await rt.idle('ag-scout');
  await rt.prompt(s.entry, 'build TOOLSILENT700');
  assert.equal(s.sent('session/cancel').length, 0);
  assert.deepEqual(s.posts, []);
  assert.equal(s.log().find((l) => l.ev === 'tool-silent-end')?.cancelled, false);
  // Idleness counts again from the end of the tool call.
  const t0 = Date.now();
  await rt.prompt(s.entry, 'then TOOLSILENT400 STALL5000');
  const took = Date.now() - t0;
  assert.equal(s.sent('session/cancel').length, 1);
  assert.equal(s.log().filter((l) => l.ev === 'tool-silent-end')[1]?.cancelled, false, 'the tool call itself ran to the end');
  assert.ok(took >= 550 && took < 3000, `cancelled an idle period after the tool call (${took} ms)`);
  assert.match(s.posts[0], /made no progress for 0\.2s/);
  await rt.stop('ag-scout');
  // The hard cap applies while a tool call runs.
  const c = setup({ agyTurnIdleMs: 200, agyTurnMaxMs: 500 });
  const rt2 = c.runtime({ cancelGraceMs: 2000 });
  await start(c, rt2);
  await rt2.idle('ag-scout');
  const t1 = Date.now();
  await rt2.prompt(c.entry, 'long TOOLSILENT5000');
  assert.ok(Date.now() - t1 < 2500);
  assert.equal(c.sent('session/cancel').length, 1);
  assert.equal(c.log().find((l) => l.ev === 'tool-silent-end')?.cancelled, true);
  assert.equal(c.posts.length, 1);
  assert.match(c.posts[0], /reached the 0\.5s turn limit/);
  assert.equal(rt2.running('ag-scout'), true);
  await rt2.stop('ag-scout');
});

test('hang guard: a tool call left open by an ended turn or a dead child does not shield the next turn', async () => {
  const s = setup({ agyTurnIdleMs: 200 });
  const rt = s.runtime({ cancelGraceMs: 2000 });
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  await rt.prompt(s.entry, 'A LEAVEPENDING');
  await rt.prompt(s.entry, 'B STALL5000');
  assert.equal(s.sent('session/cancel').length, 1, 'B stalls with no tool call of its own: cancelled');
  await assert.rejects(rt.prompt(s.entry, 'C LEAVEPENDING DIE'));
  await rt.prompt(s.entry, 'D STALL5000');
  assert.equal(s.sent('session/load').length, 1, 'D runs on the restored child');
  assert.equal(s.sent('session/cancel').length, 2, 'and is cancelled there too');
  neverTwo(s);
  await rt.stop('ag-scout');
});

test('abandoned turn: what the ignored prompt still sends reaches no turn; the hand degrades; a revival runs turns normally', async (t) => {
  keepAlive(t);
  const s = setup({ agyPermission: 'deny', agyTurnIdleMs: 200 });
  const rt = s.runtime({ cancelGraceMs: 200, postGraceMs: 50 });
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const [oldPid] = acpPids(s);
  // A never answers and ignores the cancel; a working B and a refused C are queued behind it.
  const a = rt.prompt(s.entry, 'A ORPHAN');
  const queued = Promise.allSettled([rt.prompt(s.entry, 'B TRICKLE10x50'), rt.prompt(s.entry, 'C PERMISSION')]);
  await a;
  const [b, c] = await queued;
  assert.match(String((b as PromiseRejectedResult).reason), /hand is degraded: its turn made no progress for 0\.2s and agy did not end it within 0\.2s of session\/cancel/);
  assert.equal(c.status, 'rejected');
  // A's last frames (a tool call, its failure, a permission request) came while its process was being stopped.
  assert.ok(s.log().some((l) => l.ev === 'last-words'));
  assert.equal(isAlive(oldPid), false);
  assert.deepEqual(s.log().filter((l) => l.ev === 'prompt-start').map((l) => l.text), ['seed hello', 'A ORPHAN'], 'nothing else reached that process');
  assert.equal(s.sent('session/cancel').length, 1, 'one cancel: nothing after A was cut short');
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(s.posts.length, 2);
  assert.match(s.posts[0], /^⏱️ .*made no progress for 0\.2s/);
  assert.match(s.posts[1], /^⚠️ .*is degraded: its turn made no progress for 0\.2s and agy did not end it/);
  assert.doesNotMatch(s.posts.join('\n'), /Old job|Old shell/, 'no notice blames a turn for the old prompt');
  assert.equal(s.sent('session/load').length, 0);
  // The user's `stop` + `spawn … name=`: the same session on a fresh child.
  await rt.stop('ag-scout');
  const e = await revival(s, rt);
  assert.equal(s.sent('session/load').length, 1);
  // A working turn (silent tool call, then steady progress) is not cancelled…
  await rt.prompt(e, 'B TOOLSILENT600');
  await rt.prompt(e, 'B2 TRICKLE10x50');
  assert.equal(s.sent('session/cancel').length, 1);
  // …and a refusal gets its own notice, naming its own tool.
  await rt.prompt(e, 'C PERMISSION');
  await until(() => s.posts.length === 3);
  assert.match(s.posts[2], /turn ended: `Run shell: ls` refused by policy\. It posted nothing this turn/);
  neverTwo(s);
  await rt.stop('ag-scout');
});

test('sudo-like launcher that cannot pass on SIGKILL: agy itself is killed as the agents user, and confirmed gone', async (t) => {
  keepAlive(t);
  const s = setup({ agyTurnIdleMs: 200, agentsUser: 'agents' });
  const execs: string[][] = [];
  const host = { exec: async (cmd: string, args: string[]) => { execs.push([cmd, ...args]); return { stdout: '' }; } };
  const rt = s.runtime({ spawn: viaForkLauncher(), host, cancelGraceMs: 200 });
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const [agyPid] = acpPids(s);
  const group = pgidOf(agyPid);
  const agyStart = readFileSync(`/proc/${agyPid}/stat`, 'utf8').split(') ')[1].split(' ')[19];
  assert.notEqual(group, agyPid, 'agy is the launcher\'s child, in the launcher\'s group');
  await rt.prompt(s.entry, 'A HANG STUBBORN');
  assert.equal(isAlive(agyPid), false, 'SIGTERM was ignored and the launcher killed, so agy was killed directly');
  // One guarded kill as the agents user: the group, and every process known
  // to be of the launch with its start time, re-proven at the signal.
  assert.equal(execs.length, 1);
  const [cmd, c, script, name, g, ...pairs] = execs[0];
  assert.deepEqual([cmd, c, script, name, g], ['sh', '-c', AGY_KILL_SH, 'agy-kill', String(group)]);
  assert.equal(pairs[pairs.indexOf(String(agyPid)) + 1], agyStart);
  assert.equal(s.posts.length, 2);
  assert.doesNotMatch(s.posts[1], /could not be confirmed/);
  assert.equal(s.sent('session/load').length, 0);
  await rt.stop('ag-scout');
  await revival(s, rt);
  assert.equal(s.sent('session/load').length, 1);
  neverTwo(s);
  await rt.stop('ag-scout');
});

test('sudo-like launcher, agy cannot be killed: the hand degrades, stays owned and cannot be revived until agy is confirmed gone', async (t) => {
  keepAlive(t);
  const s = setup({ agyTurnIdleMs: 200, agentsUser: 'agents' });
  let canKill = false;
  const rt = s.runtime({ spawn: viaForkLauncher(), cancelGraceMs: 200, forceKill: async (targets) => {
    if (canKill) for (const t of targets) try { process.kill(t, 'SIGKILL'); } catch { /* gone */ }
  } });
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const [agyPid] = acpPids(s);
  try {
    await rt.prompt(s.entry, 'A HANG STUBBORN');
    assert.equal(isAlive(agyPid), true);
    assert.match(s.posts[1], /is degraded: .*\. Its agy process could not be confirmed stopped \(agy acp process \d+ exited, but agy or its process group did not exit\); `stop` retries, and the conversation is not loaded anywhere else until it succeeds\. No new session/);
    await assert.rejects(rt.stop('ag-scout'), /agy or its process group did not exit/);
    assert.equal(rt.has('ag-scout'), true, 'still owned');
    await assert.rejects(revival(s, rt), /already managed — stop it first/);
    assert.equal(s.sent('session/load').length, 0);
    assert.equal(s.sent('session/new').length, 1);
    canKill = true;
    await rt.stop('ag-scout');
    assert.equal(isAlive(agyPid), false);
    await revival(s, rt);
    assert.equal(s.sent('session/load').length, 1);
    neverTwo(s);
    await rt.stop('ag-scout');
  } finally {
    try { process.kill(agyPid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('connection closed during the cancel grace: the old agy is confirmed gone before the session is loaded again', async (t) => {
  keepAlive(t);
  const s = setup({ agyTurnIdleMs: 200, agentsUser: 'agents' });
  const host = { exec: async () => ({ stdout: '' }) };
  // The over-long line closes the connection; its own SIGKILL (to the launcher) comes late.
  const rt = s.runtime({ spawn: viaForkLauncher(), host, cancelGraceMs: 3000, acpLimits: { maxLineChars: 4000 } });
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  const [oldPid] = acpPids(s);
  await rt.prompt(s.entry, 'A HANG STUBBORN BIGONCANCEL');
  await rt.prompt(s.entry, 'B hello');
  assert.equal(isAlive(oldPid), false);
  assert.equal(s.sent('session/load').length, 1);
  assert.ok(s.log().some((l) => l.ev === 'prompt-end' && l.text === 'B hello'));
  neverTwo(s);
  await rt.stop('ag-scout');
});

test('a launch that puts agy outside its launcher\'s process group is refused before any request', async (t) => {
  keepAlive(t);
  const s = setup({ agentsUser: 'agents' });
  const rt = s.runtime({ spawn: viaForkLauncher('--new-group'), host: { exec: async () => ({ stdout: '' }) } });
  await assert.rejects(start(s, rt), /^Error: agy startup failed: agy would run outside its launcher's process group \(\d+, not \d+; sudo with a pty\?\), so its exit could not be confirmed; agy was not started$/);
  assert.equal(s.sent('initialize').length, 0);
  assert.equal(rt.has('ag-scout'), false, 'the launcher exited without being let on to agy');
  assert.deepEqual(s.log().filter((l) => l.ev === 'spawn' || l.ev === 'version'), [], 'agy itself never ran: not even --version');
});

test('stop ends what agy left running in its process group; a restore after a crash ends it first', async (t) => {
  keepAlive(t);
  const s = setup();
  const rt = s.runtime();
  await start(s, rt);
  await rt.idle('ag-scout');
  s.registry.update(s.entry, { sessionId: 'sess-1' });
  await rt.prompt(s.entry, 'job BACKGROUND');
  const bg = () => s.log().filter((l) => l.ev === 'background').map((l) => l.child!);
  assert.equal(isAlive(bg()[0]), true);
  await assert.rejects(rt.prompt(s.entry, 'crash DIE'));
  await rt.idle('ag-scout');
  assert.equal(isAlive(bg()[0]), false, 'gone before the restore');
  assert.equal(s.sent('session/load').length, 1);
  neverTwo(s);
  await rt.prompt(s.entry, 'job BACKGROUND');
  assert.equal(isAlive(bg()[1]), true);
  await rt.stop('ag-scout');
  assert.equal(isAlive(bg()[1]), false);
});

// ── Who may be signalled: identity is re-proven at the signal, never assumed from a number ──

/** Numbers above pid_max: no real process is ever signalled or read here. */
const OLD_LAUNCHER = 4_400_001, OLD_AGY = 4_400_002;
const noSuchProcess = () => Object.assign(new Error('no such process'), { code: 'ESRCH' });
/** A child the runtime owned whose launcher exited (and was reaped) long ago. */
const staleProc = (owner?: { pid: number; pgid: number; sid: number; start: string }, exit = { code: null as number | null, signal: 'SIGKILL' as NodeJS.Signals | null }) => ({
  child: { pid: OLD_LAUNCHER }, label: 'agy acp', launcherExited: true, owner, exit,
  launch: Promise.resolve(owner), exited: Promise.resolve(), done: false,
  members: new Map(owner ? [[owner.pid, owner.start]] : []),
});
const staleHand = (proc: object) => ({ key: 'ag-scout', procs: new Set([proc]) });

test('a retry never signals a group it can no longer tie to the launch: a reused, leaderless group number is left alone', async (t) => {
  // The original sudo and agy are gone; someone else's group took the
  // launcher's number and its leader exited, leaving a member behind.
  const signalled: (number | string)[][] = [];
  t.mock.method(process, 'kill', (pid: number, sig: string | number) => {
    if (pid === -OLD_LAUNCHER) {
      if (sig === 0) return true;
      signalled.push([pid, sig]);
      throw Object.assign(new Error('different uid'), { code: 'EPERM' });
    }
    throw noSuchProcess();
  });
  const commands: string[][] = [];
  const rt: any = new AgyRuntime({ cfg: { agentsUser: 'cc-agents' }, host: {
    exec: async (cmd: string, args: string[]) => { commands.push([cmd, ...args]); return { stdout: '' }; },
  } } as any);
  const proc = staleProc({ pid: OLD_AGY, pgid: OLD_LAUNCHER, sid: OLD_LAUNCHER, start: '100' });
  // Retrying cannot change that: the error says so, and what an operator does.
  await assert.rejects(rt.killProc(staleHand(proc), proc),
    /its process group \(or a process of the launch\) is still present and can no longer be tied to this launch, so the spawner will not signal it\. `stop` succeeds once it is gone; otherwise an operator must check for leftover agy processes of the agents user, end them, and restart the spawner's service/);
  assert.deepEqual(signalled, [], 'not signalled by the spawner');
  assert.deepEqual(commands, [], 'nor through sudo');
  assert.equal(proc.done, false, 'and not confirmed gone: it stays owned, the stop retryable');
});

test('a kill sent through sudo re-proves its targets there: a stale number reaching sudo is not signalled', async (t) => {
  // agy is alive, in the launcher's group: the group is ours, and is killed
  // directly. While sudo is being scheduled, that group's number is reused.
  let group: 'old' | 'none' | 'new' = 'old';
  t.mock.method(process, 'kill', (pid: number, sig: string | number) => {
    if (pid !== -OLD_LAUNCHER || group === 'none') throw noSuchProcess();
    if (sig === 0) return true;
    assert.equal(group, 'old', 'only the proven group is signalled directly');
    group = 'none';
    return true;
  });
  const stats = new Map([[OLD_AGY, { pgid: OLD_LAUNCHER, start: '100' }]]);
  const commands: string[][] = [];
  const rt: any = new AgyRuntime({ cfg: { agentsUser: 'cc-agents' }, host: {
    exec: async (cmd: string, args: string[]) => {
      commands.push([cmd, ...args]);
      group = 'new';
      stats.clear();
      return { stdout: '' };
    },
  } } as any);
  const proc: any = staleProc({ pid: OLD_AGY, pgid: OLD_LAUNCHER, sid: OLD_LAUNCHER, start: '100' });
  t.mock.method(rt, 'groupOwned', () => group === 'old' && stats.get(OLD_AGY)?.pgid === OLD_LAUNCHER);
  await assert.rejects(rt.killProc(staleHand(proc), proc));
  // What crossed the hop is the guard with identities, not a bare `kill -- -<group>`.
  assert.equal(commands.length, 1);
  assert.deepEqual(commands[0].slice(0, 5), ['sh', '-c', AGY_KILL_SH, 'agy-kill', String(OLD_LAUNCHER)]);
  assert.deepEqual(commands[0].slice(5), [String(OLD_AGY), '100']);
  assert.ok(!commands.some((c) => c[0] === 'kill'));
});

test('the sudo-side guard signals a group only while a process of the launch is alive in it, and a pid only while its start time matches', async (t) => {
  // A real leaderless group: its leader has exited, one member remains.
  const { spawn, spawnSync } = await import('node:child_process');
  const leader = spawn('sh', ['-c', 'sleep 60 & echo $!'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  const member = Number(await new Promise<string>((r) => leader.stdout!.once('data', (d) => r(String(d)))));
  t.after(() => { try { process.kill(member, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise((r) => leader.once('exit', r));
  const group = leader.pid!;
  assert.equal(pgidOf(member), group);
  assert.equal(isAlive(group), false, 'leaderless');
  const memberStart = readFileSync(`/proc/${member}/stat`, 'utf8').split(') ')[1].split(' ')[19];
  const guard = (...args: (number | string)[]) => spawnSync('sh', ['-c', AGY_KILL_SH, 'agy-kill', ...args.map(String)], { encoding: 'utf8' });
  // The launch's processes are gone (or their numbers now name someone else): nothing is signalled.
  guard(group, group, '1', OLD_AGY, '100', member, String(Number(memberStart) + 1));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(isAlive(member), true, 'an unproven group and a pid with another start time are left alone');
  // A known process of the launch, alive and in the group: the group is ours.
  guard(group, member, memberStart);
  await until(() => !isAlive(member));
});

test('a launch never let on to agy is gone once its launcher exited and its group is empty, however it ended', (t) => {
  t.mock.method(process, 'kill', (pid: number) => { if (pid === OLD_AGY) return true; throw noSuchProcess(); });
  const rt: any = new AgyRuntime({} as any);
  // No verified record, so no go: the script cannot have exec'd agy — even
  // if the launcher was killed by a signal.
  for (const exit of [{ code: null, signal: 'SIGKILL' as NodeJS.Signals }, { code: 0, signal: null }, { code: 95, signal: null }]) {
    const unreleased = staleProc(undefined, exit);
    assert.equal(rt.gone(staleHand(unreleased), unreleased), true);
  }
  // Released: agy ran with the recorded identity, and is gone only once that
  // pid is (here it is present and its start time cannot be read).
  const released = staleProc({ pid: OLD_AGY, pgid: OLD_LAUNCHER, sid: OLD_LAUNCHER, start: '100' }, { code: 0, signal: null });
  assert.equal(rt.gone(staleHand(released), released), false);
});

test('the launch script: one record on fd 3, then agy only after the go on stdin; fd 3 never reaches the env file or agy', async () => {
  const { spawn } = await import('node:child_process');
  const dir = tmp('agy-launch-');
  const env = join(dir, 'agents.env'), ran = join(dir, 'ran');
  // The env file writes stderr garbage and checks what it was given.
  writeFileSync(env, `printf 'env loaded: ' >&2; [ -e /proc/$$/fd/3 ] && ENV_FD3=open || ENV_FD3=closed; IFS= read -r ENV_STDIN || ENV_STDIN=eof\n`);
  const launch = (go: string | undefined) => new Promise<{ code: number | null; record: string; out: string; err: string }>((resolve) => {
    const c = spawn('sh', ['-c', AGY_LAUNCH_SH, 'agy-acp', dir, env, 'sh', '-c',
      `[ -e /proc/$$/fd/3 ] && fd3=open || fd3=closed; IFS= read -r line; echo "agy fd3=$fd3 env-fd3=$ENV_FD3 env-stdin=$ENV_STDIN stdin=$line"; touch ${JSON.stringify(ran)}`],
    { stdio: ['pipe', 'pipe', 'pipe', 'pipe'], detached: true });
    let record = '', out = '', err = '';
    (c.stdio[3] as NodeJS.ReadableStream).on('data', (d) => {
      record += String(d);
      if (go === undefined) c.stdin!.end();
      else c.stdin!.end(go + 'agy input\n');
    });
    c.stdout!.on('data', (d) => { out += String(d); });
    c.stderr!.on('data', (d) => { err += String(d); });
    c.on('close', (code) => resolve({ code, record, out, err }));
  });
  const ok = await launch('agy-acp-go\n');
  assert.equal(ok.code, 0);
  assert.match(ok.record, /^agy-acp-launch \d+ \d+ \d+ \d+\n$/, 'exactly one line, nothing else on fd 3');
  const [, pid, pgid] = ok.record.split(' ');
  assert.equal(pid, pgid, 'the script leads its own (detached) group here');
  assert.equal(ok.out, 'agy fd3=closed env-fd3=closed env-stdin=eof stdin=agy input\n', 'agy gets stdin after the go; neither it nor the env file has fd 3 or the go');
  assert.equal(ok.err, 'env loaded: ', 'stderr carries only what the env file wrote');
  assert.equal(existsSync(ran), true);
  rmSync(ran);
  // No go — stdin closed, or anything but the exact go — and agy never runs.
  for (const go of [undefined, 'agy-acp-go', 'agy-acp-go please\n', 'nope\n']) {
    const r = await launch(go);
    assert.equal(r.code, 95, `go ${JSON.stringify(go)}`);
    assert.equal(r.out, '');
    assert.equal(r.err, '', 'the env file is sourced only after the go');
    assert.equal(existsSync(ran), false);
  }
});

test('no launch record, no agy: sudo refusing `-C`, or fd 3 closed on the way, never starts agy and the name is released', async (t) => {
  keepAlive(t);
  // sudo as installed: `-C` needs closefrom_override …
  const s = setup({ agentsUser: 'agents' });
  const rt = s.runtime({ spawn: viaForkLauncher('--no-override'), host: { exec: async () => ({ stdout: '' }) } });
  await assert.rejects(start(s, rt), /^Error: agy startup failed: its launcher \(process \d+\) gave no launch record on fd 3 \(with sudo: does sudoers allow `closefrom_override` for `sudo -C`\?\), so agy was not started$/);
  assert.equal(rt.has('ag-scout'), false);
  assert.deepEqual(s.log(), [], 'agy never ran, not even --version');
  // … and a launcher that drops fd 3 (sudo without `-C`): the script cannot
  // write its record (exit 96), and agy is never started.
  const d = setup({ agentsUser: 'agents' });
  const dropFd3: AgySpawn = (cmd, args) => viaForkLauncher()(cmd, args.filter((a, i) => !(a === '-C' || args[i - 1] === '-C')));
  const rt2 = d.runtime({ spawn: dropFd3, host: { exec: async () => ({ stdout: '' }) } });
  await assert.rejects(start(d, rt2), /gave no launch record on fd 3/);
  assert.equal(rt2.has('ag-scout'), false);
  assert.deepEqual(d.log(), []);
});

test('garbage on stderr before the record (sudo, the env file) does not hide it: the launch is confirmed and runs', async (t) => {
  keepAlive(t);
  const s = setup({ agentsUser: 'agents' });
  writeFileSync(s.cfg.agentsEnvFile!, `printf 'env loaded: ' >&2\n`);
  const rt = s.runtime({ spawn: viaForkLauncher('--stderr', 'sudo: a partial diagnostic '), host: { exec: async () => ({ stdout: '' }) } });
  const { sessionId } = await start(s, rt);
  assert.equal(sessionId, 'sess-1');
  await rt.idle('ag-scout');
  assert.ok(s.log().some((l) => l.ev === 'prompt-end' && l.text === 'seed hello'));
  const [agyPid] = acpPids(s);
  await rt.stop('ag-scout');
  assert.equal(isAlive(agyPid), false);
  assert.equal(rt.has('ag-scout'), false);
});

/**
 * The review probe that found the release, on the real launch path (no sudo,
 * no spawn mock): a sourced env file leaves a partial line on stderr, and the
 * fake agy forks and exits 0. Before, that hid the stderr marker and the name
 * was released while what agy started still ran. Now the record does not
 * share stderr; the launch is released and owned by its verified record.
 */
test('review probe: a partial diagnostic on stderr no longer loses the launch record, and what agy left in its group is ended before the name is released', async (t) => {
  keepAlive(t);
  const dir = tmp('agy-r2-');
  const agyHome = join(dir, 'agy'), env = join(dir, 'custom-agents.env'), bin = join(dir, 'fake-agy'), pidfile = join(dir, 'pid');
  const stat = (p: number) => readFileSync(`/proc/${p}/stat`, 'utf8').split(') ').at(-1)!.split(' ');
  mkdirSync(agyHome);
  writeFileSync(env, "printf 'env loaded: ' >&2\n");
  // As in the probe, but its child stays in agy's group (a child that leaves
  // it — its own setsid — is not followed; see README).
  writeFileSync(bin, '#!' + process.execPath + '\n' + `
    if (process.argv.includes('--version')) { console.log('fake agy 1.0'); process.exit(0); }
    const c = require('node:child_process').spawn('/bin/sleep', ['20'], {stdio:'ignore'});
    require('node:fs').writeFileSync(${JSON.stringify(pidfile)}, String(c.pid));
    c.unref();
  `, { mode: 0o700 });
  const cfg = testConfig(dir, { agyHome, agentsEnvFile: env, agyBin: bin });
  assert.equal(cfg.agentsUser, undefined);
  const rt = new AgyRuntime({ cfg, registry: {} as any, notifier: {} as any, setupTimeoutMs: 2000, stopTimeoutMs: 100 });
  runtimes.push(rt);
  const entry = { tmuxSession: 'ag-scout', model: 'gemini-4-neon-high', streamName: 'cc-hands', sessionId: 'old-session' } as any;
  let p = 0, startTime = '';
  try {
    const err = await rt.start(entry, { model: entry.model, resume: true, sessionId: entry.sessionId, seed: 'test', streamName: entry.streamName }).then(() => undefined, (e: Error) => e);
    assert.ok(err, 'the stand-in speaks no ACP: start fails');
    assert.doesNotMatch(err.message, /launch record|did not report/, 'but not for want of the launch record');
    p = Number(readFileSync(pidfile, 'utf8'));
    assert.ok(p > 0, 'agy ran: only after its verified record was answered with the go');
    // Start cleanup found what agy left in its group and ended it before releasing the name.
    assert.equal(rt.has('ag-scout'), false);
    assert.equal(isAlive(p) && stat(p)[0] !== 'Z', false, 'the forked child is gone');
  } finally {
    if (!p) { try { p = Number(readFileSync(pidfile, 'utf8')); startTime = stat(p)[19]; } catch { /* none */ } }
    if (p) { try { if (!startTime || stat(p)[19] === startTime) process.kill(p, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('a launch refused before agy (no record, exited on its own, nothing left) is released', async (t) => {
  keepAlive(t);
  const s = setup();
  const rt = s.runtime();
  // cd fails: the launch script exits 97 before writing its record.
  await assert.rejects(rt.start(s.entry, { model: s.entry.model, resume: false, sessionId: '', seed: 'x', workDir: join(s.dir, 'missing'), streamName: s.entry.streamName }),
    /gave no launch record on fd 3 .*so agy was not started/);
  assert.equal(rt.has('ag-scout'), false);
  assert.equal(s.log().filter((l) => l.ev === 'spawn').length, 0, 'agy never ran');
});
