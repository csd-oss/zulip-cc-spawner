import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { LocalHost } from '../src/host.js';
import type { Notifier } from '../src/notifier.js';
import { ProgressWatch } from '../src/progress.js';
import { Registry, type BotEntry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { newFailureLog, readFailureLine, readOpenMenu, turnErrorNotice, wakeText } from '../src/turn-error.js';
import { tmp, withHandPanes } from './helpers.js';

type Engine = 'claude' | 'codex';
type Line = Record<string, unknown>;
/** Written by Claude Code 2.1.355 and Codex 0.177.3 against a local provider that failed on purpose. */
const real = JSON.parse(readFileSync(new URL('./fixtures/turn-errors.json', import.meta.url), 'utf8')) as {
  claude: Record<string, Line[]>; codex: Record<string, Line[]>; screens: Record<string, string>;
};

const T0 = Date.parse('2026-12-26T12:00:00.000Z');
const ID = '01a2a381-2753-7943-9a34-be3a96f06586';
const SWEEP = 20_000;
const SPAWNER = 500;
const HAND = 100;
const IDLE = `● Done.\n${'─'.repeat(80)}\n❯ \n${'─'.repeat(80)}\n  ⏵⏵ bypass permissions on (shift+tab to cycle)\n`;

function setup(engine: Engine, stallMs = 300_000) {
  const dir = tmp();
  const registry = new Registry(join(dir, 'r.json'));
  const name = engine === 'codex' ? '[cx-6.2-sol] scout' : '[cc-opus-5-6] scout';
  const entry = {
    suffix: 'scout', personaName: name, botUserId: 100, botEmail: 'b@x', tmuxSession: 'cc-scout', streamName: 'cc-hands', streamId: 7, topic: 'home',
    handDir: '/x', engine, model: engine === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-6', sessionId: ID,
    spawnedAt: new Date(T0 - 3600_000).toISOString(), lastActivity: new Date(T0).toISOString(), status: 'alive', seedFile: '/x/seed',
  } as BotEntry;
  registry.add(entry);
  const s = {
    registry, name, now: T0, screen: IDLE, posts: [] as string[], postFails: false, keys: 0,
    get entry(): BotEntry { return registry.alive()[0]; },
    /** The lines, written now, `apart` ms from one to the next. */
    log: (lines: Line[], apart = 1) => {
      for (const l of lines) appendFileSync(path, `${JSON.stringify({ ...l, timestamp: new Date(s.now += apart).toISOString() })}\n`);
    },
    sweep: async (times = 1) => {
      for (; times > 0; times--) {
        s.now += SWEEP;
        await s.watch.sweep();
      }
    },
    /** The spawner starts anew over the same registry file. */
    restart: () => {
      registry.load();
      s.watch = make();
    },
    revive: () => {
      const { turnErrorsSeen, ...prior } = s.entry;
      registry.update(s.entry, { status: 'reaped' });
      registry.add({ ...prior, spawnedAt: new Date(s.now).toISOString(), status: 'alive' });
    },
    watch: undefined as unknown as ProgressWatch,
  };
  const notifier = { postHome: async (_e: unknown, text: string) => (s.postFails ? undefined : s.posts.push(text)), reply: async () => {}, dm: async () => {} } as Notifier;
  const tmux = withHandPanes({
    capturePane: async () => s.screen, hasSession: async () => true, sendKeys: async () => { s.keys++; }, sendText: async () => { s.keys++; },
  }, registry) as unknown as Tmux;
  const host = new LocalHost();
  const watcher = new TranscriptWatcher(registry, host, tmux, notifier, { agentsHome: dir, projectDir: dir }, () => 'CC Spawner');
  const path = engine === 'claude' ? watcher.transcriptPath(ID) : join(dir, '.codex/sessions/2026/12/26', `rollout-2026-12-26T11-00-00-${ID}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '');
  const make = () => new ProgressWatch({ registry, host, tmux, notifier, watcher, agentsHome: dir, stallMs, spawnerId: () => SPAWNER, now: () => s.now });
  s.watch = make();
  return s;
}

const say = (reason: string, next: string) => `⚠️ **scout** stopped on a model error: \`${reason}\`. ${next}`;
const REFUSED = 'The same request will likely be refused again, mention it with a different one.';
const GO_ON = 'Mention it to continue.';
/** An error of each engine that says nothing but that it failed, and a turn that went well. */
const FAILED = { claude: real.claude.invalid, codex: real.codex.overloaded };
const FINE = { claude: real.claude.recovered, codex: real.codex.recovered };
/** As FAILED or FINE, for a later prompt. */
const later = (lines: Line[], promptId: string) => lines.map((l) => (l.type === 'user' ? { ...l, promptId } : l));

const NOTICES: Record<Engine, Record<string, [reason: string, next: string]>> = {
  codex: {
    refused: ['This request has been flagged for possible cybersecurity risk', REFUSED],
    bio: ['This content was flagged for possible biological risk', REFUSED],
    limit: ['You’ve hit your usage limit',
      'The limit resets at <time:2026-12-26T18:58:13Z>, mention it after that.'],
    limitNoTime: ['Quota exceeded. Check your plan and billing details', 'It is not known when the limit resets, mention it once it has.'],
    overloaded: ['Selected model is at capacity. Please try a different model', GO_ON],
    manyRequests: ['exceeded retry limit, last status: 429 Too Many Requests', GO_ON],
    login: ['http_connection_failed: unexpected status 401 Unauthorized: Incorrect API key…', GO_ON],
    invalid: ['Unsupported parameter: foo', GO_ON],
    disconnected: ['stream disconnected before completion: error sending request', GO_ON],
    context: ["Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying", GO_ON],
  },
  claude: {
    invalid: ['API Error: 400 messages.1.content.0: something is wrong', GO_ON],
    login: ['authentication_failed: Invalid API key…', GO_ON],
    noCredit: ['Credit balance is too low', GO_ON],
    cutMidway: ['API Error: Server error mid-response. The response above may be incomplete', GO_ON],
    maxOutput: ["max_output_tokens: API Error: Claude's response exceeded the 128000 output token…", GO_ON],
    overloaded: ['API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary. Try again in a moment…', GO_ON],
    tooLong: ['invalid_request: Prompt is too long · the request is ~250000 tokens…', GO_ON],
  },
};

for (const engine of ['claude', 'codex'] as const) {
  test(`${engine}: a turn that ends on an error is told of once, with the provider's reason`, async () => {
    for (const [what, [reason, next]] of Object.entries(NOTICES[engine])) {
      const s = setup(engine);
      await s.sweep();
      s.log(real[engine][what]);
      await s.sweep(5);
      assert.deepEqual(s.posts, [say(reason, next)], what);
      assert.equal(s.keys, 0);
    }
  });

  test(`${engine}: turns that recovered, went well or were interrupted post nothing`, async () => {
    const quiet: Record<string, Line[]> = engine === 'claude'
      ? { recovered: real.claude.recovered, compacted: real.claude.compacted,
        interrupted: [real.claude.invalid[0], { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }],
        'a subagent\'s error': real.claude.invalid.map((l) => ({ ...l, isSidechain: true })),
        'gone on after the error': [...real.claude.invalid, ...real.claude.recovered.slice(1)] }
      : { recovered: real.codex.recovered, interrupted: real.codex.interrupted };
    for (const [what, lines] of Object.entries(quiet)) {
      const s = setup(engine);
      await s.sweep();
      s.log(lines);
      await s.sweep(5);
      assert.deepEqual(s.posts, [], what);
    }
  });

  test(`${engine}: each failed turn has its notice, also when another turn follows at once`, async () => {
    const s = setup(engine);
    await s.sweep();
    s.log([...FAILED[engine], ...later(FAILED[engine], 'p2'), ...later(FINE[engine], 'p3')]);
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
    for (const post of s.posts) assert.match(post, /`\. It has started another turn since\.\n\n\*For people\. scout doesn't need to reply\.\*$/, 'the hand may be at work when it reads this');
    s.log(later(FAILED[engine], 'p4'));
    await s.sweep(3);
    assert.equal(s.posts.length, 3);
  });

  test(`${engine}: neither a restart, a rename nor a revival repeats it, and what was in the log before is left`, async () => {
    const s = setup(engine);
    s.log(FAILED[engine]);
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.deepEqual(s.posts, [], 'in the log when the watch began');
    s.log(later(FAILED[engine], 'p2'));
    await s.sweep();
    assert.equal(s.posts.length, 1);
    s.restart();
    await s.sweep(3);
    s.registry.update(s.entry, { personaName: `${s.name}-2`, friendlyName: 'pathfinder' });
    await s.sweep(3);
    s.restart();
    s.now += 1000;
    s.revive();
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
    s.log(later(FAILED[engine], 'p3'));
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
  });

  test(`${engine}: the first turn of a new hand counts; after a time without the spawner only the last one does`, async () => {
    const s = setup(engine);
    s.revive();
    s.log(FAILED[engine]);
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
    s.log([...later(FAILED[engine], 'p2'), ...later(FINE[engine], 'p3')]);
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.equal(s.posts.length, 1, 'went on since');
    s.log(later(FAILED[engine], 'p4'));
    s.now += 1000;
    s.restart();
    await s.sweep(3);
    assert.equal(s.posts.length, 2);
  });

  test(`${engine}: a stopped hand gets none; a failed post is tried again; no stall notice, still this one`, async () => {
    const stopped = setup(engine);
    await stopped.sweep();
    stopped.log(FAILED[engine]);
    stopped.registry.update(stopped.entry, { status: 'reaped' });
    await stopped.sweep(3);
    assert.deepEqual(stopped.posts, []);
    const s = setup(engine, 0);
    await s.sweep();
    s.log(FAILED[engine]);
    s.postFails = true;
    await s.sweep(2);
    s.postFails = false;
    await s.sweep(3);
    assert.equal(s.posts.length, 1);
  });
}

test('claude: an error right before the look waits for the next one', async () => {
  const s = setup('claude');
  await s.sweep();
  s.log(real.claude.invalid);
  await s.watch.sweep();
  assert.deepEqual(s.posts, []);
  await s.sweep();
  assert.equal(s.posts.length, 1);
});

test('claude: a limit names its reset and whether the hand goes on by itself; its next turn is another one', async () => {
  const s = setup('claude');
  await s.sweep();
  const on = real.claude.limit.findIndex((l) => l.type === 'system');
  s.log(real.claude.limit.slice(0, on + 1));
  await s.sweep(2);
  const reason = "You've hit your 5-hour limit · resets 4:55pm (UTC)";
  assert.deepEqual(s.posts, [say(reason, 'The limit resets at <time:2026-12-26T16:55:42Z>, it continues by itself then.')]);
  s.log(real.claude.limit.slice(on + 1));
  await s.sweep(2);
  assert.equal(s.posts.length, 1);
  const manual = setup('claude');
  await manual.sweep();
  manual.log(real.claude.limit.slice(0, on));
  await manual.sweep();
  assert.deepEqual(manual.posts, [say(reason, 'The limit resets at <time:2026-12-26T16:55:42Z>, mention it after that.')]);
});

test('claude: a refusal is told by its stop reason, long text is cut', async () => {
  const s = setup('claude');
  await s.sweep();
  s.log(real.claude.refused);
  await s.sweep();
  assert.equal(s.posts.length, 1);
  assert.match(s.posts[0], /^⚠️ \*\*scout\*\* stopped on a model error: `API Error: Opus 4\.8's safeguards flagged this message[^`…]*…`\. The same request will likely be refused again/);
});

test('a menu left on the screen is named, with the command that answers it', async () => {
  const c = setup('codex');
  await c.sweep();
  c.log(real.codex.paused);
  c.screen = real.screens.codexPaused;
  await c.sweep(2);
  assert.deepEqual(c.posts, [`${say('This request was blocked due to a misalignment policy violation', REFUSED)}
A menu is open on its screen (“Chat paused as a precaution”). A mention closes it, or pick an option:
- \`press scout 1\`: Review findings
- \`press scout 2\`: Agent command center
- \`press scout 3\`: New chat (mentions no longer reach it then)
- \`press scout 4\`: Resume another chat (mentions no longer reach it then)`]);
  const l = setup('claude');
  await l.sweep();
  l.log(real.claude.limit.slice(0, 2));
  l.screen = real.screens.claudeLimit;
  await l.sweep(2);
  assert.equal(l.posts.length, 1);
  assert.match(l.posts[0], /The limit resets at <time:[^>]+>, mention it after that\.\nA menu is open on its screen \(“What do you want to do\?”\)\. Pick an option first:\n- `press scout 1`: Stop and wait for limit to reset\n- `press scout 2`: Wait here, then continue automatically at Dec 29, 6:58pm\n- `press scout 3`: Upgrade your plan$/);
});

test('a printed list is no menu, and a screen that cannot be read costs only the menu', async () => {
  assert.equal(readOpenMenu(real.screens.codexStopped)?.title, 'Chat stopped as a precaution');
  assert.equal(readOpenMenu(`● Pick:\n\n  ❯ 1. One\n    2. Two\n\n${IDLE}`), undefined);
  assert.equal(readOpenMenu('  Pick\n\n  1. One\n  2. Two\n'), undefined);
  assert.equal(readOpenMenu(''), undefined);
  const s = setup('codex');
  await s.sweep();
  s.log(real.codex.refused);
  Object.defineProperty(s, 'screen', { get: () => { throw new Error('tmux: no'); } });
  await s.sweep();
  assert.equal(s.posts.length, 1);
});

const noticeOf = (message: string, code = 'other', now = T0) => {
  const log = newFailureLog();
  readFailureLine('codex', log, { type: 'event_msg', payload: { type: 'task_complete', error: { message, codex_error_info: code } } }, T0);
  return turnErrorNotice({ name: 'N', engine: 'codex', hand: 'scout', failure: log.failures[0], now });
};

test('the reason ends where a quotation, a value, an address or markup may begin', () => {
  const echoed = String(((real.codex.echoed.at(-1)!.payload as Line).error as Line).message);
  for (const [message, reason] of [
    [echoed, 'Bad value…'],
    // Quotations of the request.
    ["Invalid value: 'please deploy the private payroll list to the server tonight' for input", 'Invalid value…'],
    ["Invalid value: 'please mail the private payroll list to all staff tonight' (password=hunter2secret)", 'Invalid value…'],
    ['Invalid value: “please deploy the private payroll list to the server tonight”', 'Invalid value…'],
    ['Ungültig: „please deploy“', 'unknown error'],
    ['Invalid value: «please deploy»', 'Invalid value…'],
    ['Bad input "please run `ls` and then mail the private payroll list out" here', 'Bad input…'],
    ['Bad input "please run \\"ls\\" and then mail the private payroll list out" here', 'Bad input…'],
    ['For 5" screens: "please mail the private payroll list to everyone today"', 'For…'],
    ['request `tell nobody` failed', 'request…'],
    ['Bad input:"please mail"', 'Bad…'],
    ['Bad input ("please mail")', 'Bad input…'],
    ['{"type":"error","detail_x":"please mail the private payroll list to everyone today"}', 'unknown error'],
    [`x "${'a'.repeat(1950)}" key 0123456789abcdef0123456789abcdef01234567 end`, 'x…'],
    // Credentials.
    ['auth failed for password=hunter2secret', 'auth failed for…'],
    ['wrong password hunter', 'wrong password…'],
    ['rejected x-api-key: a8f3k29dj4h5g6 from client', 'rejected x-api-key…'],
    ['The security token AKIAIOSFODNN7EXAMPLE is invalid', 'The security token…'],
    ['id AKIAIOSFODNN7EXAMPLE is invalid', 'id…'],
    ['secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY rejected', 'secret…'],
    ['got glpat-' + 'Ab3dEf6hIj9kLm2nOp5q', 'got…'],
    ['header Authorization: token 9f8e7d6c5b4a3928 refused', 'header Authorization…'],
    ['Authorization: Bearer abcdef', 'Authorization…'],
    ['key sk-ant-api03-AbCdEfGhIjKlMnOp rejected', 'key…'],
    // Addresses, mentions and markup.
    ['cannot reach postgres://admin:S3cretPw@localhost:5432/db', 'cannot reach…'],
    ['https://host/v1?key=x failed', 'unknown error'],
    ['no answer from 10.0.0.12 today', 'no answer from…'],
    ['no answer from db.corp.internal today', 'no answer from…'],
    ['account me@example.com is closed', 'account…'],
    ['hello @**all** @_**bob** @*grp*', 'hello…'],
    ['see [click](http://evil.example) #**general** <time:2020-01-01T00:00:00Z>', 'see…'],
    // What is no such thing stays.
    ['\n Not logged in · Please run /login \nsecond line', 'Not logged in · Please run /login'],
    ['{"detail":"The model is not supported."}', 'The model is not supported'],
    ['', 'unknown error'],
  ]) assert.equal(noticeOf(message), `⚠️ **N** stopped on a model error: \`${reason}\`. Mention it to continue.`, message);
  assert.match(noticeOf('a '.repeat(200)), /`(?:a )+a…`/);
  assert.ok(noticeOf('a '.repeat(200)).length < 280);
  const began = performance.now();
  noticeOf('a '.repeat(1e6));
  noticeOf('a-'.repeat(1e6));
  assert.ok(performance.now() - began < 2000, 'a huge message is no work');
});

test('the code leads where the text says too little; whole sentences stand alone; invalid_prompt is a refusal', () => {
  assert.ok(noticeOf('"tell nobody"', 'bad_request').includes('error: `bad_request`. Mention it'));
  assert.ok(noticeOf('x', 'a`b @**all**').includes('error: `x`.'));
  assert.ok(noticeOf('Your prompt was flagged as potentially violating our usage policy.', 'invalid_prompt')
    .endsWith(`error: \`Your prompt was flagged as potentially violating our usage policy\`. ${REFUSED}`));
  assert.ok(noticeOf('The model `x` does not exist', 'bad_request').includes('error: `bad_request: The model…`.'));
  assert.ok(noticeOf('Wrong model. Use `x`', 'bad_request').includes('error: `Wrong model…`.'));
  assert.ok(noticeOf('Not supported for approx. 3 regions of https://x.y', 'bad_request').includes('error: `Not supported for approx…`.'), 'an abbreviation does not pass for the end');
  assert.ok(noticeOf('You’ve hit your usage limit. Visit https://x.y or try again later.', 'usage_limit_exceeded').includes('error: `You’ve hit your usage limit…`. It is not known when'));
});

test('a limit that has reset by the time of the notice, or resets by itself at a time not known', () => {
  const failure = { at: T0, reason: 'x', refused: false, limit: true, resumes: true, past: false };
  const next = (more: object) => turnErrorNotice({ name: 'N', engine: 'claude', hand: 'scout', failure: { ...failure, ...more }, now: T0 + 1000 }).split('`. ')[1];
  assert.equal(next({ resetsAt: T0 }), 'The limit has reset, mention it to continue.');
  assert.equal(next({}), 'It continues by itself once the limit resets.');
});

test('a notice that comes late says when the turn ended', async () => {
  assert.doesNotMatch(noticeOf('x', 'other', T0 + 60_000), /<time:/);
  for (const why of ['restart', 'outage']) {
    const s = setup('codex');
    await s.sweep();
    s.log(real.codex.overloaded);
    const at = new Date(s.now).toISOString().slice(0, 19);
    if (why === 'outage') {
      s.postFails = true;
      await s.sweep(2);
      s.postFails = false;
    }
    s.now += 3600_000;
    if (why === 'restart') s.restart();
    await s.sweep(2);
    assert.deepEqual(s.posts, [`⚠️ **scout** stopped on a model error at <time:${at}Z>: \`${NOTICES.codex.overloaded[0]}\`. ${GO_ON}`], why);
  }
});

// ── who is mentioned ──

const channel = (userId: number, text = 'do it', tags = 'chat:mention', id = '23306') =>
  `<channel source="plugin:mcpl-bridge:mcpl" server="zulip" message_id="${id}" author="Ada (x)" author_id="${userId}" tags="${tags}" ts="2026-12-25T10:00:00.000Z">\n${text}\n</channel>`;
const wake = (userId: number, content = 'do it') => wakeText({ name: 'Ada (x)', userId, stream: 'cc-hands', topic: 'home', content });
let prompts = 0;
/** `lines` as the turn that these messages started. */
function asked(engine: Engine, lines: Line[], ...texts: string[]): Line[] {
  if (engine === 'claude') {
    return later(lines, `asked-${prompts++}`).map((l) => (l.type === 'user' ? { ...l, message: { role: 'user', content: texts.join('\n') } } : l));
  }
  return [lines[0], ...texts.map((text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })), ...lines.slice(1)];
}
const from = (engine: Engine, userId: number) => (engine === 'claude' ? channel(userId) : wake(userId));
const DONT_WAIT = "if you still need an answer, don't just wait: it does not go on by itself.";
const OTHER_MODEL = '- mention me with `model scout <model>`: try another model, the conversation is kept';
const TELL = "If you can't come back by yourself, tell whoever gave you the job.";
const retryLater = (when: string) => `it failed again. Don't retry now. ${when}, if you still have no answer, mention it once more. For up to an hour I won't mention you again, even for a new request.\n${TELL}`;
const LEAVE_IT = retryLater('In an hour');
const mentioned = (post: string) => [...post.matchAll(/@\*\*\|(\d+)\*\*/g)].map((m) => Number(m[1]));
const spawnedBy = { userId: 1, username: 'Tester' };

for (const engine of ['claude', 'codex'] as const) {
  const failed = (userId: number) => asked(engine, FAILED[engine], from(engine, userId));
  const fine = (userId: number) => asked(engine, FINE[engine], from(engine, userId));

  test(`${engine}: the notice mentions who asked, or else who spawned the hand; never the hand or the spawner`, async () => {
    const [reason] = NOTICES[engine][engine === 'claude' ? 'invalid' : 'overloaded'];
    for (const [lines, who] of [[failed(9), 9], [FAILED[engine], 1], [failed(HAND), 1], [failed(SPAWNER), 1]] as const) {
      const s = setup(engine);
      s.registry.update(s.entry, { spawnedBy });
      await s.sweep();
      s.log([...lines]);
      await s.sweep(3);
      assert.deepEqual(s.posts, [`${say(reason, GO_ON)}\n@**|${who}**, ${DONT_WAIT}\n${OTHER_MODEL}`]);
    }
    const nobody = setup(engine);
    await nobody.sweep();
    nobody.log(failed(HAND));
    await nobody.sweep(3);
    assert.deepEqual(nobody.posts, [say(reason, GO_ON)]);
  });

  test(`${engine}: a turn that nobody's message started still mentions who wrote before; a new message replaces nobody`, async () => {
    const s = setup(engine);
    await s.sweep();
    s.log([...fine(9), ...later(FAILED[engine], `own-${engine}`)]);
    await s.sweep(2);
    s.log([...fine(9), ...failed(8)]);
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[9], [8, 9]]);
  });

  test(`${engine}: who answers each notice is mentioned twice an hour and no more, also when a turn ends well in between`, async () => {
    const s = setup(engine);
    await s.sweep();
    for (let i = 0; i < 6; i++) {
      s.log(failed(9));
      await s.sweep(2);
      if (i === 3) s.restart();
    }
    assert.deepEqual(s.posts.map(mentioned), [[9], [9], [], [], [], []]);
    const [reason] = NOTICES[engine][engine === 'claude' ? 'invalid' : 'overloaded'];
    assert.equal(s.posts[1], `⚠️ **scout** stopped on a model error: \`${reason}\`.\n@**|9**, ${LEAVE_IT}\n${OTHER_MODEL}`);
    s.log(failed(8));
    await s.sweep(2);
    assert.deepEqual(mentioned(s.posts[6]), [8], 'someone else');
    s.log(fine(8));
    await s.sweep(2);
    s.log(failed(9));
    await s.sweep(2);
    assert.deepEqual(mentioned(s.posts[7]), [8], 'a turn that ended well does not begin the hour anew');
    s.now += 3600_000;
    s.log(failed(9));
    await s.sweep(2);
    assert.ok(s.posts[8].includes(`@**|8** @**|9**, ${DONT_WAIT}`), 'an hour later');
    assert.deepEqual(Object.values(s.entry.turns!.mentioned!).map((at) => at.length), [1, 1], 'older ones are dropped');
  });

  test(`${engine}: one mention per failure over a restart, a revival and a post that failed`, async () => {
    const s = setup(engine);
    await s.sweep();
    s.log(failed(9));
    s.postFails = true;
    await s.sweep(3);
    s.postFails = false;
    await s.sweep(2);
    s.restart();
    await s.sweep(3);
    s.now += 1000;
    s.revive();
    await s.sweep(3);
    assert.deepEqual(s.posts.map(mentioned), [[9]]);
    assert.ok(s.posts[0].includes(DONT_WAIT), 'the posts that failed do not count');
    s.log(failed(9));
    await s.sweep(2);
    assert.ok(s.posts[1].includes(LEAVE_IT), 'a revival is no turn that ended well');
  });

  test(`${engine}: with another turn begun, only who asked is mentioned, and the hand need not reply`, async () => {
    const s = setup(engine);
    s.registry.update(s.entry, { spawnedBy });
    await s.sweep();
    s.log([...FAILED[engine], ...failed(9), ...fine(8)]);
    await s.sweep(3);
    assert.deepEqual(s.posts.map(mentioned), [[], [9]]);
    assert.match(s.posts[0], /\*For people\. scout doesn't need to reply\.\*$/);
    assert.match(s.posts[1], /`\. It has started another turn since\.\n@\*\*\|9\*\*, if your message has no answer yet, mention it again\.\n\n\*scout doesn't need to reply\.\*$/);
  });

  test(`${engine}: a hand from before the update: nothing told again, its error is in its record, the next one mentions`, async () => {
    const s = setup(engine);
    s.registry.update(s.entry, { spawnedBy, turnErrorsSeen: new Date(T0 + 3600_000).toISOString() });
    s.log(fine(9));
    s.log(failed(9));
    s.now += 3600_000;
    s.restart();
    await s.sweep(3);
    assert.deepEqual(s.posts, []);
    assert.ok(s.entry.turns!.error);
    assert.deepEqual(s.entry.turns!.models, {}, 'which model that was is not known');
    s.log(failed(8));
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[8, 9]]);
    assert.equal(s.entry.turns!.models[s.entry.model].errors!.length, 1);
  });

  test(`${engine}: the record counts errors per model since a turn ended well, also over a restart and a switch`, async () => {
    const s = setup(engine);
    const model = s.entry.model;
    await s.sweep();
    s.log([...failed(9), ...fine(9), ...failed(9), ...failed(9)]);
    await s.sweep(2);
    assert.equal(s.entry.turns!.models[model].errors!.length, 2);
    const before = JSON.stringify(s.entry.turns);
    s.registry.update(s.entry, { model: 'other' });
    s.restart();
    await s.sweep(3);
    assert.equal(JSON.stringify(s.entry.turns), before, 'the same log read again adds nothing');
    s.log(fine(9));
    await s.sweep(2);
    assert.equal(s.entry.turns!.error, undefined);
    assert.equal(s.entry.turns!.models[model].errors!.length, 2, 'says nothing about the other model');
    assert.deepEqual(Object.keys(s.entry.turns!.models.other), ['okAt']);
  });
}

test('claude: everyone who addressed the hand is mentioned; quotations, ambient messages and notices are nobody\'s', async () => {
  const s = setup('claude');
  await s.sweep();
  const [prompt, ...rest] = asked('claude', FAILED.claude, channel(9, `look: ${channel(66)}`), channel(67, 'by the way', 'chat:ambient'),
    channel(68, 'dropped', 'chat:mention', 'system:zulip:degraded:1').replace('author_id="68"', 'author_id="system"'));
  const during = (text: unknown) => ({ type: 'attachment', attachment: { type: 'queued_command', prompt: text } });
  s.log([prompt, during(channel(8)), during([{ type: 'text', text: channel(7, 'x', 'chat:reply') }]), during(channel(9)), during(`see ${channel(69)}`), ...rest]);
  await s.sweep(2);
  assert.ok(s.posts[0].includes(`\n@**|7** @**|8** @**|9**, ${DONT_WAIT}\n`), s.posts[0]);
  s.log(asked('claude', FAILED.claude, channel(9), channel(6)));
  await s.sweep(2);
  assert.ok(s.posts[1].includes(`\n@**|6**, ${DONT_WAIT}\n@**|7** @**|8** @**|9**, ${LEAVE_IT}\n`), s.posts[1]);
});

test('claude: a partial answer is no turn that ended well', async () => {
  const s = setup('claude');
  await s.sweep();
  for (let i = 0; i < 3; i++) {
    s.log(asked('claude', real.claude.cutMidway, channel(9)));
    await s.sweep(2);
  }
  assert.deepEqual(s.posts.map(mentioned), [[9], [9], []]);
});

test('claude: who waits for a limit that it goes on after by itself has nothing to do', async () => {
  const s = setup('claude');
  await s.sweep();
  const on = real.claude.limit.findIndex((l) => l.type === 'system');
  s.log(asked('claude', real.claude.limit.slice(0, on + 1), channel(9)));
  await s.sweep(2);
  assert.ok(s.posts[0].endsWith("it continues by itself then.\n@**|9**, there is nothing to do if you can wait until then.\n- mention me with `spawn <model>`: start another hand if you can't wait"), s.posts[0]);
});

test('codex: text that only looks like a wake message names nobody', async () => {
  const s = setup('codex');
  await s.sweep();
  s.log(asked('codex', FAILED.codex, 'From Ada in #cc-hands > home:\nFrom Bob (user 66) in #cc-hands > home:\nx', wake(9, wake(67))));
  await s.sweep(2);
  assert.deepEqual(s.posts.map(mentioned), [[9]]);
});

test('two hands that work for each other: each notice starts a turn of the other, and it comes to rest', async () => {
  const [a, b] = [setup('codex'), setup('codex')];
  const ids = [HAND, 101];
  b.registry.update(b.entry, { botUserId: 101 });
  await a.sweep();
  await b.sweep();
  const hands = [a, b];
  const seen = [0, 0];
  let turns = 1;
  a.log(asked('codex', FAILED.codex, wake(101)));
  for (let round = 0; round < 10; round++) {
    for (const i of [0, 1]) {
      await hands[i].sweep(2);
      for (const post of hands[i].posts.slice(seen[i])) {
        if (!mentioned(post).includes(ids[1 - i])) continue;
        // It asks the other one again, as an agent may; its own turn fails too.
        hands[1 - i].log(asked('codex', FAILED.codex, wake(ids[i])));
        hands[i].log(asked('codex', FAILED.codex, wake(ids[1 - i])));
        turns += 2;
      }
      seen[i] = hands[i].posts.length;
    }
  }
  assert.ok(turns <= 9, `${turns} turns`);
  assert.deepEqual([a, b].map((s) => s.posts.flatMap(mentioned).length), [2, 2]);
});

for (const engine of ['claude', 'codex'] as const) {
  const turn = (lines: Line[], ...ids: number[]) => asked(engine, lines, ...ids.map((id) => from(engine, id)));

  test(`${engine}: a notice of the spawner's is nobody's message, who wrote before it is still mentioned`, async () => {
    const s = setup(engine);
    s.registry.update(s.entry, { spawnedBy });
    await s.sweep();
    s.log([...turn(FINE[engine], 9), ...turn(FAILED[engine], SPAWNER)]);
    await s.sweep(2);
    s.log([...turn(FINE[engine], 9), ...turn(FAILED[engine], SPAWNER, 8)]);
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[9], [8, 9]]);
  });

  test(`${engine}: nobody displaces who gave the job, whether a person, an agent or a hand wrote since or gave it`, async () => {
    for (const [what, turns, who] of [
      ['a helper answers', [[9], [101]], [9, 101]],
      ['two helpers, one after the other', [[9], [101], [102]], [9, 101, 102]],
      ['two gave the job', [[9, 8], [101]], [8, 9, 101]],
      ['a hand gave the job, another one helps', [[102], [101]], [101, 102]],
      ['a person or an agent helps', [[9], [80]], [9, 80]],
      ['someone wrote: not who spawned it', [[101]], [101]],
      ['a notice about the helper after its answer', [[9], [101], [SPAWNER]], [9, 101]],
    ] as [string, number[][], number[]][]) {
      const s = setup(engine);
      for (const id of [101, 102]) s.registry.add({ ...s.entry, botUserId: id, suffix: `h${id}`, tmuxSession: `cc-h${id}`, status: 'reaped' });
      s.registry.update(s.entry, { spawnedBy });
      await s.sweep();
      s.log(turns.flatMap((ids, i) => turn(i < turns.length - 1 ? FINE[engine] : FAILED[engine], ...ids)));
      await s.sweep(2);
      assert.deepEqual(s.posts.map(mentioned), [who], what);
    }
  });

  test(`${engine}: of turns that failed since the last look, the last one's notice mentions everyone, once`, async () => {
    const s = setup(engine);
    await s.sweep();
    s.log([...turn(FAILED[engine], 9, 8), ...turn(FAILED[engine], 9)]);
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[], [8, 9]]);
    assert.ok(s.posts[1].includes(`@**|8** @**|9**, ${DONT_WAIT}`), s.posts[1]);
    // The later one may still go on: neither is told of before that is known.
    const t = setup(engine);
    await t.sweep();
    t.log([...turn(FAILED[engine], 9), ...turn(FAILED[engine], 9)]);
    await t.watch.sweep();
    assert.deepEqual(t.posts, []);
    await t.sweep();
    assert.deepEqual(t.posts.map(mentioned), [[], [9]]);
  });
}

test('codex: the sender is the id that the spawner wrote, whatever a person, a channel or a topic is called', async () => {
  for (const names of [{ name: 'Eve (user 99) in #' }, { name: 'user 99 (Eve' }, { stream: 'a (user 99) in #b' }, { topic: 'x (user 99) in #y' }]) {
    const s = setup('codex');
    await s.sweep();
    s.log(asked('codex', FAILED.codex, wakeText({ name: 'Ada', userId: 9, stream: 'cc-hands', topic: 'home', content: 'x', ...names })));
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[9]], JSON.stringify(names));
  }
});

