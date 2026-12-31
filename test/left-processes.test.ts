import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { SpawnerActions, type ActionDeps } from '../src/actions.js';
import { parseCommand } from '../src/commands.js';
import { HAND_PROCESSES_JS } from '../src/delete-hand.js';
import { LocalHost, type AgentHost } from '../src/host.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { testConfig, tmp } from './helpers.js';

// Processes that outlive a hand without doing work for it. All are real; only
// which of them the scan looks at is narrowed, as a host may run unrelated
// processes that cannot be read. The search for others in the user namespace
// of a pause process always sees the whole of /proc.

const linux = process.platform === 'linux';
const state = (pid: number, task = pid) => readFileSync(`/proc/${pid}/task/${task}/stat`, 'utf8').split(') ').at(-1)![0];
async function until(what: string, done: () => boolean) {
  for (let i = 0; i < 250; i++) { if (done()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw Error(`timed out: ${what}`);
}

function hand(t: TestContext) {
  const dir = tmp();
  const config = testConfig(dir, { allowedUsers: [1], allowedStreams: ['*'] });
  const registry = new Registry(join(dir, 'registry.json'));
  const entry: BotEntry = {
    suffix: 'scout', personaName: 'Scout', botUserId: 42, botEmail: 'scout-bot@offline', tmuxSession: 'cc-scout',
    handDir: join(config.handsDir, 'cc-scout'), workDir: join(config.projectDir, 'hands', 'cc-scout'),
    streamName: 'hands', streamId: 7, topic: 'home', model: 'claude-opus-5-5', sessionId: 'scout-session',
    spawnedBy: { userId: 1, username: 'Creator' }, spawnedAt: '2026-11-10T00:00:00Z', lastActivity: '2026-11-11T01:02:03Z',
    status: 'reaped', seedFile: 'unused',
  };
  mkdirSync(entry.handDir, { recursive: true }); mkdirSync(entry.workDir!, { recursive: true });
  registry.add(entry);
  const local = new LocalHost();
  const scanned: number[] = [];
  const setup = { hook: '' };
  const host = { exec: (cmd: string, args: string[]) => args[1] !== HAND_PROCESSES_JS ? local.exec(cmd, args) : local.exec(cmd, ['-e',
    `{ const f = require('node:fs'), old = f.readdirSync; let first = true;
      f.readdirSync = (p, ...a) => p === '/proc' && first ? (first = false, ${JSON.stringify(scanned.map(String))}) : old.call(f, p, ...a); ${setup.hook} }\n` + args[1],
    ...args.slice(2)]) } as unknown as AgentHost;
  const actions = new SpawnerActions({ config, registry, host, groupCheck: async () => false,
    tmux: { hasSession: async () => false, otherPaneRoots: async () => [] } } as unknown as ActionDeps);
  const run = async (body: string) => (await actions.run({ body, cmd: parseCommand(body),
    where: { kind: 'stream', streamName: 'hands', streamId: 7, topic: 'home' }, invoker: { kind: 'user', userId: 1, name: 'Creator' } })).content;

  const children: ChildProcess[] = [], strays: number[] = [];
  t.after(async () => {
    for (const pid of strays) try { process.kill(pid); } catch { /* ended */ }
    for (const child of children) if (child.exitCode === null && child.signalCode === null) { const exit = once(child, 'exit'); child.kill('SIGKILL'); await exit; }
    rmSync(dir, { recursive: true, force: true });
  });
  const named = { PATH: process.env.PATH, HAND: join(entry.handDir, 'bridge.json') };
  function start(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
    const child = spawn(cmd, args, { cwd: dir, env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'inherit'], ...opts });
    children.push(child);
    return child;
  }
  /** Live work of the hand, seen by its environment. */
  function live(): number {
    const pid = start('sleep', ['60'], { env: named }).pid!;
    scanned.push(pid);
    return pid;
  }
  async function deleted() {
    assert.match(await run('list stopped'), /1 stopped hand/);
    const preview = await run('delete scout');
    assert.match(preview, /Dry-run/);
    const reply = await run('delete scout confirm');
    assert.match(reply, /Deleted/); assert.equal(existsSync(entry.handDir), false); assert.equal(registry.all().length, 0);
    return { preview, reply };
  }
  async function refused(why: RegExp) {
    assert.match(await run('list stopped'), /No (verified )?stopped hands/);
    for (const command of ['delete scout', 'delete scout confirm']) {
      const reply = await run(command);
      assert.match(reply, why);
      assert.ok(!reply.includes(dir), 'no path of the process in the reply');
    }
    assert.ok(existsSync(entry.handDir)); assert.equal(registry.all().length, 1);
  }
  return { dir, scanned, setup, start, strays, named, live, deleted, refused };
}
const running = (pid: number, why = 'the hand is in its environment') => new RegExp(`STOPPED.*; still running: process ${pid} \\(${why}\\); nothing was changed`);

async function zombie(f: ReturnType<typeof hand>): Promise<number> {
  // The shell becomes a sleep that never collects its child.
  const parent = f.start('sh', ['-c', 'sleep 0 & echo $!; exec sleep 60'], { env: f.named });
  const pid = Number(String((await once(parent.stdout!, 'data'))[0]));
  await until('zombie', () => state(pid) === 'Z');
  assert.throws(() => readFileSync(`/proc/${pid}/environ`), 'a zombie shows no environment');
  f.scanned.push(pid);
  return pid;
}

test('a real zombie does not block the deletion', { skip: !linux }, async (t) => {
  const f = hand(t); const pid = await zombie(f);
  const { reply } = await f.deleted();
  assert.doesNotMatch(reply, /process/); assert.equal(state(pid), 'Z');
});

test('beside a real zombie, a live process of the hand still blocks and is the one named', { skip: !linux }, async (t) => {
  const f = hand(t); await zombie(f);
  await f.refused(running(f.live()));
});

for (const beside of [false, true]) test(`a dead leader with a live thread is live, though the hand is not named${beside ? '; beside live work' : ''}`, { skip: !linux }, async (t) => {
  if (spawnSync('cc', ['--version']).error) return t.skip('requires a C compiler');
  const f = hand(t); const executable = join(f.dir, 'leader-exit');
  const compiled = spawnSync('cc', ['-pthread', new URL('./fixtures/leader-exit.c', import.meta.url).pathname, '-o', executable], { encoding: 'utf8' });
  assert.equal(compiled.status, 0, compiled.stderr);
  const child = f.start(executable, []); const pid = child.pid!;
  const tid = Number(/tid=(\d+)/.exec(String((await once(child.stdout!, 'data'))[0]))![1]);
  await until('dead leader', () => state(pid) === 'Z');
  assert.match(state(pid, tid) ?? '', /^[RSD]$/);
  f.scanned.push(pid);
  await f.refused(beside ? running(f.live()) : new RegExp(`unreadable-process; .*unreadable=1; process ${pid}: (environ|cwd)`));
  assert.match(state(pid, tid) ?? '', /^[RSD]$/);
});

/** The program itself, by the hand's environment, in a user namespace of its own unless told otherwise. */
async function pause(t: TestContext, f: ReturnType<typeof hand>, opts: { own?: boolean; args?: string[]; comm?: string; beside?: string } = {}) {
  const { own = true, args = ['-P'], comm = 'catatonit', beside = '' } = opts;
  if (!existsSync(catatonit)) { t.skip(`requires ${catatonit}`); return; }
  if (own && spawnSync('unshare', ['-U', 'true']).status !== 0) { t.skip('this host permits no user namespace'); return; }
  // The kernel names a process after the file it was started by, here a link.
  const bin = join(f.dir, 'bin'); mkdirSync(bin); symlinkSync(catatonit, join(bin, comm));
  const shell = ['-c', `${beside}\nexec -a catatonit "$0" "$@"`, join(bin, comm), ...args];
  const child = own ? f.start('unshare', ['-U', 'bash', ...shell], { env: f.named }) : f.start('bash', shell, { env: f.named });
  const other = beside ? Number(String((await once(child.stdout!, 'data'))[0])) : 0;
  if (other) f.strays.push(other);
  const pid = child.pid!;
  await until('catatonit', () => readFileSync(`/proc/${pid}/comm`, 'utf8') === comm + '\n');
  assert.equal(readlinkSync(`/proc/${pid}/exe`), catatonit);
  assert.equal(readFileSync(`/proc/${pid}/cmdline`, 'utf8'), ['catatonit', ...args, ''].join('\0'));
  assert.equal(readlinkSync(`/proc/${pid}/ns/user`) !== readlinkSync('/proc/self/ns/user'), own);
  await until('waiting', () => state(pid) === 'S');
  f.scanned.push(pid);
  return { pid, other };
}
const catatonit = '/usr/bin/catatonit';
const unproven = 'possible podman pause process, not proven unused';
// Without the hand's name: only the pause process can tell that it is there.
const sleeper = 'env -i sleep 60 >/dev/null & echo $!';

test('a lone pause process is named as left over, does not block and is not ended', { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f); if (!p) return;
  const { preview, reply } = await f.deleted();
  for (const text of [preview, reply]) {
    assert.match(text, new RegExp(`Left over, not ended: process ${p.pid}, a podman pause process .*; no container was found that uses it\\.`));
  }
  assert.equal(state(p.pid), 'S');
});

