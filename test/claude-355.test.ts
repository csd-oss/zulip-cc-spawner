import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { classifyStartup, keysForYes } from '../src/launcher.js';
import { parseModelMenu } from '../src/model-switch.js';
import {
  captureText, dialogSig, formatQuestionPost, injectAnswer, openToolUses, parseAnswerSpec, parseDialogPane, PartialAnswerError, requestKey, reviewShows,
  type AskState, type OpenToolUse, type PaneDialog, type PendingQ, type PendingQuestion,
} from '../src/question.js';
import type { BotEntry } from '../src/registry.js';

const dir = new URL('./fixtures/claude-2.1.355/', import.meta.url);
const file = (name: string) => readFileSync(new URL(name, dir), 'utf8');
const plain = (name: string) => file(`${name}.txt`);
const styled = (name: string) => file(`${name}.styled.txt`);
const calls = (name: string) => openToolUses(file(`${name}.transcript.jsonl`));
/** The call of the perm-* prompt, pending. */
const LAB_CALL: OpenToolUse[] = openToolUses(file('lab.transcript.jsonl').split('\n').filter((l) => l.includes('"name": "Bash"')).join('\n'));

function question(pane: string, open: OpenToolUse[] = []): PendingQ {
  const d = parseDialogPane(pane, open);
  assert.equal(d.kind, 'question');
  return (d as PaneDialog & { kind: 'question' }).q;
}
const pendingFor = (pane: string, open: OpenToolUse[] = []): PendingQuestion => {
  const d = parseDialogPane(pane, open) as PaneDialog & { kind: 'question' };
  return { sig: dialogSig(d.q), postedAt: '', questions: [d.q], parts: d.parts, messageId: '1' };
};
const entry = { personaName: 'scout', suffix: 'scout', tmuxSession: 'cc-scout' } as unknown as BotEntry;

/** A terminal that goes from capture to capture as the live one did. */
function replay(start: string, steps: Record<string, string>, open: OpenToolUse[] = []) {
  let at = start;
  const keys: string[] = [];
  const press = (k: string) => {
    keys.push(k);
    at = steps[`${at} ${k}`] ?? at;
  };
  return {
    keys,
    term: {
      read: async () => (at === 'gone' ? { kind: 'none' } as PaneDialog : parseDialogPane(styled(at), open)),
      sendKeys: async (...k: string[]) => k.forEach(press),
      sendText: async (t: string) => press(`text:${t}`),
    },
  };
}

test('2.1.355: a styled capture reads as the plain one', () => {
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.styled.txt'))) {
    const rows = (t: string) => t.replace(/\s+$/, '');
    assert.equal(rows(captureText(file(f))), rows(file(f.replace('.styled', ''))), f);
  }
});

test('2.1.355: the Bash prompt is read through its countdown, and tied to its call where that is on disk', () => {
  const seconds: number[] = [];
  for (const tick of ['001', '060', '120', '180', '210']) {
    const q = question(styled(`hand-${tick}`));
    assert.equal(q.title, 'Bash command');
    assert.deepEqual(q.options.map((o) => o.label), ['Yes', 'No']);
    assert.equal(q.entry, 'list');
    assert.equal(q.terminalWhy, 'unbound');
    seconds.push(q.expiry!.seconds!);
  }
  assert.deepEqual(seconds, [119, 85, seconds[2], seconds[3], 0]);
  for (const name of ['perm-open', 'perm-narrow40', 'perm-no-cursor', 'perm-amend-off']) {
    const q = question(styled(name), LAB_CALL);
    assert.equal(q.toolUseId, LAB_CALL[0].id, name);
    assert.equal(q.entry, 'list', name);
    assert.equal(q.requiresTerminal, undefined, name);
    assert.equal(q.cursor, name === 'perm-no-cursor' ? 2 : 1);
  }
  assert.equal(question(styled('stub-on-disk'), calls('stub-on-disk')).requiresTerminal, undefined);
  assert.equal(parseDialogPane(styled('perm-refused')).kind, 'none');
});

test('2.1.355: a prompt whose call is not on disk yet is for the terminal, and its post says so', () => {
  assert.deepEqual(calls('stub-held'), []);
  assert.equal(calls('stub-held-settled').length, 0);
  const pending = pendingFor(styled('stub-held'));
  assert.equal(pending.questions[0].terminalWhy, 'unbound');
  assert.match(formatQuestionPost(entry, pending, 'CC Spawner'), /No pending call[\s\S]*may not write a call there until its prompt is settled[\s\S]*countdown[\s\S]*requires terminal input/);
});

