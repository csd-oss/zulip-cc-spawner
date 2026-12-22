import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  AGY_EFFORTS, CODEX_EFFORTS, EFFORT_LEVELS, ENGINE_PREFIX, MODEL_ALIASES, MODEL_CAPABILITIES,
  agyShortNames, learnAgyModels, modelCapability, parseCommand, resolveModel,
} from '../src/commands.js';
import { inferEngine } from '../src/codex.js';
import { COMMAND_HELP, commandHelp, enginesHelp, helpReply, listedCodexModels, overviewHelp } from '../src/help.js';

/** `help <verb>`; `help models` is the models table itself, so its page is asked for directly. */
const page = (verb: string) => verb === 'models' ? helpReply({ topic: verb }) : help(`help ${verb}`);

const help = (body: string) => {
  const cmd = parseCommand(body);
  assert.equal(cmd.kind, 'help', body);
  return helpReply(cmd as Extract<typeof cmd, { kind: 'help' }>);
};

/** Every `case '<verb>':` label inside the parser's switch. */
function parserVerbs(): string[] {
  const src = readFileSync(new URL('../src/commands.ts', import.meta.url), 'utf8');
  const start = src.indexOf('function parseVerb(');
  assert.ok(start > 0, 'parseVerb not found');
  const verbs = [...src.slice(start).matchAll(/^\s*case '([a-z-]+)':/gm)].map((m) => m[1]);
  assert.ok(verbs.length >= 15, `too few parser verbs found: ${verbs}`);
  return verbs;
}

test('help overview: short, Markdown list, snapshot', () => {
  const text = help('help');
  assert.equal(text, [
    'I start and manage **hands**: AI agents (Claude, Codex or agy), each with its own Zulip bot, working in the topic where you start them.',
    'Mention me at the start of a message (or DM me) with a command:',
    '',
    '- `spawn opus-5-6 name=scout` — start a hand that works in this topic',
    '- `list` — show running hands',
    '- `peek scout` — see a hand\'s latest output (sent to you by DM)',
    '- `answer scout 2` — answer a hand\'s question or permission prompt',
    '- `model scout sonnet-5-5` — switch a running hand\'s model without restarting it',
    '- `stop scout` — stop a hand; its name and conversation are kept',
    '',
    '**More**',
    '',
    '- `help spawn` — details for one command',
    '- `help engines` — model names, engines, efforts',
    '- All commands: `spawn`, `list`, `peek`, `answer`, `model`, `stop`, `rename`, `show`, `press`, `delete`, `rescan`, `models`, `help`',
  ].join('\n'));
  assert.ok(text.split('\n').length <= 25);
  assert.equal(help(''), text);
});

test('every verb the parser accepts is reachable from help, and every help verb parses', () => {
  const overview = overviewHelp();
  for (const verb of parserVerbs()) {
    const entry = commandHelp(verb);
    assert.ok(entry, `parser verb \`${verb}\` has no help entry`);
    assert.ok(overview.includes(`\`${entry.name}\``), `\`${entry.name}\` missing from the overview`);
    const text = page(verb);
    assert.ok(text.startsWith(`**${entry.name}** — `), verb);
    if (verb !== entry.name) assert.ok(text.includes(`\`${verb}\``), `alias \`${verb}\` not shown on its page`);
  }
  for (const c of COMMAND_HELP) {
    for (const verb of [c.name, ...(c.aliases ?? [])]) {
      assert.ok(parserVerbs().includes(verb), `help lists \`${verb}\`, the parser does not accept it`);
      assert.ok(!(parseCommand(verb) as { unknownVerb?: boolean }).unknownVerb, verb);
    }
  }
});

test('every help example parses to its own command', () => {
  for (const c of COMMAND_HELP) {
    assert.ok(c.examples.length > 0, c.name);
    assert.ok(c.usage.startsWith(c.name), c.name);
    for (const example of c.examples) {
      const cmd = parseCommand(example) as { kind: string; error?: string; topic?: string };
      assert.equal(cmd.error, undefined, example);
      assert.equal(cmd.kind, c.name, example);
      if (cmd.kind === 'help' && cmd.topic) assert.ok(cmd.topic === 'engines' || commandHelp(cmd.topic), example);
    }
  }
});

test('help <unknown> lists the commands; a bad command shows its own page with the reason', () => {
  const unknown = help('help frobnicate');
  assert.match(unknown, /^No help for `frobnicate`\./);
  for (const c of COMMAND_HELP) assert.ok(unknown.includes(`\`${c.name}\``), c.name);
  assert.match(unknown, /`help engines`/);
  // A refused command: one line, the reason and the page to read.
  for (const [body, reply] of [
    ['spawn opus-5-5 effort=turbo', 'effort `turbo` not supported — `low`, `medium`, `high`, `xhigh`, `max`, `ultracode`, or `default` — see `help spawn`'],
    ['stop', 'stop needs a target — `stop <name>` — see `help stop`'],
    ['kill a b', 'unexpected text after `kill a` — see `help stop`'],
    ['peek scout 0', 'lines must be a whole number from 1 to 400 — see `help peek`'],
    ['model scout effort=turbo', 'unknown effort level — see `help model`'],
    ['frob', 'unknown command `frob` — see `help`'],
    ['help spawn extra', 'unexpected text after `help spawn` — see `help help`'],
  ]) assert.equal(help(body), reply, body);
  // An echoed token that spans lines is shown on one line.
  const multiline = help('kill [cc-test]\nscout extra');
  assert.doesNotMatch(multiline, /\n/);
  assert.match(multiline, /— see `help stop`$/);
  assert.equal(helpReply({ topic: 'stop', error: 'bad `a\r\n  b`\u2028c' }), 'bad `a b` c — see `help stop`');
  assert.equal(help('help ENGINES'), enginesHelp());
  // Unchanged: `help models` is the full table, and an unknown verb stays a shortcut candidate.
  assert.deepEqual(parseCommand('help models'), { kind: 'models' });
  assert.deepEqual(parseCommand('2'), { kind: 'help', error: 'unknown command `2`', unknownVerb: true });
});