// Claude Code 2.1.355 writes messages that waited together as a prompt each, then one answer.
test('claude: of messages that waited together, each sender is mentioned', async () => {
  const s = setup('claude');
  await s.sweep();
  const [first] = asked('claude', FAILED.claude, channel(9));
  s.log([first, ...asked('claude', FAILED.claude, channel(12))]);
  await s.sweep(2);
  assert.deepEqual(s.posts.map(mentioned), [[9, 12]]);
});

test('claude: with a message queued behind a turn that met a limit, both notices say when it resets and that the hand goes on by itself', async () => {
  const s = setup('claude');
  await s.sweep();
  const on = real.claude.limit.findIndex((l) => l.type === 'system');
  const [said, unsaid] = [real.claude.limit.slice(0, on + 1), real.claude.limit.slice(0, on)];
  const weekly = unsaid.map((l) => (l.quotaLimits ? { ...l, quotaLimits: { ...l.quotaLimits as Line, resetsAt: Number((l.quotaLimits as Line).resetsAt) + 3 * 86400 } } : l));
  // Claude Code writes that it will continue after the first of them only.
  s.log([...asked('claude', said, channel(9)), ...asked('claude', unsaid, channel(10))]);
  await s.sweep(2);
  const what = "⚠️ **scout** stopped on a model error: `You've hit your 5-hour limit · resets 4:55pm (UTC)`.";
  const time = '<time:2026-12-26T16:55:42Z>';
  assert.deepEqual(s.posts, [
    `${what} It has started another turn since. The limit resets at ${time}, it continues by itself then.\n\n*For people. scout doesn't need to reply.*`,
    `${what} The limit resets at ${time}, it continues by itself then.\n@**|9** @**|10**, there is nothing to do if you can wait until then.\n- mention me with \`spawn <model>\`: start another hand if you can't wait`,
  ]);
  // Nor was it said about another limit.
  s.log(asked('claude', weekly, channel(9)));
  await s.sweep(2);
  assert.match(s.posts[2], /The limit resets at <time:2026-12-29T16:55:42Z>, mention it after that\./);
  // Once it has worked again, that no longer holds unless it is said anew.
  s.now += 3600_000;
  s.log([...asked('claude', FINE.claude, channel(9)), ...asked('claude', unsaid, channel(9))]);
  await s.sweep(2);
  assert.ok(s.posts[3].includes(`at ${time}, mention it after that.\n@**|9** @**|10**, ${DONT_WAIT}\n${TELL}\n${OTHER_MODEL}`), s.posts[3]);
  s.log(asked('claude', unsaid, channel(9)));
  await s.sweep(2);
  assert.ok(s.posts[4].includes(`at ${time}, mention it after that.\n@**|9** @**|10**, ${retryLater(`After ${time}`)}\n`), s.posts[4]);
});

