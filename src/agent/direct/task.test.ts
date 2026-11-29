import test from 'node:test';
import assert from 'node:assert/strict';
import { taskRoute, type TaskRouteDeps } from './task.js';

/** A steering queue with the same shape the real one has. */
function fakeSteering(initial: Record<string, Array<{ id: string; text: string }>> = {}) {
  const queues = new Map(Object.entries(initial));
  const active: string[] = Object.keys(initial);
  return {
    activeTasks: active,
    push(taskId: string, _sessionId: string, text: string) {
      const list = queues.get(taskId) || [];
      const id = `q${list.length + 1}`;
      list.push({ id, text });
      queues.set(taskId, list);
      return { ok: true, queued: list.length, id };
    },
    list: (taskId: string) => [...(queues.get(taskId) || [])],
    pending: (taskId: string) => (queues.get(taskId) || []).length,
    remove(taskId: string, id: string) {
      const list = queues.get(taskId) || [];
      const at = list.findIndex((e) => e.id === id);
      if (at < 0) return false;
      list.splice(at, 1);
      queues.set(taskId, list);
      return true;
    },
  };
}

function deps(overrides: Partial<TaskRouteDeps> = {}): TaskRouteDeps {
  return {
    libraryFor: () => ({
      load: async () => undefined,
      flush: async () => undefined,
      add: () => ({ id: 'r1', text: 'a rule' }),
      remove: () => true,
      list: () => [{ id: 'r1', text: 'a rule' }],
    }),
    steering: fakeSteering(),
    gateFor: () => undefined,
    record: async () => undefined,
    skillsDir: () => '/tmp/skills',
    skills: {
      list: () => [{ name: 's1', description: 'd1', tags: [], source: 'builtin' }],
      save: (name, content) => ({ name, description: content.slice(0, 10), source: 'manual' }),
      remove: () => true,
    },
    ...overrides,
  } as TaskRouteDeps;
}

test('a tool this module does not own returns null, not a failure', async () => {
  // The caller keeps its own dispatch on `null`. Returning a failure here would
  // make every unowned route look like a broken one.
  assert.equal(await taskRoute('workspace_read', {}, deps()), null);
  assert.equal(await taskRoute('finish', {}, deps()), null);
});

test('steering queues text and returns the whole queue', async () => {
  const result = await taskRoute('task_steer', { task_id: 't1', text: 'stop' }, deps());
  assert.ok(result);
  assert.equal(result.success, true);
  const body = JSON.parse(result.result);
  // The browser renders this list, so it must be the server's truth rather than
  // an optimistic echo of what was sent.
  assert.equal(body.pending.length, 1);
  assert.equal(body.pending[0].text, 'stop');
});

test('steering without a task id is refused', async () => {
  const result = await taskRoute('task_steer', { text: 'stop' }, deps());
  assert.equal(result?.success, false);
  assert.match(result!.error, /task_id required/);
});

test('a cancel that removed the entry reports the undo, not an application', async () => {
  const d = deps({ steering: fakeSteering({ t1: [{ id: 'q1', text: 'stop' }] }) });
  const result = await taskRoute('task_steer_cancel', { task_id: 't1', id: 'q1' }, d);
  const body = JSON.parse(result!.result);
  assert.equal(body.removed, true);
  assert.equal(body.applied, false);
});

test('a cancel on a drained entry succeeds and says it was already applied', async () => {
  // `remove` returning false has two causes. The task still being active is the
  // one that means the text *was* applied — reporting it as a failure put a
  // conflict blob in the composer for an action that had succeeded.
  const d = deps({ steering: fakeSteering({ t1: [] }) });
  const result = await taskRoute('task_steer_cancel', { task_id: 't1', id: 'q9' }, d);
  assert.equal(result?.success, true);
  const body = JSON.parse(result!.result);
  assert.equal(body.removed, false);
  assert.equal(body.applied, true);
});

test('a cancel on a task that is not running here fails honestly', async () => {
  const result = await taskRoute('task_steer_cancel', { task_id: 'gone', id: 'q1' }, deps());
  assert.equal(result?.success, false);
  assert.match(result!.error, /not running on this executor/);
});

test('a ledger edit on a task this executor is running recomputes the score', async () => {
  // The rate follows the rows; deleting every row is 0%, never the old score.
  const gate = {
    ledger: { current: { intents: [] as any[], completionRate: 99 } },
    setIntents(rows: any[]) {
      gate.ledger.current = { intents: rows, completionRate: rows.length ? 50 : 0 };
      return { problems: [] };
    },
  };
  const result = await taskRoute('intent_edit', { task_id: 't1', intents: [] }, deps({ gateFor: () => gate }));
  assert.equal(result?.success, true);
  const body = JSON.parse(result!.result);
  assert.equal(body.completionRate, 0, 'an edit that removes every row cannot buy a score');
});

test('a ledger edit on a finished task is refused with a reason', async () => {
  const result = await taskRoute('intent_edit', { task_id: 'old', intents: [] }, deps());
  assert.equal(result?.success, false);
  assert.match(result!.error, /read-only/);
});

test('a malformed ledger edit is refused before the lifecycle is consulted', async () => {
  // Ordering matters: a request with no task id should not be answered with a
  // story about a task that was never named.
  const result = await taskRoute('intent_edit', { intents: [] }, deps());
  assert.match(result!.error, /task_id required/);
  const wrongShape = await taskRoute('intent_edit', { task_id: 't1', intents: 'nope' }, deps());
  assert.match(wrongShape!.error, /intents must be an array/);
});

test('library_admin adds a rule and returns the new list', async () => {
  const result = await taskRoute('library_admin', { action: 'add', text: 'use tabs' }, deps());
  assert.equal(result?.success, true);
  assert.ok(JSON.parse(result!.result).rules.length >= 1);
});

test('library_admin refuses an add that produced no rule', async () => {
  const d = deps({
    libraryFor: () => ({
      load: async () => undefined,
      flush: async () => undefined,
      add: () => undefined,
      remove: () => false,
      list: () => [],
    }),
  });
  const result = await taskRoute('library_admin', { action: 'add', text: '' }, d);
  assert.equal(result?.success, false);
  assert.match(result!.error, /empty rule/);
});

test('library_admin reports a failure instead of throwing', async () => {
  const d = deps({
    libraryFor: (() => { throw new Error('disk on fire') }) as any,
  });
  const result = await taskRoute('library_admin', { action: 'list' }, d);
  assert.equal(result?.success, false);
  assert.match(result!.error, /disk on fire/);
});

test('skills_admin lists from the configured directory', async () => {
  const result = await taskRoute('skills_admin', { action: 'list' }, deps({ skillsDir: () => '/custom' }));
  const body = JSON.parse(result!.result);
  assert.equal(body.dir, '/custom');
  assert.equal(body.skills[0].name, 's1');
});

test('skills_admin delete reports a missing skill rather than claiming success', async () => {
  const result = await taskRoute('skills_admin', { action: 'delete', name: 'ghost' }, deps({
    skills: { list: () => [], save: () => ({ name: '', description: '' }), remove: () => false },
  }));
  assert.equal(result?.success, false);
  assert.match(result!.error, /ghost/);
});

test('skills_admin names an unknown action instead of defaulting to list', async () => {
  const result = await taskRoute('skills_admin', { action: 'destroy' }, deps());
  assert.equal(result?.success, false);
  assert.match(result!.error, /unknown skills_admin action: destroy/);
});
