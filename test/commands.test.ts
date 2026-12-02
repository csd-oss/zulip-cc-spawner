import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelSlug, parseCommand, resolveModel, stripMentions, effortError, modelCapability, modelsListing, MODEL_ALIASES } from '../src/commands.js';
import { enginesHelp } from '../src/help.js';
import { startsWithMention } from '../src/control.js';

test('spawn resolves explicit model aliases and options', () => {
  assert.deepEqual(parseCommand('spawn opus-5-5 name=scout effort=high'), {
    kind: 'spawn',
    model: 'claude-opus-5-5',
    friendly: 'scout',
    effort: 'high',
  });
  assert.equal(resolveModel('opus55'), 'claude-opus-5-5');
  assert.equal(resolveModel('Sonnet5.5'), 'claude-sonnet-5-5');
});

test('versioned family short names never reach the CLI raw (TASK-QD9M9)', () => {
  for (const spelling of ['fable-5-2', 'fable5.2', 'Fable-5.2', 'fable52']) {
    assert.equal(resolveModel(spelling), 'claude-fable-5-2', spelling);
  }
  assert.equal(MODEL_ALIASES['fable-5-2'], 'claude-fable-5-2');
  // Unlisted future versions map generically instead of passing through.
  assert.equal(resolveModel('fable-5-3'), 'claude-fable-5-3');
  assert.equal(resolveModel('opus6'), 'claude-opus-6');
  assert.equal(resolveModel('sonnet-6.1'), 'claude-sonnet-6-1');
  assert.equal((parseCommand('spawn haiku-6 effort=high') as { model: string }).model, 'claude-haiku-6');
  // Full ids, provider ids and non-Claude ids are untouched.
  for (const id of ['claude-fable-5-2', 'gpt-5.5', 'us.anthropic.claude-opus-4-8', 'o3']) assert.equal(resolveModel(id), id);
  assert.equal(parseCommand('spawn fable').kind, 'help');
  // Generic ids share the capability rows with listed aliases.
  assert.equal(modelCapability(resolveModel('fable-5-3')).label, modelCapability('claude-fable-5-2').label);
  assert.match(modelsListing(), /`fable-5-2` → `claude-fable-5-2`/);
  assert.match(modelsListing(), /never passed raw/);
});

test('multi-digit version components resolve unambiguously or are refused (TASK-QD9M9 review)', () => {
  // Reviewer reproducer: never raw, never major 10 read as 1.0.
  const spawned = (m: string) => parseCommand(`spawn ${m}`) as { kind: string; model?: string; error?: string };
  for (const [input, expected] of [
    ['fable-5-10', 'claude-fable-5-10'],
    ['sonnet-10-1', 'claude-sonnet-10-1'],
    ['fable5.10', 'claude-fable-5-10'],
    ['Sonnet-10.1', 'claude-sonnet-10-1'],
    ['opus10-2', 'claude-opus-10-2'],
  ]) {
    assert.deepEqual(spawned(input), { kind: 'spawn', model: expected, friendly: undefined, effort: undefined }, input);
    assert.equal(resolveModel(input), expected, input);
  }
  // A glued digit run that is not a listed alias, and malformed versions, are refused before launch.
  for (const input of ['opus10', 'opus11', 'fable510', 'sonnet12', 'sonnet-5-10-1', 'opus-5-', 'haiku-4-5-20251001']) {
    const parsed = spawned(input);
    assert.equal(parsed.kind, 'help', input);
    assert.match(parsed.error ?? '', /(ambiguous|unsupported) model version/, input);
    assert.notEqual(resolveModel(input), 'claude-opus-1-0', input);
  }
  // Compact spellings that already worked keep working.
  for (const [input, expected] of [['fable52', 'claude-fable-5-2'], ['opus55', 'claude-opus-5-5'], ['opus-55', 'claude-opus-5-5'], ['opus6', 'claude-opus-6'], ['opus5-5', 'claude-opus-5-5']]) {
    assert.equal(spawned(input).model, expected, input);
  }
  // Reviewer reproducer: a separated lone run is a literal major, never split into X.Y.
  for (const [input, expected] of [
    ['opus-11', 'claude-opus-11'],
    ['sonnet-12', 'claude-sonnet-12'],
    ['fable-21', 'claude-fable-21'],
    ['haiku-99', 'claude-haiku-99'],
    ['opus-10', 'claude-opus-10'],
    ['fable-5-10', 'claude-fable-5-10'],
    ['fable5.2', 'claude-fable-5-2'],
  ]) {
    assert.deepEqual(spawned(input), { kind: 'spawn', model: expected, friendly: undefined, effort: undefined }, input);
    assert.equal((parseCommand(`model scout ${input}`) as { model?: string }).model, expected, input);
  }
  // Glued runs split only into listed aliases.
  for (const [input, expected] of [['sonnet55', 'claude-sonnet-5-5'], ['haiku45', 'claude-haiku-4-5'], ['opus48', 'claude-opus-4-8']]) {
    assert.equal(spawned(input).model, expected, input);
  }
  // Full ids with multi-digit versions pass through unchanged.
  assert.equal(spawned('claude-opus-10').model, 'claude-opus-10');
});