test('what is advised fits the error, also to who was told before and with another turn begun', () => {
  const notice = (more: object, again = false) => turnErrorNotice({ name: 'N', engine: 'agy', hand: 'scout', now: T0 + 1000, mentions: [{ userId: 9, again }],
    failure: { at: T0, reason: 'x', refused: false, limit: false, resumes: false, past: false, ...more } }).split('`x`.')[1];
  assert.match(notice({ limit: true, resetsAt: T0 }, true), /^ The limit has reset, mention it to continue\.\n@\*\*\|9\*\*, if you still need an answer, don't just wait/, 'a try is worth it now');
  assert.match(notice({ refused: true }, true), /In an hour, .* mention it once more with a different request\. For up to an hour .*\n/);
  assert.match(notice({ login: true }), /^ It has to be logged in again: tell an operator, and mention it once that is done\.\n[^\n]+\nIf you can't come back by yourself, tell whoever gave you the job\.\n/);
  assert.match(notice({ limit: true, past: true }), /since\. It is not known when the limit resets, mention it once it has\.\n@\*\*\|9\*\*, if your message has no answer by then, mention it again\.\nIf you can't come back by yourself, /);
  assert.match(notice({ limit: true, resetsAt: T0, past: true }), /since\. The limit has reset, mention it to continue\.\n@\*\*\|9\*\*, if your message has no answer yet, mention it again\.\n/);
  assert.match(notice({ refused: true, past: true }), /mention it with a different one\.\n@\*\*\|9\*\*, if your message has no answer yet, mention it again with a different request\.\n/);
});

// ── the rule, over days, restarts and long logs ──

const HOUR = 3600_000;
const filler = (engine: Engine): Line => (engine === 'claude'
  ? { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'x'.repeat(500_000) }] } }
  : { type: 'response_item', payload: { type: 'function_call_output', call_id: 'x', output: 'x'.repeat(500_000) } });