test('2.1.355: the amended row is a text field, by its footer without "tab to amend"', () => {
  for (const [name, cursor] of [['perm-amend-empty', 1], ['perm-amend-typed', 1]] as const) {
    const q = question(styled(name), LAB_CALL);
    assert.equal(q.entry, 'amend');
    assert.equal(q.cursor, cursor);
    assert.equal(requestKey(q), requestKey(question(styled('perm-open'), LAB_CALL)));
    assert.equal(question(styled(name)).requiresTerminal, true);
  }
  const held = calls('stub-on-disk');
  assert.equal(question(styled('stub-amend-yes'), held).entry, 'amend');
  assert.deepEqual([question(styled('stub-amend-no'), held).entry, question(styled('stub-amend-no'), held).cursor], ['amend', 2]);
  // A footer that says neither is no footer a key is sent on.
  for (const footer of ['shift+tab to amend · esc to cancel', 'tab to complete · esc to cancel', 'ctrl+x z to do a thing · esc to cancel']) {
    const q = question(plain('perm-open').replace(/tab to amend .*/, footer), LAB_CALL);
    assert.equal(q.terminalWhy, 'input', footer);
  }
  assert.equal(question(plain('perm-open').replace(/tab to amend .*/, 'esc to cancel'), LAB_CALL).terminalWhy, 'input');
});

test('2.1.355: an amended prompt is answered by Tab, a look, and the digit', async () => {
  const t = replay('perm-amend-typed', { 'perm-amend-typed Tab': 'perm-amend-off', 'perm-amend-off 2': 'perm-refused' }, LAB_CALL);
  assert.equal(await injectAnswer(t.term, pendingFor(styled('perm-amend-typed'), LAB_CALL), { kind: 'digits', nums: [2] }), undefined);
  assert.deepEqual(t.keys, ['Tab', '2']);
  const stuck = replay('perm-amend-typed', {}, LAB_CALL);
  await assert.rejects(injectAnswer(stuck.term, pendingFor(styled('perm-amend-typed'), LAB_CALL), { kind: 'digits', nums: [2] }), PartialAnswerError);
  assert.deepEqual(stuck.keys, ['Tab']);
});

test('2.1.355: rows it says are hidden make a prompt cut; on a taller pane it is whole', () => {
  const cut = question(styled('stub-hidden-rows'));
  assert.equal(cut.terminalWhy, 'cut');
  assert.notEqual(question(styled('stub-hidden-rows-60')).terminalWhy, 'cut');
  // Its title in the first row does not make up for a row it says is above.
  const rows = styled('stub-hidden-rows-60').split('\n');
  const title = rows.findIndex((r) => captureText(r).trim() === 'Bash command');
  const foot = rows.findLastIndex((r) => r.includes('tab to amend'));
  const top = [...rows.slice(title, foot - 1), ' ↑ 1 more line', ...rows.slice(foot)].join('\n');
  assert.equal(question(top).terminalWhy, 'cut');
  assert.notEqual(question(rows.slice(title).join('\n')).terminalWhy, 'cut');
});

test('2.1.355: other prompts captured with the same footer', () => {
  const sub = question(styled('stub-subagent'), calls('stub-subagent'));
  assert.equal(sub.title, 'Bash command · from the general-purpose agent');
  assert.deepEqual([sub.toolUseId, sub.requiresTerminal, sub.entry], [undefined, undefined, 'list']);
  const write = question(styled('stub-write'));
  assert.equal(write.options.length, 3);
  assert.match(write.options[1].label, /^Yes, and switch to accept edits .*\(shift\+tab\)$/);
  assert.equal(write.requiresTerminal, undefined);
  const reader = question(styled('stub-reader'), calls('stub-reader'));
  assert.deepEqual([reader.entry, reader.typed, reader.requiresTerminal], ['reader', undefined, undefined]);
  assert.equal(question(styled('stub-reader-typed'), calls('stub-reader')).typed, '2');
  assert.equal(question(styled('stub-reader')).terminalWhy, 'unbound');
});

