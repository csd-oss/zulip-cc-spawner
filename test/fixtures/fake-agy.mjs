#!/usr/bin/env node
// Scripted stand-in for `agy acp` (and `agy --version`): JSON-RPC 2.0 over
// stdio, shaped like the ACP surface observed in the agy prototype. Never
// calls a provider. State lives in $HOME (the spawner's agyHome):
//   log.jsonl     every message received + events, for assertions
//   sessions.json known session ids → turn history (survives restarts)
//   fail-load     present ⇒ session/load fails
//   auth-required present ⇒ session/new fails with ACP auth_required (-32000)
//   fail-set-model present ⇒ session/set_model fails (-32601)
//   models.json    optional ["id", …] replacing the agy 1.5.21 model list
//   accept-any-model present ⇒ session/set_model takes ids it does not list
// Flags: `--dangerously-skip-permissions` ⇒ no session/request_permission is
// ever sent (agy auto-approves); `--disable-telemetry` is accepted.
// Prompt markers: PERMISSION, DIE, WAIT<ms>, SLOW (honors cancel), STALL<ms>
// (no events, honors cancel), HANG (no events, ignores cancel, never answers),
// TRICKLE<n>x<ms> (n updates, one every <ms>, honors cancel), FAILTOOL (a
// tool call that fails), BIGUSAGE (a long usage reply), TOOLSILENT<ms> (a
// tool call in progress, no events for <ms>, honors cancel, then completed
// or — if cancelled — failed), LEAVEPENDING (a tool call that is never
// completed), BACKGROUND (leaves a `sleep` running in its process group),
// STUBBORN (from then on ignores SIGTERM and stdin EOF: only SIGKILL ends
// it), ORPHAN (never answers, ignores cancel; as it is being terminated it
// still reports a pending tool call, its failure and a permission request),
// BIGONCANCEL (answers a cancel with an over-long line), FAILS<code> (the
// prompt is answered with that JSON-RPC error), INTERNAL (with one that says
// what happened in `data` only), REFUSED (stopReason refusal).
// Every `spawn` entry lists the pids of earlier acp children (and their
// BACKGROUND processes) still alive at that moment.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const home = process.env.HOME;
const logFile = join(home, 'log.jsonl');
const sessionsFile = join(home, 'sessions.json');
const log = (o) => appendFileSync(logFile, JSON.stringify({ pid: process.pid, t: Date.now(), ...o }) + '\n');
const sessions = () => (existsSync(sessionsFile) ? JSON.parse(readFileSync(sessionsFile, 'utf8')) : {});
const saveSessions = (s) => writeFileSync(sessionsFile, JSON.stringify(s));

if (process.argv[2] === '--version') {
  log({ ev: 'version' });
  console.log('agy 9.9.9-fake');
  process.exit(0);
}
if (process.argv[2] !== 'acp') {
  console.error('fake agy: only `acp` and `--version`');
  process.exit(2);
}
const earlier = existsSync(logFile)
  ? readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.ev === 'spawn' || l.ev === 'background').map((l) => l.child ?? l.pid)
  : [];
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code !== 'ESRCH'; } };
log({ ev: 'spawn', alive: earlier.filter(isAlive), argv: process.argv.slice(2), cwd: process.cwd(),
  env: { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME } });

// As listed by agy 1.5.21 over ACP (session/new), default gemini-4-neon-high.
const LIVE_IDS = [
  'gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh',
  'gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high',
  'gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh',
  'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon',
  'claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high',
  'claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high',
];
const ids = existsSync(join(home, 'models.json')) ? JSON.parse(readFileSync(join(home, 'models.json'), 'utf8')) : LIVE_IDS;
const DEFAULT_MODEL = ids.includes('gemini-4-neon-high') ? 'gemini-4-neon-high' : ids[0];
const skipPermissions = process.argv.includes('--dangerously-skip-permissions');
const modelsFile = join(home, 'session-models.json');
const sessionModels = () => (existsSync(modelsFile) ? JSON.parse(readFileSync(modelsFile, 'utf8')) : {});
const models = (sid) => ({ availableModels: ids.map((modelId) => ({ modelId, name: modelId })), currentModelId: sessionModels()[sid] ?? DEFAULT_MODEL });
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waiting = new Map();
let cancelled = false;
let nextReq = 1;
let stubborn = false;
let bigOnCancel = false;
/** What an ORPHAN prompt still sends while its process is being terminated. */
let lastWords;