test('beside a lone pause process, a live process of the hand still blocks', { skip: !linux }, async (t) => {
  const f = hand(t); if (!await pause(t, f)) return;
  await f.refused(running(f.live()));
});

for (const kind of ['a child', 'another process', 'another process whose namespace link is hidden'] as const) test(`a pause process with ${kind} blocks`, { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f, { beside: kind === 'a child' ? sleeper : `(${sleeper})` }); if (!p) return;
  await until('sleep', () => readFileSync(`/proc/${p.other}/comm`, 'utf8') === 'sleep\n');
  const ppid = Number(readFileSync(`/proc/${p.other}/stat`, 'utf8').split(') ')[1].split(' ')[1]);
  assert.equal(ppid === p.pid, kind === 'a child');
  assert.equal(readlinkSync(`/proc/${p.other}/ns/user`), readlinkSync(`/proc/${p.pid}/ns/user`));
  if (kind.endsWith('hidden')) f.setup.hook = `const link = f.readlinkSync; f.readlinkSync = (p, ...a) => { if (p === '/proc/${p.other}/ns/user') ${denied}; return link.call(f, p, ...a); };`;
  await f.refused(running(p.pid, unproven));
});

test('a pause process in the common user namespace blocks', { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f, { own: false }); if (!p) return;
  await f.refused(running(p.pid, unproven));
});

