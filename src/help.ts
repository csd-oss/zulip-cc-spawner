/**
 * The `help` replies: a short overview, one page per command, and an engines
 * page built from the routing tables in commands.ts. Written for a phone:
 * short lines, bullet lists, code spans only around what is typed literally.
 *
 * Every verb `parseCommand` accepts must be a `name` or an `alias` below
 * (test/help.test.ts reads the parser's `case` labels to hold that), and every
 * example must parse to its own command.
 */
import {
  AGY_EFFORTS,
  CODEX_EFFORTS,
  EFFORT_DEFAULT,
  EFFORT_LEVELS,
  ENGINE_PREFIX,
  MODEL_ALIASES,
  MODEL_CAPABILITIES,
  PEEK_DEFAULT_LINES,
  PEEK_MAX_LINES,
  agyShortNames,
  listedCodexModels,
  resolveAgyShortName,
} from './commands.js';

export interface CommandHelp {
  name: string;
  aliases?: readonly string[];
  /** Shown in the overview when set. */
  top?: boolean;
  /** One line: what it does. */
  summary: string;
  /** The grammar, literal. */
  usage: string;
  /** Extra bullets on the command's own page. */
  details?: readonly string[];
  /** Each one must parse to this command. The first is the overview's. */
  examples: readonly string[];
}

