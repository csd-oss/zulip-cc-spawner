import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import { modelsListing } from '../src/commands.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { newTurnRecord, noteEnd, noteWork, type TurnRecord } from '../src/turn-record.js';
import { sayInTopic, testConfig, tmp } from './helpers.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const now = Date.now();
const LIMIT = "You've hit your weekly limit · resets Dec 30, 6:58pm (UTC)";
/** Minutes ago → ended well, or the reason and when its limit resets. */
type Turn = [ago: number, error?: string, resetsIn?: number];
const record = (model: string, turns: Turn[], from = newTurnRecord(now - 1000 * HOUR)): TurnRecord => turns.reduce((r, [ago, reason, resetsIn]) =>
  noteEnd(r, model, now - ago * MIN, reason === undefined ? undefined : { reason, resetsAt: resetsIn === undefined ? undefined : now + resetsIn * MIN }), from);

function setup(hands: { name: string; model?: string; turns?: TurnRecord; status?: BotEntry['status'] }[]) {
  const dir = tmp();
  const path = join(dir, 'r.json');
  const registry = new Registry(path);
  for (const { name, model = 'claude-opus-5-6', turns, status = 'alive' } of hands) {
    registry.add({ suffix: name, personaName: name, botUserId: 100, botEmail: '', tmuxSession: `cc-${name}`, streamName: 'cc-hands', streamId: 7, topic: 'home', handDir: '/x',
      model, sessionId: 's', spawnedAt: new Date(now).toISOString(), lastActivity: new Date(now - 5 * MIN).toISOString(), status, seedFile: '/x/seed', ...(turns ? { turns } : {}) } as BotEntry);
  }
  registry.load(); // as it is on disk
  const config = testConfig(dir);
  const actions = new SpawnerActions({ config, registry, groupCheck: async () => false, realm: 'x' } as never);
  return { registry, say: async (text: string) => (await sayInTopic(actions, config, text)).replace(/^@_\*\*Tester\|1\*\* /, '') };
}

const row = (list: string, name: string) => list.split('\n').find((l) => l.startsWith(`| **${name}**`))!.split(' | ')[3];

test('list marks a hand whose last turn failed, with why and when, until it works again', async () => {
  const s = setup([
    { name: 'plain' },
    { name: 'fine', turns: record('m', [[9, 'x'], [8]]) },
    { name: 'failed', turns: record('m', [[90, LIMIT, 60]]) },
    { name: 'long', turns: record('m', [[0, 'API Error: Repeated 529 Overloaded errors. The API is at capacity — this is usually temporary']]) },
    { name: 'atwork', turns: noteWork(record('m', [[9, 'x']]), now) },
  ]);
  const list = await s.say('list');
  for (const name of ['plain', 'fine', 'atwork']) assert.equal(row(list, name), '5 min ago');
  assert.equal(row(list, 'failed'), "5 min ago · ⚠️ model error 1 h ago: You've hit your weekly limit · resets Dec 30, 6&#58;58pm &#40;UTC&#41;");
  assert.equal(row(list, 'long'), '5 min ago · ⚠️ model error just now: API Error&#58; Repeated 529 Overloaded errors. The API is at…');
});

test('models says which ones fail here, and nothing while all is well', async () => {
  const quiet = [
    { name: 'old' }, // a record without the field
    { name: 'recovered', turns: record('claude-opus-5-6', [[9, 'x'], [8]]) },
    { name: 'reset', turns: record('claude-opus-5-5', [[90, LIMIT, -1]]) },
    { name: 'yesterday', turns: record('claude-haiku-5-5', [[25 * 60, 'x']]) },
    { name: 'unknown', turns: record('claude-sonnet-5-5', [[9, 'x']], newTurnRecord(now)) },
  ];
  assert.equal(await setup(quiet).say('models'), modelsListing());
  const s = setup([...quiet,
    { name: 'limited', turns: record('claude-fable-5-2', [[30 * 60, LIMIT, 600], [125, LIMIT, 600]]) },
    { name: 'stopped', status: 'reaped', turns: record('claude-fable-5-2', [[200], [150, 'Overloaded']]) },
    { name: 'once', turns: record('gpt-6.2-sol', [[7, 'Unsupported parameter: foo']]) },
    // Another hand's turn on it went well since the first of these.
    { name: 'before', turns: record('neon', [[30, 'x'], [20, 'Bad gateway']]) },
    { name: 'between', turns: record('neon', [[25]]) },
  ]);
  const reset = `<time:${new Date(now + 600 * MIN).toISOString().slice(0, 19)}Z>`;
  assert.equal(await s.say('models'), `⚠️ Model errors in the latest turns of hands on this server:
* \`claude-fable-5-2\`: last 2 turns failed, the latest 2 h ago: \`${LIMIT}\`, the limit resets at ${reset}
* \`gpt-6.2-sol\`: last turn failed 7 min ago: \`Unsupported parameter: foo\`
* \`neon\`: last turn failed 20 min ago: \`Bad gateway\`

${modelsListing()}`);
});

test('models counts a revived hand once and forgets a deleted one', async () => {
  const turns = record('claude-opus-5-6', [[9, 'x']]);
  const s = setup([{ name: 'scout', status: 'reaped', turns }, { name: 'scout', turns }]);
  assert.match(await s.say('models'), /`claude-opus-5-6`: last turn failed 9 min ago/);
  s.registry.removeHand('cc-scout');
  assert.equal(await s.say('models'), modelsListing());
});