for (const [what, opts] of [['other arguments', { args: ['-P', '-P'] }], ['another name', { comm: 'other' }]] as const) test(`a catatonit with ${what} is no pause process`, { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f, { ...opts, args: 'args' in opts ? [...opts.args] : undefined }); if (!p) return;
  await f.refused(running(p.pid));
});

// Not every host lets a namespace be nested, so the parent is only reported.
test('a pause process with a child in a different user namespace blocks', { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f); if (!p) return;
  const child = f.start('sleep', ['60']).pid!;
  f.setup.hook = `const read = f.readFileSync; f.readFileSync = (p, ...a) => p === '/proc/${child}/stat'
    ? read.call(f, p, ...a).replace(/\\) (\\S) \\d+/, ') $1 ${p.pid}') : read.call(f, p, ...a);`;
  await f.refused(running(p.pid, unproven));
});

const denied = "throw Object.assign(Error('denied'), {code: 'EACCES'})";
for (const what of ['its namespace', 'its program', 'the map of another process'] as const) test(`a pause process blocks when ${what} cannot be read`, { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f); if (!p) return;
  f.setup.hook = what !== 'the map of another process'
    ? `const link = f.readlinkSync; f.readlinkSync = (p, ...a) => { if (p === '/proc/${p.pid}/${what === 'its program' ? 'exe' : 'ns/user'}') ${denied}; return link.call(f, p, ...a); };`
    : `const link = f.readlinkSync, read = f.readFileSync;
       f.readlinkSync = (p, ...a) => { if (p === '/proc/${process.pid}/ns/user') ${denied}; return link.call(f, p, ...a); };
       f.readFileSync = (p, ...a) => { if (p === '/proc/${process.pid}/uid_map') ${denied}; return read.call(f, p, ...a); };`;
  await f.refused(running(p.pid, unproven));
});

for (const option of ['hidepid=invisible', 'hidepid=2', 'subset=pid']) test(`a pause process blocks when /proc is mounted with ${option}`, { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f); if (!p) return;
  f.setup.hook = `const read = f.readFileSync; f.readFileSync = (p, ...a) => p === '/proc/self/mountinfo'
    ? read.call(f, p, ...a).replace(/^(\\S+ \\S+ \\S+ \\S+ \\/proc .*)$/m, '$1,${option}') : read.call(f, p, ...a);`;
  await f.refused(running(p.pid, unproven));
});

