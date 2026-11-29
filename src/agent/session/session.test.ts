import test from 'node:test';
import assert from 'node:assert/strict';
import { SessionLog, divergence } from './session.js';
import { SUMMARY_MARKER, type SessionEvent } from './log.js';

function fixedLog(): SessionLog {
  let clock = 0;
  return new SessionLog(() => (clock += 1));
}

test('events are recorded in the order they were appended', () => {
  const log = fixedLog();
  log.turnStart(1);
  log.user('hello');
  log.assistant('hi');
  log.turnEnd(1, 'done');
  assert.deepEqual(log.all().map((e) => e.type), [
    'turn/start', 'user/message', 'assistant/message', 'turn/end',
  ]);
});

test('timestamps come from the injected clock, not wall time', () => {
  // A log with real timestamps cannot be compared in a test; more importantly,
  // a resumed session that re-stamps its events loses the original ordering.
  const log = fixedLog();
  log.user('a');
  log.user('b');
  assert.deepEqual(log.all().map((e) => e.at), [1, 2]);
});

test('the projection is memoised and invalidated on append', () => {
  const log = fixedLog();
  log.user('first');
  const before = log.derive();
  assert.equal(log.derive(), before, 'a second read must not rebuild');
  log.user('second');
  const after = log.derive();
  assert.notEqual(after, before);
  assert.equal(after.messages.length, 2);
});

test('messages() is the projection without the system half', () => {
  const log = fixedLog();
  log.system('you are an agent');
  log.user('hi');
  assert.deepEqual(log.messages().map((m) => m.content), ['hi']);
});

test('assistant is recorded with its tool calls and reasoning', () => {
  const log = fixedLog();
  const calls = [{ id: 'c1', name: 'read_file', arguments: '{}' }];
  log.assistant('', { toolCalls: calls, reasoning: 'why' });
  const [message] = log.messages();
  assert.deepEqual(message.toolCalls, calls);
  assert.equal(message.reasoningContent, 'why');
});

test('an assistant with no tools and no reasoning omits both fields', () => {
  const log = fixedLog();
  log.assistant('plain answer');
  const [message] = log.messages();
  assert.equal('toolCalls' in message, false);
  assert.equal('reasoningContent' in message, false);
});

test('a compaction replaces the projection rather than appending to it', () => {
  const log = fixedLog();
  log.user('long transcript');
  log.assistant('long reply');
  log.compaction('the short version', 2);
  log.user('next');
  assert.deepEqual(log.messages(), [
    { role: 'assistant', content: `${SUMMARY_MARKER} the short version` },
    { role: 'user', content: 'next' },
  ]);
});

test('a tool result with no call still records', () => {
  const log = fixedLog();
  log.toolResult('orphan', true, 'output');
  const tools = log.messages().filter((m) => m.role === 'tool');
  assert.equal(tools.length, 1);
  assert.equal(tools[0].content, 'output');
});

test('size counts events, not messages', () => {
  // The boundary events are half the log. A size that counted messages would
  // report a long session as short.
  const log = fixedLog();
  log.turnStart(1);
  log.stepStart(1, 1, 'm');
  log.user('hi');
  log.turnEnd(1, 'done');
  assert.equal(log.size, 4);
  assert.equal(log.messages().length, 1);
});

// --- the double-write check -----------------------------------------------

test('divergence is null when the array and the projection agree', () => {
  const log = fixedLog();
  log.user('a');
  log.assistant('b');
  assert.equal(divergence(log.messages(), log.messages()), null);
});

test('divergence names the first index that differs', () => {
  // Reporting only "different" would not identify the write site that was not
  // converted; the index is the whole point.
  const log = fixedLog();
  log.user('a');
  log.assistant('b');
  const array = [{ role: 'user', content: 'a' } as any, { role: 'assistant', content: 'WRONG' } as any];
  const found = divergence(array, log.messages());
  assert.ok(found);
  assert.equal(found.index, 1);
  assert.equal((found.actual as any).content, 'b');
});

test('divergence reports a missing tail on either side', () => {
  const long = [{ role: 'user', content: 'a' } as any, { role: 'user', content: 'b' } as any];
  const short = [{ role: 'user', content: 'a' } as any];
  const missing = divergence(long, short);
  assert.ok(missing);
  assert.equal(missing.index, 1);
  assert.equal(missing.side, 'array');

  const extra = divergence(short, long);
  assert.ok(extra);
  assert.equal(extra.index, 1);
  assert.equal(extra.side, 'projection');
});

test('divergence compares by value, not by reference', () => {
  // The double write builds two separate objects. A reference comparison would
  // report every message as divergent.
  const left = [{ role: 'user', content: 'a' } as any];
  const right = [{ role: 'user', content: 'a' } as any];
  assert.equal(divergence(left, right), null);
});

test('divergence catches a reordered pair', () => {
  const left = [{ role: 'user', content: 'a' } as any, { role: 'assistant', content: 'b' } as any];
  const right = [{ role: 'assistant', content: 'b' } as any, { role: 'user', content: 'a' } as any];
  const found = divergence(left, right);
  assert.ok(found);
  assert.equal(found.index, 0);
});

test('an event appended after a read is reflected by the next read', () => {
  // The memo is invalidated on append; a stale projection is how a loop sends
  // the previous step's messages.
  const log = fixedLog();
  log.user('a');
  assert.equal(log.derive().messages.length, 1);
  log.user('b');
  assert.equal(log.derive().messages.length, 2);
});

test('the log is append-only from the caller side', () => {
  const log = fixedLog();
  log.user('a');
  const view = log.all() as SessionEvent[];
  // `all()` hands out the live array for persistence. The caller must not
  // rewrite history through it, and this test documents that the array is live
  // rather than a copy — so the rule is "append, never mutate".
  assert.equal(view.length, 1);
});