test('spawn refuses bare families, bad names and unknown options', () => {
  assert.equal(parseCommand('spawn opus').kind, 'help');
  assert.match((parseCommand('spawn opus') as { error: string }).error, /refused/);
  assert.match((parseCommand('spawn opus-5-5 name=bad_name') as { error: string }).error, /bad name/);
  assert.match((parseCommand('spawn opus-5-5 color=red') as { error: string }).error, /unknown option/);
});

test('effort is validated per model', () => {
  assert.match((parseCommand('spawn haiku-4-5 effort=high') as { error: string }).error, /no effort setting/);
  assert.match((parseCommand('spawn opus-4-6 effort=ultracode') as { error: string }).error, /not available/);
  assert.equal(parseCommand('spawn opus-5-5 effort=ultracode').kind, 'spawn');
  assert.equal(parseCommand('spawn opus-5-5 effort=default').kind, 'spawn');
});

test('fixed-arity commands reject trailing text', () => {
  assert.deepEqual(parseCommand('stop scout'), { kind: 'stop', target: 'scout' });
  assert.deepEqual(parseCommand('kill scout'), { kind: 'stop', target: 'scout' });
  assert.equal(parseCommand('stop scout and then deploy').kind, 'help');
  assert.equal(parseCommand('list everything').kind, 'help');
  assert.deepEqual(parseCommand('peek scout 50'), { kind: 'peek', target: 'scout', lines: 50 });
});

test('answer keeps free text intact', () => {
  assert.deepEqual(parseCommand('answer scout text: use  the  blue one'), {
    kind: 'answer',
    target: 'scout',
    spec: 'text: use  the  blue one',
  });
});

test('unknown verbs are marked for the answer shortcut', () => {
  const c = parseCommand('2');
  assert.equal(c.kind, 'help');
  assert.equal((c as { unknownVerb?: boolean }).unknownVerb, true);
});

test('stripMentions removes leading Zulip mentions only', () => {
  assert.equal(stripMentions('@**CC Spawner** list'), 'list');
  assert.equal(stripMentions('@**CC Spawner|42**, stop scout'), 'stop scout');
  assert.equal(stripMentions('@_**Tester** @**CC Spawner** list'), 'list');
  assert.equal(stripMentions('list @**CC Spawner**'), 'list @**CC Spawner**');
});

test('a stream command must start with the spawner mention', () => {
  assert.ok(startsWithMention('@**CC Spawner** list', 'CC Spawner', 42));
  assert.ok(startsWithMention('@**cc spawner|42** list', 'CC Spawner', 42));
  assert.ok(!startsWithMention('    @**CC Spawner** list', 'CC Spawner', 42), 'indented = code block');
  assert.ok(startsWithMention('@**Renamed|42** list', 'CC Spawner', 42));
  assert.ok(!startsWithMention('please @**CC Spawner** stop scout', 'CC Spawner', 42));
  assert.ok(!startsWithMention('@_**CC Spawner** list', 'CC Spawner', 42), 'silent mentions do not count');
  assert.ok(!startsWithMention('```quote\n@**CC Spawner** stop scout\n```', 'CC Spawner', 42));
  assert.ok(!startsWithMention('@**CC Spawner Two** list', 'CC Spawner', 42));
});

test('modelSlug keeps names short and stable', () => {
  assert.equal(modelSlug('claude-opus-5-5'), 'opus-5-5');
  assert.equal(modelSlug('global.anthropic.claude-sonnet-4-5-20250929'), 'sonnet-4-5');
});

