import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { settleTurn, type SettleTurnDeps } from './settle.js';

async function workspace(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'settle-'));
}

function deps(over: Partial<SettleTurnDeps> = {}): SettleTurnDeps & { rows: any[]; ended: any[]; handoffs: Map<string, string> } {
  const rows: any[] = [];
  const ended: any[] = [];
  const handoffs = new Map<string, string>();
  const base: SettleTurnDeps = {
    taskId: 't1',
    sessionId: 's1',
    prompt: 'do the thing',
    cwd: os.tmpdir(),
    depth: 0,
    result: 'the answer',
    truncatedTurns: 0,
    humanTakeover: false,
    stop: 'finished',
    delivery: { toolCalls: 0, mutations: 0, refusals: { platform: 0, target: 0 }, status: 'ok' },
    completionRate: 100,
    gateMode: '',
    caller: 'agent',
    planBlock: '',
    extractHandoff: async () => '{"artifacts":[],"outcome":"ok","limitations":""}',
    report: () => ({ status: 'success', reasons: [], evidence: [] }),
    recordGateRow: async (row) => { rows.push(row) },
    taskEnd: (payload) => { ended.push(payload) },
    handoffs,
  };
  return Object.assign(base, over, { rows, ended, handoffs });
}

test('a truncation notice is appended once and names the count', async () => {
  const result = await settleTurn(deps({ truncatedTurns: 2 }));
  assert.match(result, /truncated by the model's output limit in 2 place/);
});

test('no truncation means the result is returned unchanged', async () => {
  assert.equal(await settleTurn(deps()), 'the answer');
});

test('a handoff that parses is stored as JSON', async () => {
  const d = deps({ caller: 'life', extractHandoff: async () => '```json\n{"artifacts":[{"path":"a.txt","usage":"read"}],"outcome":"ok","limitations":""}\n```' });
  await settleTurn(d);

  const stored = JSON.parse(String(d.handoffs.get('t1')));
  assert.equal(stored.artifacts[0].path, 'a.txt');
});

test('a handoff that fails still stores one, so the caller can tell it apart from "nothing"', async () => {
  const d = deps({ caller: 'life', extractHandoff: async () => 'not json at all' });
  await settleTurn(d);

  const stored = JSON.parse(String(d.handoffs.get('t1')));
  assert.deepEqual(stored.artifacts, []);
  assert.match(stored.outcome, /could not be extracted/);
});

test('a non-life caller gets no handoff extraction at all', async () => {
  let called = 0;
  const d = deps({ caller: 'agent', extractHandoff: async () => { called += 1; return '{}' } });
  await settleTurn(d);
  assert.equal(called, 0);
  assert.equal(d.handoffs.size, 0);
});

test('a subtask does not write workspace notes, however deep the tree', async () => {
  const cwd = await workspace();
  await settleTurn(deps({ cwd, depth: 1, result: 'sub' }));
  const notes = await fs.readdir(path.join(cwd, '.0kay-agent')).catch(() => []);
  assert.deepEqual(notes, [], 'a child task must not write the parent workspace memory');
});

test('a top-level task records memory, review and plan notes', async () => {
  const cwd = await workspace();
  await settleTurn(deps({ cwd, planBlock: '- [x] did it' }));

  const dir = path.join(cwd, '.0kay-agent');
  const names = await fs.readdir(dir);
  assert.ok(names.some((name) => name.includes('memory')));
  assert.ok(names.some((name) => name.includes('review')));
  assert.ok(names.some((name) => name.includes('plan')));
});

test('the gate row is written only when the gate mode is on', async () => {
  const off = deps({ gateMode: '' });
  await settleTurn(off);
  assert.equal(off.rows.length, 0);

  const on = deps({ gateMode: 'full' });
  await settleTurn(on);
  assert.equal(on.rows.length, 1);
  assert.equal(on.rows[0].kind, 'delivery-gate');
});

test('a plugin that throws on taskEnd does not fail the task', async () => {
  const d = deps({ taskEnd: () => { throw new Error('plugin exploded') } });
  const result = await settleTurn(d);
  assert.equal(result, 'the answer');
});

test('a takeover is reported to the plugin as rejected, not success', async () => {
  const d = deps({ humanTakeover: true, completionRate: 40 });
  await settleTurn(d);
  assert.deepEqual(d.ended, [{ taskId: 't1', status: 'rejected', completion: 40 }]);
});

test('a run that produced nothing is not closed as a success', async () => {
  // The model stopped without answering and without calling a tool. The answer
  // text is replaced by a note, so the row is the only place this can be seen —
  // and a green row here is a lie the task list repeats.
  const d = deps({ result: '', stop: 'no_answer', delivery: { toolCalls: 0, mutations: 0, refusals: { platform: 0, target: 0 } } });
  const result = await settleTurn(d);
  assert.match(result, /No answer text/, 'the note still replaces the blank turn');
  assert.deepEqual(d.ended.map((e: any) => e.status), ['failed']);
});

test('a run that called tools and wrote nothing is still a success', async () => {
  // It did something. The note tells the reader to look at the trace; failing
  // the task would punish a legitimate tool-then-stop ending.
  const d = deps({ result: '', stop: 'finished', delivery: { toolCalls: 3, mutations: 1, refusals: { platform: 0, target: 0 } } });
  await settleTurn(d);
  assert.deepEqual(d.ended.map((e: any) => e.status), ['success']);
});

test('a cancelled run is reported as cancelled, not success', async () => {
  const d = deps({ stop: 'aborted', abortReason: 'task_cancelled' });
  await settleTurn(d);
  assert.deepEqual(d.ended.map((e: any) => e.status), ['cancelled']);
});

test('a loop that hit its own ceiling without an answer did not deliver', async () => {
  // Ceiling and overflow are the loop's limits rather than the model's choice,
  // and a turn that ends there with no answer has nothing to report.
  const silent = deps({ result: '', stop: 'ceiling', delivery: { toolCalls: 4, mutations: 0, refusals: { platform: 0, target: 0 } } });
  await settleTurn(silent);
  assert.deepEqual(silent.ended.map((e: any) => e.status), ['failed']);

  // With an answer it is a success: the model delivered despite the ceiling.
  const answered = deps({ result: 'the answer', stop: 'ceiling' });
  await settleTurn(answered);
  assert.deepEqual(answered.ended.map((e: any) => e.status), ['success']);
});

test('a failing note writer does not fail the task', async () => {
  // A cwd that cannot be written to: notes are a log, not a deliverable.
  const d = deps({ cwd: '\0invalid-path' });
  assert.equal(await settleTurn(d), 'the answer');
});

test('a turn with no answer text is explained instead of being returned blank', async () => {
  const d = deps({
    result: '',
    stop: 'budget',
    budget: 7,
    delivery: { toolCalls: 7, mutations: 2, refusals: { platform: 0, target: 1 }, status: 'thin' },
  });
  const result = await settleTurn(d);
  assert.match(result, /^_\(No answer text\./, 'the absence of an answer leads, so it is not read as one');
  assert.match(result, /reached its step budget of 7/);
  assert.match(result, /7 tool calls ran, 2 of which changed files/);
  assert.match(result, /1 call was refused by the target/);
  assert.match(result, /Delivery verdict: thin/);
});

test('a turn that did answer is left alone', async () => {
  const result = await settleTurn(deps({ result: 'the answer' }));
  assert.equal(result, 'the answer');
  assert.ok(!result.includes('No answer text'));
});

test('an empty answer is not also told it was truncated', async () => {
  // The truncation notice talks about "the answer". With no answer, it would
  // describe the note that replaced it.
  const d = deps({ result: '', truncatedTurns: 2, stop: 'budget', budget: 3 });
  const result = await settleTurn(d);
  assert.ok(!/truncated by the model's output limit/.test(result), result);
  assert.match(result, /No answer text/);
});

test('a cancelled turn says who cancelled it', async () => {
  // "It was cancelled" without the cause is the same sentence whether the
  // operator paused, deleted the task or the process is shutting down — and the
  // next thing to do differs in all three.
  const result = await settleTurn(deps({
    result: '',
    stop: 'aborted',
    abortReason: 'The task was paused. The direction returns to the frontier.',
  }));
  assert.match(result, /cancelled: The task was paused/);
});