test('2.1.355: questions are read with their parts, options and free-text row', () => {
  const d = parseDialogPane(styled('question-1')) as PaneDialog & { kind: 'question' };
  assert.deepEqual(d.parts, ['Colour', 'Sizes']);
  assert.equal(d.q.question, 'Which colour?');
  assert.deepEqual(d.q.options, [{ label: 'Red', more: 'Choose red' }, { label: 'Green', more: 'Choose green' }]);
  assert.deepEqual([d.q.multiSelect, d.q.textOptionIndex, d.q.requiresTerminal], [false, 3, undefined]);

  const multi = parseDialogPane(styled('question-2-pick2')) as PaneDialog & { kind: 'question' };
  assert.deepEqual(multi.parts, ['Colour', 'Sizes']);
  assert.deepEqual([multi.q.multiSelect, multi.q.ask!.checked, multi.q.requiresTerminal], [true, [1, 3], undefined]);
  assert.deepEqual(multi.q.options.map((o) => o.label), ['S', 'M', 'L']);
  assert.equal(dialogSig(multi.q), dialogSig(question(styled('question-1-digit'))));

  for (const name of ['question-single', 'question-single-narrow40']) {
    const q = question(styled(name));
    assert.deepEqual([q.question, q.options.map((o) => o.label), q.textOptionIndex, q.requiresTerminal], ['Which day?', ['Mon', 'Tue'], 3, undefined]);
  }
  const narrow = parseDialogPane(styled('stub-question-narrow40')) as PaneDialog & { kind: 'question' };
  assert.deepEqual(narrow.parts, ['Door colour', 'Sizes', 'Go on']);
  assert.equal(narrow.q.question, 'Which colour of the many colours that this shop has in store today should the new front door be painted in?');
  assert.match(formatQuestionPost(entry, { sig: '', postedAt: '', questions: [narrow.q] }, 'CC Spawner'), /1\. \*\*A rather long label for the red\*\* — one A rather long label/);
  assert.equal(question(styled('stub-question-narrow40-multi')).requiresTerminal, undefined);
  assert.equal(question(styled('stub-question-gutter')).question, 'Pick one of: 1. alpha 2. beta ────────── Which?');
  for (const name of ['question-submitted', 're-3', 'menu-model', 'menu-esc', 'start-theme', 'start-2', 'start-5', 'start-7']) {
    assert.equal(parseDialogPane(styled(name)).kind, 'none', name);
  }
});

test('2.1.355: a question that asks "Do you want to proceed?" is a question', () => {
  const q = question(styled('stub-question-want'));
  assert.notEqual(q.kind, 'permission');
  assert.equal(q.question, 'Do you want to proceed?');
});

test('2.1.355: a question a digit would not answer is for the terminal', () => {
  for (const [name, why] of [
    ['question-single-other', 'field'], ['stub-question-typed', 'field'], ['stub-question-multi-typed', 'field'],
    ['stub-question-multi-submit', 'input'], ['stub-question-short', 'cut'], ['stub-question-review-unanswered', 'review'],
  ] as const) {
    const q = question(styled(name));
    assert.equal(q.terminalWhy, why, name);
    const post = formatQuestionPost(entry, pendingFor(styled(name)), 'CC Spawner');
    assert.match(post, /requires terminal input: I pass on no answer/);
    assert.doesNotMatch(post, /answer scout/);
  }
  const single = plain('question-single');
  assert.equal(question(single.replace('  ❯ 1.', '    1.')).terminalWhy, 'input');
  assert.equal(question(single.replace('    2. Tue', '    4. Tue')).terminalWhy, 'layout');
  assert.equal(question(single.replace('    2. Tue', '   a row of some other layout\n    2. Tue')).terminalWhy, 'layout');
  assert.equal(question(single.replace('enter to select', 'enter to preview')).terminalWhy, 'input');
  assert.equal(question(single.slice(single.indexOf('  Which day?'))).terminalWhy, 'cut');
  // One notification while someone types there.
  assert.equal(dialogSig(question(styled('question-single-other'))), dialogSig(question(plain('stub-question-typed').replace('Mon it', 'Monday').replace('Tue it', 'Tuesday'))));
});