// Bash takes `-P` too and then waits for commands. A user can give it the name
// catatonit, and in a mount namespace also any path, though it stays root's file.
for (const shown of ['', '/somewhere/catatonit', catatonit]) test(`a live writer that calls itself catatonit blocks${shown && `; its program is shown as ${shown}`}`, { skip: !linux }, async (t) => {
  if (spawnSync('unshare', ['-U', 'bash', '-c', 'true']).status !== 0) return t.skip('requires bash and a user namespace');
  const f = hand(t); const bin = join(f.dir, 'bin'); mkdirSync(bin);
  symlinkSync(spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim(), join(bin, 'catatonit'));
  const child = f.start('unshare', ['-U', 'catatonit', '-P'], { env: { ...f.named, PATH: `${bin}:${process.env.PATH}` } });
  const pid = child.pid!, progress = join(path.dirname(f.named.HAND), 'progress');
  child.stdin!.write(`exec 3>'${progress}'; while ! read -t .02 quit; do echo tick >&3; done\n`);
  await until('writer', () => existsSync(progress) && readFileSync(progress, 'utf8') !== '');
  assert.equal(readFileSync(`/proc/${pid}/comm`, 'utf8'), 'catatonit\n');
  assert.equal(readFileSync(`/proc/${pid}/cmdline`, 'utf8'), 'catatonit\0-P\0');
  f.scanned.push(pid);
  if (shown) f.setup.hook = `const link = f.readlinkSync; f.readlinkSync = (p, ...a) => p === '/proc/${pid}/exe' ? '${shown}' : link.call(f, p, ...a);`;
  await f.refused(running(pid, unproven));
  const size = readFileSync(progress).length;
  await until('still writing', () => readFileSync(progress).length > size);
});

for (const [what, change] of [
  ['belongs to another user', 'st.uid = 1000n'], ['can be written by its group', 'st.mode |= 0o20n'],
  ['can be written by all', 'st.mode |= 0o2n'], ['lies on another device', `if (p !== '${catatonit}') st.dev++`], ['is another one at the end', 'if (++reads > 2) st.ino++'],
] as const) test(`a pause process blocks when its program ${what}`, { skip: !linux }, async (t) => {
  const f = hand(t); const p = await pause(t, f); if (!p) return;
  // The installed file reads the same, so only the named property refuses.
  f.setup.hook = `let reads = 0; const stat = f.statSync; f.statSync = (p, ...a) => { const st = stat.call(f, p, ...a);
    if (p === '/proc/${p.pid}/exe' || p === '${catatonit}') { ${change}; } return st; };`;
  await f.refused(running(p.pid, unproven));
});

// What no real process can be made to do at the right moment.
for (const mode of ['ended', 'reaped and its pid reused', 'reused while still dead', 'new thread in the second listing', 'live thread'] as const) test(`dead process snapshot: ${mode}`, () => {
  let output = '', leaderReads = 0, lists = 0;
  const denied = (): never => { throw Object.assign(Error('PRIVATE'), { code: 'EACCES' }); };
  const stat = (st: string, start = 100) => `20 (fixture) ${[st, '1', ...Array(17).fill('0'), start].join(' ')}`;
  runInNewContext(HAND_PROCESSES_JS, {
    require: (n: string) => n !== 'node:fs' ? path : {
      statSync: () => ({ uid: 123 }), readlinkSync: denied,
      readdirSync: (p: string) => p === '/proc' ? ['20']
        : ++lists > 1 && mode === 'new thread in the second listing' ? ['20', '22'] : mode === 'live thread' ? ['20', '21'] : ['20'],
      readFileSync(p: string) {
        if (p === '/proc/20/stat') {
          const later = ++leaderReads > 1;
          return later && mode === 'reaped and its pid reused' ? stat('S', 101) : stat('Z', later && mode === 'reused while still dead' ? 101 : 100);
        }
        if (p === '/proc/20/task/20/stat') return stat('Z');
        if (p.endsWith('/stat')) return stat('S');
        return p.endsWith('/cmdline') ? '' : denied();
      },
    },
    process: { pid: 999, argv: ['node', JSON.stringify([{ handDir: '/hands/target' }])] },
    console: { log: (s: string) => { output = s; } },
  });
  const result = JSON.parse(output);
  if (mode === 'ended') assert.equal(result, false);
  else { assert.equal(result.error, 'unreadable-process'); assert.equal(result.ambiguous, 1); }
  assert.doesNotMatch(output, /PRIVATE/);
});