test('models and help models parse with fixed arity; help documents Codex', () => {
  for (const text of ['models', 'help models', 'HELP MODELS']) assert.deepEqual(parseCommand(text), { kind: 'models' });
  for (const text of ['models extra', 'help models extra']) assert.equal(parseCommand(text).kind, 'help');
  for (const text of ['`gpt-`', '`engine=codex`', '`engine=claude`', 'minimal', 'xhigh', 'max', 'ultra', '`models`']) assert.ok(enginesHelp().includes(text), text);
});

const capabilityCases: [string, string[]][] = [
  ...['gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6.1-sol', 'gpt-unknown', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini'].map((m): [string, string[]] => [m, ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']]),
  ...['claude-3-opus', 'claude-haiku-4-5', 'claude-sonnet-4-5'].map((m): [string, string[]] => [m, []]),
  ['claude-opus-4-5', ['low', 'medium', 'high']],
  ['claude-opus-4-6', ['low', 'medium', 'high', 'max']],
  ['claude-sonnet-4-6', ['low', 'medium', 'high', 'max']],
  ['claude-opus-4-7', ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']],
  ['claude-opus-5-5', ['low', 'medium', 'high', 'xhigh', 'max', 'ultracode']],
];
for (const [model, allowed] of capabilityCases) {
  test(`capabilities, validation and listing agree: ${model}`, () => {
    const row = modelCapability(model);
    assert.deepEqual(row.efforts, allowed);
    assert.ok(modelsListing().includes(`${row.label} — ${row.engine}: ${[...allowed, 'default'].join(', ')}`));
    for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'ultracode', 'bogus', 'default']) {
      const valid = allowed.includes(effort) || effort === 'default';
      assert.equal(effortError(effort, model) === undefined, valid, effort);
      assert.equal(parseCommand(`spawn ${model} effort=${effort}`).kind, valid ? 'spawn' : 'help');
    }
  });
}

test('listing resolves every alias and explains defaults; overrides select the engine', () => {
  for (const [alias, id] of Object.entries(MODEL_ALIASES)) {
    const row = modelCapability(id);
    assert.ok(modelsListing().includes(`\`${alias}\` → \`${id}\` — ${row.engine}: ${[...row.efforts, 'default'].join(', ')}`));
  }
  assert.match(modelsListing(), /no default model/);
  assert.match(modelsListing(), /no override/);
  assert.equal(effortError('max', 'GPT-6-ASTRA'), undefined);
  assert.equal(effortError('ultra', 'other', 'codex'), undefined);
  assert.match(modelsListing(), /passed to codex \(model-dependent\)/);
  assert.equal(effortError('max', 'gpt-5.5'), undefined);
  assert.match(effortError('bogus', 'other', 'codex')!, /`bogus` is not available on `other`/);
  assert.equal(effortError('ultracode', 'gpt-6-astra', 'claude'), undefined);
  assert.ok(effortError('ultracode', 'gpt-6-astra', 'codex'));
});