test('2.1.355: Enter is said to submit the free-text row only with the cursor on it and words in it', () => {
  const post = (name: string) => formatQuestionPost(entry, pendingFor(styled(name)), 'CC Spawner', 'scout');
  const away = question(styled('stub-question-typed-on-option'));
  assert.deepEqual([away.ask!.on, away.ask!.typed, away.terminalWhy], ['option', 'No, cancel this', 'field']);
  for (const name of ['stub-question-typed-on-option', 'question-single-other', 'stub-question-multi-typed', 'stub-question-multi-submit', 'stub-question-short']) {
    assert.doesNotMatch(post(name), /press scout enter/, name);
    assert.match(post(name), /peek scout` shows its screen, `[^`]* press scout <key>` sends it one key/, name);
  }
  assert.match(post('stub-question-typed'), /press scout enter` submits what the free-text row holds/);
});

test('2.1.355: an answer that stops with the cursor off the free-text row does not suggest Enter', async () => {
  for (const [after, hint] of [['stub-question-typed', true], ['stub-question-typed-on-option', false]] as const) {
    // The live sessions differ in the wording of the question and its options.
    const read = (name: string) => parseDialogPane(styled(name)
      .replace('Do you want to proceed?', 'Which day?').replace('Yes', 'Mon').replace(/ No$/m, ' Tue')
      .replace(/Mon it|Approve/, 'Monday').replace(/Tue it|Deny/, 'Tuesday').replace(/ · (.*)Proceed/, ' · $1Day'));
    let at = 'question-single';
    const term = {
      read: async () => read(at),
      sendKeys: async (k: string) => { assert.equal(k, '3'); at = 'question-single-other'; },
      sendText: async () => { at = after; },
    };
    await assert.rejects(injectAnswer(term, pendingFor(styled('question-single')), { kind: 'text', text: 'Thu' }), (err: Error) => {
      assert.match(err.message, /does not show the text as sent.*Enter was not sent/);
      assert.equal(/press <hand> enter/.test(err.message), hint, after);
      return true;
    });
  }
});

test('2.1.355: a single choice is one digit; the free-text row is filled in checked steps', async () => {
  const pick = replay('question-1', { 'question-1 1': 'question-1-digit' });
  assert.match((await injectAnswer(pick.term, pendingFor(styled('question-1')), { kind: 'digits', nums: [1] }))!, /moved to its next question/);
  assert.deepEqual(pick.keys, ['1']);

  const day = pendingFor(styled('question-single'));
  assert.deepEqual(parseAnswerSpec('text: Wed 1', day.questions[0]), { kind: 'text', text: 'Wed 1' });
  // Two live sessions of the same question that differ in the options' descriptions.
  const read = (name: string) => parseDialogPane(styled(name).replace('Mon it', 'Monday').replace('Tue it', 'Tuesday'));
  const keys: string[] = [];
  let at = 'question-single';
  const term = {
    read: async (): Promise<PaneDialog> => (at === 'gone' ? { kind: 'none' } : read(at)),
    sendKeys: async (k: string) => { keys.push(k); at = { 3: 'question-single-other', Enter: 'gone' }[k] ?? at; },
    sendText: async (t: string) => { keys.push(`text:${t}`); at = 'stub-question-typed'; },
  };
  assert.equal(await injectAnswer(term, day, { kind: 'text', text: 'Wed 1' }), undefined);
  assert.deepEqual(keys, ['3', 'text:Wed 1', 'Enter']);

  at = 'question-single';
  keys.length = 0;
  await assert.rejects(injectAnswer(term, day, { kind: 'text', text: 'Thu' }), /does not show the text as sent/);
  assert.deepEqual(keys, ['3', 'text:Thu']);
});

test('2.1.355: a multi-select is ticked as the answer says, left with Right, and its review handed on', async () => {
  const steps = { 'question-1-digit 1': 'question-2-pick', 'question-2-pick 3': 'question-2-pick2', 'question-2-pick2 Right': 'question-review', 'question-review Enter': 'question-submitted' };
  const t = replay('question-1-digit', steps);
  const pending = pendingFor(styled('question-1-digit'));
  const noted: unknown[] = [];
  const submitting = {
    ...t.term,
    answered: (ask: AskState, answer?: string) => void noted.push([ask.part, ask.done, answer]),
    submitReview: async () => (await t.term.sendKeys('Enter'), true),
  };
  assert.equal(await injectAnswer(submitting, pending, { kind: 'digits', nums: [3, 1] }), undefined);
  assert.deepEqual(t.keys, ['1', '3', 'Right', 'Enter']);
  assert.deepEqual(noted, [['Sizes', ['Colour'], 'S, L']]);

  // Ticked at the terminal already: not toggled off again.
  const half = replay('question-2-pick', steps);
  assert.match((await injectAnswer(half.term, pendingFor(styled('question-1-digit')), { kind: 'digits', nums: [1, 3] }))!, /review screen, which I have not submitted/);
  assert.deepEqual(half.keys, ['3', 'Right']);

  const stuck = replay('question-1-digit', {});
  await assert.rejects(injectAnswer(stuck.term, pendingFor(styled('question-1-digit')), { kind: 'digits', nums: [1] }), /not ticked/);
  assert.deepEqual(stuck.keys, ['1']);

  assert.match((parseAnswerSpec('text: XL', pending.questions[0]) as { error: string }).error, /only at its terminal/);
});

test('2.1.355: a multi-select alone is submitted from its Submit row only', async () => {
  const pending = pendingFor(styled('stub-question-multi'));
  assert.equal(pending.questions[0].ask!.tabs, false);
  const steps = { 'stub-question-multi-picked Right': 'stub-question-multi-submit', 'stub-question-multi-submit Enter': 'gone' };
  const t = replay('stub-question-multi-picked', steps);
  assert.equal(await injectAnswer(t.term, pending, { kind: 'digits', nums: [1, 3] }), undefined);
  assert.deepEqual(t.keys, ['Right', 'Enter']);
  const stuck = replay('stub-question-multi-picked', {});
  await assert.rejects(injectAnswer(stuck.term, pending, { kind: 'digits', nums: [1, 3] }), /did not get to the Submit row/);
  assert.deepEqual(stuck.keys, ['Right']);
});

test('2.1.355: the review is submitted only complete and with the cursor on Submit', () => {
  const d = parseDialogPane(styled('question-review'));
  assert.deepEqual(d.kind === 'review' && d.review, { parts: ['Colour', 'Sizes'], rows: ['  Colour:  Red', '  Sizes:   S, L'], cols: 80 });
  const onCancel = plain('question-review').replace('  ❯ 1.', '    1.').replace('    2. Cancel', '  ❯ 2. Cancel');
  assert.equal(question(onCancel).terminalWhy, 'review');
});

test('2.1.355: the part on screen is the one its heading is lit for', () => {
  for (const [name, part, done] of [
    ['question-1', 'Colour', []], ['question-1-digit', 'Sizes', ['Colour']], ['question-2-pick2', 'Sizes', ['Colour', 'Sizes']],
    ['stub-question-narrow40', 'Door colour', []], ['stub-question-narrow40-multi', 'Sizes', ['Door colour']], ['question-single', undefined, []],
  ] as const) {
    const { ask } = question(styled(name));
    assert.deepEqual([ask!.part, ask!.done], [part, done], name);
  }
  assert.equal(question(plain('question-1')).ask!.part, undefined);
  assert.equal(question(styled('question-1').replace('Sizes', 'Colour')).ask!.part, undefined);
});

test('2.1.355: a review is compared answer by answer, over its row breaks', () => {
  const day = (shown: string[], given: string) =>
    reviewShows({ parts: ['Day'], rows: shown.map((row, i) => (i ? '        ' : '  Day:  ') + row), cols: 30 }, new Map([['Day', given]]));
  // A row takes 20 characters here.
  assert.equal(day(['one two'], 'one two'), true);
  assert.equal(day(['one two'], 'one  two'), false);
  assert.equal(day(['one two three four', 'five'], 'one two three four five'), true);
  assert.equal(day(['one two three', 'four five'], 'one two three four five'), false, 'a break where the next word had room');
  assert.equal(day(['one two three four', 'five'], 'one two three fourfive'), false, 'a break that must be a blank');
  assert.equal(day(['a'.repeat(20), 'a'.repeat(5)], 'a'.repeat(25)), true);
  assert.equal(day(['a'.repeat(20), 'a'.repeat(5)], `${'a'.repeat(20)} ${'a'.repeat(5)}`), false, 'a break with or without a blank');
  assert.equal(day(['one two', 'x'], 'one two'), false);
  assert.equal(day(['one two three four'], 'one two three four five'), false);
  assert.equal(reviewShows({ parts: ['Day'], rows: ['  Day:  Mon'], cols: 30 }, new Map()), false);
});

test('2.1.355: a typed text taller than the pane is a cut question', () => {
  assert.equal(question(styled('stub-question-tall')).terminalWhy, 'cut');
});

test('2.1.355: startup choices and the model menu', () => {
  assert.equal(classifyStartup(plain('start-2')), 'api-key');
  assert.deepEqual(keysForYes(plain('start-2'), /Do you want to use this API key\?/i), ['Up', 'Enter']);
  assert.deepEqual(keysForYes(plain('start-3'), /Do you want to use this API key\?/i), ['Enter']);
  assert.equal(classifyStartup(plain('start-5')), 'trust');
  assert.equal(classifyStartup(plain('start-6')), 'trust');
  assert.equal(classifyStartup(plain('start-7')), 'bypass-consent');
  assert.equal(classifyStartup(plain('start-theme')), 'unknown');
  assert.equal(classifyStartup(plain('re-3')), 'ready');
  const menu = parseModelMenu(plain('menu-model'), 'claude')!;
  assert.deepEqual(menu.options.map((o) => o.model).slice(1), ['claude-opus-5-6', 'claude-fable-5-2', 'claude-sonnet-5-6', 'claude-haiku-5-5']);
  assert.equal(menu.options[1].cursor, true);
  assert.equal(parseModelMenu(plain('menu-esc'), 'claude'), undefined);
});