function ask(method, params) {
  const id = `req-${nextReq++}`;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => send({ id, result });
  const fail = (code, message, data) => send({ id, error: { code, message, data } });
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } }, authMethods: [] });
    case 'session/new': {
      if (existsSync(join(home, 'auth-required'))) return fail(-32000, 'Authentication required');
      const s = sessions();
      const sessionId = `sess-${Object.keys(s).length + 1}`;
      s[sessionId] = [];
      saveSessions(s);
      return reply({ sessionId, models: models(sessionId), modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }] } });
    }
    case 'session/load': {
      const s = sessions();
      if (existsSync(join(home, 'fail-load')) || !s[params.sessionId]) return fail(-32002, `session ${params.sessionId} not found`);
      // Replay of history happens before the response (ACP load semantics).
      for (const turn of s[params.sessionId]) update(params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: turn } });
      update(params.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED HISTORY\n' } });
      return reply({ models: models(params.sessionId) });
    }
    case 'session/set_model':
      if (existsSync(join(home, 'fail-set-model'))) return fail(-32601, 'method not found: session/set_model');
      if (!ids.includes(params.modelId) && !existsSync(join(home, 'accept-any-model'))) return fail(-32602, `unknown model ${params.modelId}`);
      writeFileSync(modelsFile, JSON.stringify({ ...sessionModels(), [params.sessionId]: params.modelId }));
      return reply({});
    case 'session/prompt': {
      const text = params.prompt.map((b) => b.text ?? '').join('');
      const sid = params.sessionId;
      const s = sessions();
      if (!s[sid]) return fail(-32002, 'unknown session');
      s[sid].push(text);
      saveSessions(s);
      log({ ev: 'prompt-start', text });
      cancelled = false;
      update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo: ${text.split('\n')[0]} (turn ${s[sid].length})\n` } });
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read file', kind: 'read', status: 'pending' });
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
      update(sid, { sessionUpdate: 'usage_update', used: 10 * s[sid].length, size: 1000 });
      if (text.includes('STUBBORN')) stubborn = true;
      if (text.includes('BIGONCANCEL')) bigOnCancel = true;
      if (text.includes('BACKGROUND')) {
        const bg = spawn('sleep', ['600'], { stdio: 'ignore' });
        log({ ev: 'background', child: bg.pid });
      }
      if (text.includes('LEAVEPENDING')) update(sid, { sessionUpdate: 'tool_call', toolCallId: 'left', title: 'Never finished', status: 'pending' });
      const failing = text.match(/FAILS(-\d+)/);
      if (failing) return fail(Number(failing[1]), 'Resource exhausted. Try again later (see https://x.y)');
      if (text.includes('INTERNAL')) return fail(-32603, 'Internal error', { details: 'You have used up your quota. See https://x.y' });
      if (text.includes('REFUSED')) return reply({ stopReason: 'refusal' });
      if (text.includes('DIE')) { log({ ev: 'die' }); process.exit(3); }
      if (text.includes('PERMISSION') && skipPermissions) {
        log({ ev: 'permission-skipped' });
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'permission: auto-approved\n' } });
      } else if (text.includes('PERMISSION')) {
        const answer = await ask('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 't2', title: 'Run shell: ls', kind: 'execute' },
          options: [
            { optionId: 'opt-allow-once', name: 'Allow', kind: 'allow_once' },
            { optionId: 'opt-allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'opt-reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        });
        log({ ev: 'permission-answer', answer });
        update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `permission: ${answer?.outcome?.optionId ?? answer?.outcome?.outcome}\n` } });
      }
      if (text.includes('FAILTOOL')) {
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Run shell: make `all`', kind: 'execute', status: 'in_progress' });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: 'failed' });
      }
      const wait = text.match(/WAIT(\d+)/);
      if (wait) await sleep(Number(wait[1]));
      const silent = text.match(/TOOLSILENT(\d+)/);
      if (silent) {
        update(sid, { sessionUpdate: 'tool_call', toolCallId: 't4', title: 'Run shell: npm test', kind: 'execute', status: 'in_progress' });
        const end = Date.now() + Number(silent[1]);
        while (Date.now() < end && !cancelled) await sleep(10);
        log({ ev: 'tool-silent-end', cancelled });
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't4', status: cancelled ? 'failed' : 'completed' });
      }
      if (text.includes('HANG')) { log({ ev: 'hang' }); return; }
      if (text.includes('ORPHAN')) {
        lastWords = () => {
          update(sid, { sessionUpdate: 'tool_call', toolCallId: 'stale', title: 'Old job', status: 'pending' });
          update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'stale', status: 'failed' });
          send({ id: `req-${nextReq++}`, method: 'session/request_permission', params: { sessionId: sid, toolCall: { toolCallId: 'stale2', title: 'Old shell' }, options: [{ optionId: 'opt-reject-once', kind: 'reject_once' }] } });
          log({ ev: 'last-words' });
        };
        log({ ev: 'hang' });
        return;
      }
      const stall = text.match(/STALL(\d+)/);
      if (stall) {
        const end = Date.now() + Number(stall[1]);
        while (Date.now() < end && !cancelled) await sleep(10);
      }
      const trickle = text.match(/TRICKLE(\d+)x(\d+)/);
      if (trickle) {
        for (let i = 0; i < Number(trickle[1]) && !cancelled; i++) {
          await sleep(Number(trickle[2]));
          update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `tick ${i}\n` } });
        }
      }
      if (text.includes('SLOW')) {
        for (let i = 0; i < 100 && !cancelled; i++) await sleep(50);
      }
      log({ ev: 'prompt-end', text, cancelled });
      const usage = text.includes('BIGUSAGE')
        ? { inputTokens: 123456, outputTokens: 7890, totalTokens: 131346, cachedReadTokens: 100000, thoughtTokens: 4321, perModel: { 'gemini-4-hydrogen-high': { inputTokens: 123456, outputTokens: 7890, note: 'x'.repeat(200) } } }
        : { inputTokens: 1, outputTokens: 2 };
      return reply({ stopReason: cancelled ? 'cancelled' : 'end_turn', usage });
    }
    default:
      return fail(-32601, `method not found: ${method}`);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    log({ ev: 'recv', msg });
    if (msg.method === undefined && waiting.has(msg.id)) {
      const resolve = waiting.get(msg.id);
      waiting.delete(msg.id);
      resolve(msg.result ?? { error: msg.error });
    } else if (msg.method === 'session/cancel') {
      log({ ev: 'cancel' });
      cancelled = true;
      if (bigOnCancel) process.stdout.write('x'.repeat(5000) + '\n');
    } else if (msg.id !== undefined) {
      void handle(msg);
    }
  }
});
// Late frames go out before the exit, as a real process would flush them.
const ending = () => { lastWords?.(); lastWords = undefined; if (!stubborn) process.stdout.write('', () => process.exit(0)); };
process.stdin.on('end', () => { log({ ev: 'stdin-end' }); ending(); });
process.on('SIGTERM', () => { log({ ev: 'sigterm' }); ending(); });
// STUBBORN: stays up with stdin closed, until a signal it cannot ignore.
process.stdin.on('end', () => { if (stubborn) setInterval(() => {}, 1000); });