export const COMMAND_HELP: readonly CommandHelp[] = [
  {
    name: 'spawn', top: true,
    summary: 'start a hand that works in this topic',
    usage: 'spawn <model> [name=<name>] [effort=<level>] [engine=<engine>]',
    details: [
      'Model: a model name such as `opus-5-6`, `gpt-6.2-sol` or `neon-4` — see `help engines`.',
      'Name: 1–24 letters, digits or `-`. Without one you get a random name.',
      'Effort: how hard it thinks; kept when the hand comes back. `effort=default` clears it.',
      'Engine: `claude`, `codex` or `agy`. Normally the model name picks it. A Claude id that names an agy or Codex model (`claude-neon-4`) is refused; `engine=claude` launches it anyway.',
      'Spawn from a stream topic, not a DM: that topic becomes the hand\'s home.',
      'A stopped hand\'s name (or its target from `list stopped`) brings it back here, with its conversation if that is still saved. You may give a new model of the same engine.',
    ],
    examples: ['spawn opus-5-6 name=scout', 'spawn gpt-6.2-sol name=fixer effort=high', 'spawn neon-4 name=atlas effort=low'],
  },
  {
    name: 'list', top: true,
    summary: 'show running hands',
    usage: 'list [stopped [mine|by=<user-id>|by=unknown] [by size]]',
    details: [
      '`list stopped`: stopped hands, who made them, last activity.',
      '`mine`, `by=<user-id>`: only hands made by that person.',
      '`by=unknown`: only hands with no recorded creator.',
      '`by size`: largest work folders first.',
    ],
    examples: ['list', 'list stopped', 'list stopped mine by size'],
  },
  {
    name: 'peek', top: true,
    summary: 'see a hand\'s latest output (sent to you by DM)',
    usage: 'peek <name> [lines] [here]',
    details: [
      `Lines: how many to show, ${PEEK_DEFAULT_LINES} by default, up to ${PEEK_MAX_LINES}.`,
      '`here`: post it in this topic instead of a DM.',
      'agy hands show their recent conversation instead of a screen.',
    ],
    examples: ['peek scout', 'peek scout 50 here'],
  },
  {
    name: 'answer', top: true,
    summary: 'answer a hand\'s question or permission prompt',
    usage: 'answer <name> <choice>',
    details: [
      'Choice: a number (`2`), several (`1,3`), `yes`/`no`, `text: …` for your own words, or `esc` to dismiss.',
      'In a topic where only one hand is waiting, the choice alone is enough: mention me with `2`.',
      'Also picks from a menu posted by `model`.',
      'Permission prompts come from Claude hands only. agy hands follow the operator\'s setting: allowed, or refused without asking — if that ends a turn with no reply, I say so in the topic.',
    ],
    examples: ['answer scout 2', 'answer scout text: use the staging DB'],
  },
  {
    name: 'model', top: true,
    summary: 'switch a running hand\'s model without restarting it',
    usage: 'model <name> [<model>] [effort=<level>]',
    details: [
      'Claude: the model switches live (an id naming an agy or Codex model needs `engine=claude`). Effort does not: `stop`, then `spawn <model> name=<name> effort=<level>`.',
      'Codex: model and effort switch live. `effort=` alone keeps the current model; if Codex does not show it, the model menu is posted: `answer` with a number. On a busy machine Codex can miss the menu key: if the switch times out, repeat it.',
      'agy: model and effort switch live. `effort=` alone keeps the model family.',
      'With neither: shows the models it can switch to.',
      'Only within one engine: to go from Claude to Codex or agy, spawn a new hand.',
    ],
    // scout is Claude, fixer Codex, atlas agy (as spawned on `help spawn`);
    // test/rehome-model.test.ts and test/agy.test.ts run each one on that engine.
    examples: ['model scout sonnet-5-5', 'model fixer gpt-6.1-terra effort=medium', 'model atlas effort=high', 'model scout'],
  },
  {
    name: 'stop', aliases: ['kill'], top: true,
    summary: 'stop a hand; its name and conversation are kept',
    usage: 'stop <name>',
    details: ['To bring it back: `spawn <model> name=<name>`.'],
    examples: ['stop scout'],
  },
  {
    name: 'rename',
    summary: 'change a hand\'s name; the old name keeps working',
    usage: 'rename <name> <new-name>',
    examples: ['rename scout ranger'],
  },
  {
    name: 'keep',
    summary: 'keep a hand open however long it is idle',
    usage: 'keep <name> [off]',
    details: [
      'Other hands are closed after 24 h (the operator can change this) without a post, a reaction or any work in their session, unless a question I relayed is still open.',
      '`off` removes the mark. It survives `stop`, `rename` and coming back; `list` shows it.',
    ],
    examples: ['keep scout', 'keep scout off'],
  },
  {
    name: 'show', aliases: ['request', 'refresh'],
    summary: 'post again, in full, the request a hand is waiting on',
    usage: 'show [<name>]',
    details: [
      '`show` alone works in a topic where exactly one hand is waiting on a question.',
      'Claude hands only.',
    ],
    examples: ['show scout', 'show'],
  },
  {
    name: 'press', aliases: ['keys'],
    summary: 'send keys to a hand\'s terminal',
    usage: 'press <name> <keys…>',
    details: [
      'Keys: digits, `enter`, `esc`, `tab`, `up`, `down`, `ctrl-c`, or text. Up to 20.',
      'For questions and prompts, use `answer`; `press` is for one whose post says it takes no answer.',
      'After `esc` has cut off a turn, Codex takes up no mentions until a line is sent in its terminal; `interrupt` sees to that.',
      'Not for agy hands (they have no terminal).',
    ],
    examples: ['press scout 1 enter', 'press scout esc'],
  },
  {
    name: 'interrupt',
    summary: 'end the turn a hand is working on; the hand and its conversation stay',
    usage: 'interrupt <name>',
    details: [
      'For a hand that seems stuck: I post a note in its topic when it shows no progress in the middle of a turn. It may also be running something long, so `peek` first.',
      'Claude and Codex hands get `esc` in their terminal; agy hands get a cancel request. If agy does not end the turn in time, I try to stop its process; the topic is told whether that worked and how to bring the hand back.',
      'A Codex hand also gets a short line that says so, because Codex takes up no mentions after `esc` until then. With unsent text in its input box I type nothing and say so. A command it had started may go on running.',
      'With no turn running, or with a question or permission prompt open, nothing is sent and I say so.',
      'Mention the hand again to continue.',
    ],
    examples: ['interrupt scout'],
  },
  {
    name: 'delete',
    summary: 'delete a stopped hand for good',
    usage: 'delete <name> [confirm]',
    details: [
      'Without `confirm`: shows what would be removed and what is kept.',
      'With `confirm`: removes its record and the folders it made; deactivates its bot only if the spawner made it.',
      'Only its creator or the owner.',
      'Admins: `delete <name> force-legacy` previews a hand made by an old version, and replies with the command that confirms it.',
    ],
    examples: ['delete scout', 'delete scout confirm'],
  },
  {
    name: 'rescan', aliases: ['scan'],
    summary: 'check Claude hands for an open question and post any not yet posted',
    usage: 'rescan',
    examples: ['rescan'],
  },
  {
    name: 'models',
    summary: 'full table of model names, engines and efforts',
    usage: 'models',
    details: ['Also: `help models`. For a short version: `help engines`.'],
    examples: ['models'],
  },
  {
    name: 'help',
    summary: 'this help',
    usage: 'help [<command>|engines]',
    examples: ['help', 'help spawn', 'help engines'],
  },
];