for (const model of ['gpt-6-astra', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-6.1-sol', 'gpt-new', 'provider/custom']) {
  test(`Codex model preserves every effort: ${model}`, () => {
    for (const effort of ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      const cmd = parseCommand(`spawn ${model} effort=${effort} engine=codex`);
      assert.equal(cmd.kind, 'spawn');
      if (cmd.kind === 'spawn') {
        assert.equal(cmd.model, model);
        assert.equal(cmd.effort, effort);
        assert.equal(cmd.engine, 'codex');
      }
    }
  });
}

test('Codex upstream ceilings are advisory, never validation limits', () => {
  for (const [model, ceiling] of [
    ['gpt-6.2-astra', 'ultra'], ['gpt-6.2-sol', 'ultra'], ['gpt-6.1-sol', 'ultra'], ['gpt-6.1-terra', 'ultra'],
    ['gpt-6-astra', 'ultra'], ['gpt-6-sol', 'ultra'], ['gpt-6-luna', 'max'],
    ['gpt-5.6-sol', 'ultra'], ['gpt-5.6-terra', 'ultra'], ['gpt-5.6-luna', 'max'],
    ['gpt-5.5', 'xhigh'],
  ]) {
    const row = modelCapability(model);
    assert.equal(row.upstreamMax, ceiling);
    const line = modelsListing().split('\n').find(line => line.startsWith(`* ${model} —`))!;
    assert.ok(line.includes(`advisory: codex lists low to ${ceiling} (others passed through, codex decides)`));
    for (const effort of ['bogus', 'ultracode', "high';echo-PWN", '$(id)', 'high;id', 'high"']) {
      assert.ok(effortError(effort, model)!.includes(`on \`${model}\``));
      assert.equal(parseCommand(`spawn ${model} effort=${effort}`).kind, 'help');
    }
  }
  // A model codex does not list falls to the pass-through row: no advisory, every effort.
  for (const model of ['gpt-5.4-mini']) {
    assert.equal(modelCapability(model).upstreamMax, undefined, model);
    assert.ok(!modelsListing().split('\n').some((line) => line.startsWith(`* ${model} —`)), model);
  }
});

test('rename grammar accepts friendly/full/mention targets and strictly rejects malformed commands', () => {
  for (const target of ['scout', '[cc-opus-5-5/h] Scout', '@**[cc-opus-5-5/h] Scout|42**']) {
    assert.deepEqual(parseCommand(`rename ${target} Pathfinder`), { kind: 'rename', target, friendly: 'Pathfinder' });
  }
  for (const text of ['rename', 'rename scout', 'rename scout Guide extra', 'rename scout bad_name', 'rename scout bad!', `rename scout ${'x'.repeat(25)}`]) {
    assert.equal(parseCommand(text).kind, 'help', text);
  }
});

test('peek here accepts either ordering and keeps DM as the default', () => {
  assert.deepEqual(parseCommand('peek scout'), { kind: 'peek', target: 'scout' });
  assert.deepEqual(parseCommand('peek scout here'), { kind: 'peek', target: 'scout', here: true });
  for (const lines of [1, 20, 400]) for (const args of [`here ${lines}`, `${lines} here`]) {
    assert.deepEqual(parseCommand(`peek scout ${args}`), { kind: 'peek', target: 'scout', lines, here: true });
  }
  for (const args of ['here 0', '401 here', 'here -1', '1.5 here', 'here NaN', 'here elsewhere', 'elsewhere',
    'here here', 'here 20 30', '20 here unknown']) {
    assert.equal(parseCommand(`peek scout ${args}`).kind, 'help', args);
  }
  assert.equal(parseCommand('peek').kind, 'help');
});

test('delete and list stopped grammar: explicit confirmation and no trailing conversation', () => {
  assert.deepEqual(parseCommand('delete scout'), { kind: 'delete', target: 'scout' });
  assert.deepEqual(parseCommand('delete scout confirm'), { kind: 'delete', target: 'scout', confirm: true });
  assert.deepEqual(parseCommand('delete [cc-opus-5-5] Scout confirm'), { kind: 'delete', target: '[cc-opus-5-5] Scout', confirm: true });
  assert.deepEqual(parseCommand('list stopped'), { kind: 'list', stopped: true });
  for (const body of ['delete', 'delete scout please', 'delete scout confirm please', 'list stopped please', 'list running', 'forget scout']) {
    assert.equal(parseCommand(body).kind, 'help', body);
  }
});

test('legacy confirmation and stopped filters are explicit and composable', () => {
  assert.deepEqual(parseCommand('delete scout force-legacy'), { kind: 'delete', target: 'scout', forceLegacy: true });
  assert.deepEqual(parseCommand('delete scout confirm force-legacy'), { kind: 'delete', target: 'scout', confirm: true, forceLegacy: true, legacyToken: undefined });
  assert.deepEqual(parseCommand('delete scout confirm force-legacy abc'), { kind: 'delete', target: 'scout', confirm: true, forceLegacy: true, legacyToken: 'abc' });
  assert.deepEqual(parseCommand('list stopped mine by size'), { kind: 'list', stopped: true, creator: 'mine', bySize: true });
  assert.deepEqual(parseCommand('list stopped by size by=9'), { kind: 'list', stopped: true, bySize: true, creator: 9 });
  assert.deepEqual(parseCommand('list stopped by=unknown'), { kind: 'list', stopped: true, creator: 'unknown' });
  for (const text of ['delete scout force-legacy abc', 'delete scout confirm force-legacy abc please', 'rename a b force-legacy', 'list stopped mine by=9', 'list stopped by=size', 'list stopped by=0']) {
    assert.equal(parseCommand(text).kind, 'help');
  }
});

test('show takes an optional hand; request and refresh are the same command', () => {
  assert.deepEqual(parseCommand('show scout'), { kind: 'show', target: 'scout' });
  assert.deepEqual(parseCommand('show'), { kind: 'show' });
  assert.deepEqual(parseCommand('request scout'), { kind: 'show', target: 'scout' });
  assert.deepEqual(parseCommand('refresh'), { kind: 'show' });
  // "show scout the door" in a conversational message is not a command.
  assert.equal(parseCommand('show scout the door').kind, 'help');
});