test('help engines is generated from the routing tables: no routed name or effort missing', () => {
  const text = enginesHelp();
  for (const [alias, id] of Object.entries(MODEL_ALIASES)) {
    assert.ok(text.includes(`\`${alias}\``), alias);
    assert.equal(modelCapability(resolveModel(alias)).engine, 'claude', alias);
    assert.equal(modelCapability(id).engine, 'claude', id);
  }
  // The named Codex rows, found by how they match (one exact name each), not
  // by the renderer's own selection: each one must be in the Codex section.
  const codexSection = text.slice(text.indexOf('**Codex**'), text.indexOf('**agy**'));
  const named = MODEL_CAPABILITIES.filter((r) => r.engine === 'codex' && r.matches(r.label) && !r.matches('gpt-not-a-model'));
  assert.equal(named.length, 12);
  for (const { label } of named) {
    assert.ok(codexSection.includes(`\`${label}\``), `Codex section is missing ${label}`);
    assert.equal(modelCapability(label).engine, 'codex', label);
    assert.equal(inferEngine(label), 'codex', label);
  }
  assert.deepEqual(listedCodexModels().slice(0, 2), ['gpt-6.3-astra', 'gpt-6.2-astra'], 'newest first');
  for (const name of agyShortNames()) {
    assert.ok(text.includes(`\`${name}\``), name);
    assert.equal(modelCapability(resolveModel(name)).engine, 'agy', name);
  }
  for (const name of ['neon-4', 'carbon-4', 'hydrogen-4']) assert.ok(text.includes(`\`${name}\``), name);
  for (const [engine, prefix] of Object.entries(ENGINE_PREFIX)) {
    assert.ok(text.includes(`\`${prefix}\``), prefix);
    assert.equal(inferEngine(`${prefix}x`), engine);
    assert.equal(modelCapability(`${prefix}x`).engine, engine);
  }
  assert.match(text, new RegExp(`Effort: ${EFFORT_LEVELS.join(', ')}, default\\n`));
  assert.match(text, new RegExp(`Effort: ${CODEX_EFFORTS.join(', ')}, default — `));
  assert.match(text, new RegExp(`Effort: ${AGY_EFFORTS.join(', ')}, default — `));
  for (const engine of ['claude', 'codex', 'agy']) assert.ok(text.includes(`\`engine=${engine}\``), engine);
  // A family a live agy session reports shows up too.
  learnAgyModels(['gemini-5-argon-high']);
  assert.ok(enginesHelp().includes('`argon-5`'));
  assert.equal(modelCapability(resolveModel('argon-5')).engine, 'agy');
});

test('help pages read well on a phone: short code spans, no internals', () => {
  const pages = [overviewHelp(), enginesHelp(), help('help foo'), ...COMMAND_HELP.map((c) => page(c.name))];
  for (const text of pages) {
    for (const [span] of text.matchAll(/`[^`\n]*`/g)) assert.ok(span.length <= 66, `long code span: ${span}`);
    assert.doesNotMatch(text, /tmux|creatorOnlyControls|bot email|registry|ACP|mcp/i);
    assert.doesNotMatch(text, /```/);
  }
  for (const c of COMMAND_HELP) assert.ok(page(c.name).split('\n').length <= 25, c.name);
});

// The listed Codex rows are exactly the `list` slugs of the catalog this codex
// ships (see MODEL_CAPABILITIES). Runs only where that codex is installed.
const bundledCatalog = (() => {
  try {
    if (!/\b0\.177\.3\b/.test(execFileSync('codex', ['--version'], { encoding: 'utf8' }))) return undefined;
    return JSON.parse(execFileSync('codex', ['debug', 'models', '--bundled'], { encoding: 'utf8', maxBuffer: 64 << 20 })) as
      { models: { slug: string; visibility: string; supported_reasoning_levels: { effort: string }[] }[] };
  } catch { return undefined; }
})();
test('Codex rows match the list-visible slugs codex 0.177.3 ships', { skip: !bundledCatalog && 'codex-cli 0.177.3 not installed' }, () => {
  const listed = bundledCatalog!.models.filter((m) => m.visibility === 'list');
  assert.deepEqual(new Set(listedCodexModels()), new Set(listed.map((m) => m.slug)));
  for (const m of listed) assert.equal(modelCapability(m.slug).upstreamMax, m.supported_reasoning_levels.at(-1)!.effort, m.slug);
});

test('spawn, model and engines help name the engine=claude override for Claude ids naming another engine', () => {
  assert.match(page('spawn'), /A Claude id that names an agy or Codex model \(`claude-neon-4`\) is refused; `engine=claude` launches it anyway\./);
  assert.match(page('model'), /an id naming an agy or Codex model needs `engine=claude`/);
  assert.match(enginesHelp(), /one naming an agy or Codex model needs `engine=claude`/);
});