const byName = new Map<string, CommandHelp>(
  COMMAND_HELP.flatMap((c) => [c.name, ...(c.aliases ?? [])].map((n) => [n, c] as const)),
);

/** The help entry for a verb or one of its aliases. */
export function commandHelp(verb: string): CommandHelp | undefined {
  return byName.get(verb.toLowerCase());
}

const code = (s: string) => `\`${s}\``;
const commandList = () => COMMAND_HELP.map((c) => code(c.name)).join(', ');

export function overviewHelp(): string {
  return [
    'I start and manage **hands**: AI agents (Claude, Codex or agy), each with its own Zulip bot, working in the topic where you start them.',
    'Mention me at the start of a message (or DM me) with a command:',
    '',
    ...COMMAND_HELP.filter((c) => c.top).map((c) => `- ${code(c.examples[0])} — ${c.summary}`),
    '',
    '**More**',
    '',
    '- `help spawn` — details for one command',
    '- `help engines` — model names, engines, efforts',
    `- All commands: ${commandList()}`,
  ].join('\n');
}

export function commandPage(c: CommandHelp): string {
  return [
    `**${c.name}** — ${c.summary}`,
    code(c.usage),
    ...(c.details?.length ? ['', ...c.details.map((d) => `- ${d}`)] : []),
    ...(c.aliases?.length ? ['', `Also: ${c.aliases.map(code).join(', ')}`] : []),
    '',
    `Example${c.examples.length > 1 ? 's' : ''}:`,
    '',
    ...c.examples.map((e) => `- ${code(e)}`),
  ].join('\n');
}

export { listedCodexModels };

export function enginesHelp(): string {
  const efforts = (list: readonly string[]) => [...list, EFFORT_DEFAULT].join(', ');
  const agyNames = agyShortNames();
  const agyExample = agyNames.find((n) => resolveAgyShortName(`${n}-high`));
  return [
    '**Engines** — the model name picks one. Force it with `engine=claude`, `engine=codex` or `engine=agy`.',
    '',
    '**Claude** — Claude names, and any name not matched below; one naming an agy or Codex model needs `engine=claude`',
    '',
    `- Names: ${Object.keys(MODEL_ALIASES).map(code).join(', ')}, or a full id like ${code(Object.values(MODEL_ALIASES)[0])}`,
    `- Effort: ${efforts(EFFORT_LEVELS)}`,
    '- Older models take fewer efforts — see `models`',
    '',
    `**Codex** — names starting with ${code(ENGINE_PREFIX.codex)}`,
    '',
    `- Known: ${listedCodexModels().map(code).join(', ')}; other ${code(`${ENGINE_PREFIX.codex}*`)} names are passed on`,
    `- Effort: ${efforts(CODEX_EFFORTS)} — Codex decides what each model takes`,
    '',
    `**agy** (Antigravity) — names starting with ${code(ENGINE_PREFIX.agy)}, or a short name`,
    '',
    `- Short names: ${agyNames.map(code).join(', ')}`,
    `- Effort: ${efforts(AGY_EFFORTS)} — each model offers some of these`,
    ...(agyExample ? [`- ${code(`${agyExample} effort=high`)} runs ${code(resolveAgyShortName(`${agyExample}-high`)!)}`] : []),
    '- Without `effort=`, agy picks; the hand\'s name shows the effort it picked',
    '',
    '`effort=default` lets the engine choose. Full table: `models`',
  ].join('\n');
}

/**
 * The reply to a `help` command. A command that did not parse gets one line:
 * the reason and where to read more.
 */
export function helpReply(cmd: { topic?: string; error?: string; unknownVerb?: boolean }): string {
  const topic = cmd.topic?.toLowerCase();
  if (cmd.error) {
    const name = topic && commandHelp(topic)?.name;
    return `${cmd.error.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ')} — see ${code(name ? `help ${name}` : 'help')}`;
  }
  let body: string;
  if (topic === 'engines' || topic === 'engine') body = enginesHelp();
  else if (topic) {
    const c = commandHelp(topic);
    body = c ? commandPage(c) : `No help for ${code(topic)}. Commands: ${commandList()}, and \`help engines\`.`;
  } else body = overviewHelp();
  return body;
}