for (const engine of ['claude', 'codex'] as const) {
  const turn = (lines: Line[], ...ids: number[]) => asked(engine, lines, ...ids.map((id) => from(engine, id)));

  test(`${engine}: who had an answer more than 12 hours ago is left out; who has had none is not, however long ago`, async () => {
    for (const [what, first, hours, who] of [
      ['answered', FINE[engine], 72, [101]],
      ['answered, the job may still go on', FINE[engine], 11, [9, 101]],
      ['failed', FAILED[engine], 72, [9, 101]],
      ['interrupted', real[engine][engine === 'claude' ? 'invalid' : 'interrupted'].slice(0, engine === 'claude' ? 1 : 2), 72, [9, 101]],
    ] as const) {
      const s = setup(engine);
      s.registry.update(s.entry, { spawnedBy: { userId: 9, username: 'Ada' } });
      await s.sweep();
      s.log(turn([...first], 9));
      await s.sweep(2);
      s.posts.length = 0;
      s.now += hours * HOUR;
      s.log(turn(FAILED[engine], 101));
      await s.sweep(2);
      assert.deepEqual(s.posts.map(mentioned), [[...who]], what);
      assert.deepEqual(Object.keys(s.entry.turns!.wrote!).map(Number), [...who], `${what}: who no longer counts is not kept`);
    }
  });

  test(`${engine}: nobody wrote lately: who spawned the hand, unless it is at another turn by now`, async () => {
    const s = setup(engine);
    s.registry.update(s.entry, { spawnedBy });
    await s.sweep();
    s.log(turn(FINE[engine], 9));
    await s.sweep(2);
    s.now += 72 * HOUR;
    s.log([...turn(FAILED[engine], SPAWNER), ...turn(FINE[engine], SPAWNER)]);
    await s.sweep(2);
    s.log(turn(FAILED[engine], SPAWNER));
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[], [1]]);
  });

  test(`${engine}: who wrote is known after a restart and a revival, however much the log has grown`, async () => {
    for (const again of ['restart', 'revive'] as const) {
      const s = setup(engine);
      s.registry.update(s.entry, { spawnedBy });
      await s.sweep();
      const lines = turn(FAILED[engine], 9);
      const asks = engine === 'claude' ? 1 : 2;
      s.log(lines.slice(0, asks));
      for (let i = 0; i < 10; i++) {
        s.log([filler(engine)]);
        await s.sweep();
      }
      s[again]();
      s.restart();
      await s.sweep();
      s.log(lines.slice(asks));
      await s.sweep(2);
      assert.deepEqual(s.posts.map(mentioned), [[9]], again);
    }
  });

  test(`${engine}: a record from before it kept who wrote loads, and learns from the end of the log`, async () => {
    const s = setup(engine);
    s.log(turn(FINE[engine], 9));
    s.now += 72 * HOUR;
    s.log(turn(FINE[engine], 8));
    s.registry.update(s.entry, { spawnedBy, turnErrorsSeen: new Date(s.now).toISOString(),
      turns: { since: new Date(T0).toISOString(), upTo: new Date(s.now).toISOString(), models: {}, mentioned: {} } });
    s.restart();
    await s.sweep();
    s.log(turn(FAILED[engine], 101));
    await s.sweep(2);
    assert.deepEqual(s.posts.map(mentioned), [[8, 101]]);
  });
}
