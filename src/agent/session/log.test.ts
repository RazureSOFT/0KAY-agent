import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveMessages, systemHash, SUMMARY_MARKER, INTERRUPTED_RESULT, type SessionEvent } from './log.js';

/** An event with its timestamp filled in, so a fixture describes rules, not clocks. */
type Stamped = SessionEvent extends infer E ? (E extends { type: string } ? Omit<E, 'at'> & { at?: number } : never) : never;

/** A log with fixed timestamps, so a failure points at a rule rather than a clock. */
function log(...events: Stamped[]): SessionEvent[] {
  return events.map((event, index) => ({ at: index, ...event }) as SessionEvent);
}

test('rule 1: the system message is not part of the messages', () => {
  const derived = deriveMessages(log(
    { type: 'system/message', content: 'you are an agent', hash: 'abc' },
    { type: 'user/message', content: 'hi' },
  ));
  assert.equal(derived.system, 'you are an agent');
  assert.equal(derived.hash, 'abc');
  assert.deepEqual(derived.messages, [{ role: 'user', content: 'hi' }]);
});

test('rule 1: a missing hash is computed rather than left empty', () => {
  const derived = deriveMessages(log({ type: 'system/message', content: 'x', hash: '' }));
  assert.equal(derived.hash, systemHash('x'));
  assert.equal(derived.hash.length, 16);
  // Stable across calls, or the prefix-cache comparison is meaningless.
  assert.equal(systemHash('x'), systemHash('x'));
});

test('rule 1: the last system message wins', () => {
  // A resumed session may carry the prompt it was started with. The projection
  // has to describe the request being made now.
  const derived = deriveMessages(log(
    { type: 'system/message', content: 'old', hash: 'a' },
    { type: 'user/message', content: 'hi' },
    { type: 'system/message', content: 'new', hash: 'b' },
  ));
  assert.equal(derived.system, 'new');
  assert.equal(derived.hash, 'b');
});

test('rule 2: a compaction summary replaces everything before it', () => {
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'first' },
    { type: 'assistant/message', content: 'reply' },
    { type: 'compaction/summary', summary: 'we discussed the first thing', replaced: 2 },
    { type: 'user/message', content: 'second' },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'assistant', content: `${SUMMARY_MARKER} we discussed the first thing` },
    { role: 'user', content: 'second' },
  ]);
});

test('rule 2: the marker is the one the rest of the repo uses', () => {
  // `Agent.SUMMARY_MARKER` is parsed by `existingSummary`. A different string
  // here means a resumed session never sees its own summary.
  assert.equal(SUMMARY_MARKER, '[context summary]');
});

test('rule 2: two compactions keep only the latest summary', () => {
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'a' },
    { type: 'compaction/summary', summary: 'first fold', replaced: 1 },
    { type: 'user/message', content: 'b' },
    { type: 'compaction/summary', summary: 'second fold', replaced: 2 },
    { type: 'user/message', content: 'c' },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'assistant', content: `${SUMMARY_MARKER} second fold` },
    { role: 'user', content: 'c' },
  ]);
});

test('rule 3: a tool call and its result pair by id', () => {
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'read it' },
    {
      type: 'assistant/message',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }],
    },
    { type: 'tool/result', id: 'c1', ok: true, content: '{"success":true,"result":"hi"}' },
  ));
  assert.equal(derived.messages.length, 3);
  assert.equal(derived.messages[1].role, 'assistant');
  assert.equal(derived.messages[1].toolCalls?.[0].id, 'c1');
  assert.equal(derived.messages[2].role, 'tool');
  assert.equal(derived.messages[2].toolCallId, 'c1');
});

test('rule 3: a call with no result reports interrupted', () => {
  // The process died mid-tool. Dropping the call instead leaves an assistant
  // message promising a result the model never sees, and it retries forever.
  const derived = deriveMessages(log(
    {
      type: 'assistant/message',
      content: '',
      toolCalls: [{ id: 'c1', name: 'shell', arguments: '{}' }],
    },
  ));
  assert.equal(derived.messages.length, 2);
  assert.equal(derived.messages[1].role, 'tool');
  assert.equal(derived.messages[1].toolCallId, 'c1');
  const interrupted = JSON.parse(derived.messages[1].content as string);
  assert.equal(interrupted.success, false);
  assert.equal(interrupted.error, 'interrupted');
  // The outcome is unknown, not failed. Saying "failed" is a claim nobody can
  // make — the process ended mid-call — and the model reads it as "it did not
  // run" and repeats something that may already have happened.
  assert.equal(interrupted.outcome, 'unknown');
  assert.match(interrupted.guidance, /may or may not have taken effect/);
  assert.match(interrupted.guidance, /Check the current state before acting/);
  assert.match(interrupted.guidance, /apply it twice/);
  assert.equal(INTERRUPTED_RESULT, JSON.stringify(interrupted));
});

test('rule 3: a result whose call was folded away is kept, not dropped', () => {
  // Compaction can cut the call while keeping the result. Hiding the outcome
  // would be worse than an unpaired tool message.
  const derived = deriveMessages(log(
    { type: 'compaction/summary', summary: 'folded', replaced: 5 },
    { type: 'tool/result', id: 'gone', ok: true, content: 'output' },
  ));
  const tool = derived.messages.find((m) => m.role === 'tool');
  assert.ok(tool);
  assert.equal(tool!.content, 'output');
});

test('rule 3: several calls in one turn each get their own result', () => {
  const derived = deriveMessages(log(
    {
      type: 'assistant/message',
      content: '',
      toolCalls: [
        { id: 'c1', name: 'a', arguments: '{}' },
        { id: 'c2', name: 'b', arguments: '{}' },
      ],
    },
    { type: 'tool/result', id: 'c1', ok: true, content: 'one' },
    { type: 'tool/result', id: 'c2', ok: false, content: 'two' },
  ));
  const tools = derived.messages.filter((m) => m.role === 'tool');
  assert.deepEqual(tools.map((m) => m.toolCallId), ['c1', 'c2']);
  assert.deepEqual(tools.map((m) => m.content), ['one', 'two']);
});

test('rule 4: reasoning maps to reasoningContent', () => {
  const derived = deriveMessages(log({
    type: 'assistant/message',
    content: 'the answer',
    reasoning: 'the thinking',
  }));
  assert.equal(derived.messages[0].reasoningContent, 'the thinking');
  assert.equal((derived.messages[0] as any).reasoning, undefined, 'the event field name must not leak through');
});

test('rule 4: empty reasoning is omitted rather than set to an empty string', () => {
  // A provider that reports no reasoning must not send `reasoningContent: ''`,
  // which some upstreams reject and all of them count as a different request.
  const derived = deriveMessages(log({ type: 'assistant/message', content: 'x', reasoning: '' }));
  assert.equal('reasoningContent' in derived.messages[0], false);
});

test('a user message with image parts keeps them', () => {
  const parts = [{ type: 'image', mimeType: 'image/png', data: 'AAA' }] as any;
  const derived = deriveMessages(log({ type: 'user/message', content: 'look', parts }));
  assert.deepEqual(derived.messages[0].parts, parts);
});

test('a user message with no parts omits the field', () => {
  const derived = deriveMessages(log({ type: 'user/message', content: 'look', parts: [] }));
  assert.equal('parts' in derived.messages[0], false);
});

test('boundary events produce no messages', () => {
  const derived = deriveMessages(log(
    { type: 'turn/start', turn: 1 },
    { type: 'step/start', turn: 1, step: 1, model: 'm' },
    { type: 'tool/call', id: 'c1', name: 'read_file', args: '{}' },
    { type: 'turn/end', turn: 1, status: 'done' },
  ));
  assert.deepEqual(derived.messages, []);
  assert.equal(derived.system, '');
});

test('an empty log projects to an empty context', () => {
  const derived = deriveMessages([]);
  assert.deepEqual(derived.messages, []);
  assert.equal(derived.system, '');
  assert.equal(derived.hash, '');
});

test('the projection is pure: the same events give the same messages', () => {
  // The whole step depends on this. A projection that varies would make the
  // double-write comparison pass and fail on alternating runs.
  const events = log(
    { type: 'system/message', content: 's', hash: 'h' },
    { type: 'user/message', content: 'u' },
    { type: 'assistant/message', content: 'a', reasoning: 'r' },
  );
  const first = deriveMessages(events);
  const second = deriveMessages(events);
  assert.deepEqual(first, second);
  // And it must not mutate its input, or replaying twice would differ.
  assert.equal(events.length, 3);
});

test('rule 2: the task statement survives a fold', () => {
  // A summary of "the user asked for X" is not X. A resumed session that only
  // has the summary can say what it concluded but not what it was asked.
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'the task statement' },
    { type: 'assistant/message', content: 'did some work' },
    { type: 'user/message', content: 'more work' },
    { type: 'compaction/summary', summary: 'folded', replaced: 3, keepLeading: 1 },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'user', content: 'the task statement' },
    { role: 'assistant', content: `${SUMMARY_MARKER} folded` },
  ]);
});

test('rule 2: the verbatim tail survives a fold, in order', () => {
  // The model restarts work it was in the middle of if the tail is dropped, so
  // the fold keeps it and the projection has to carry it across the boundary.
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'task' },
    { type: 'assistant/message', content: 'old' },
    { type: 'user/message', content: 'recent 1' },
    { type: 'assistant/message', content: 'recent 2' },
    { type: 'compaction/summary', summary: 'folded', replaced: 2, keepLeading: 1, keepTrailing: 2 },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'user', content: 'task' },
    { role: 'assistant', content: `${SUMMARY_MARKER} folded` },
    { role: 'user', content: 'recent 1' },
    { role: 'assistant', content: 'recent 2' },
  ]);
});

test('rule 2: leading and trailing do not overlap when the whole history is kept', () => {
  // A degenerate fold that keeps everything must not duplicate a message.
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'only' },
    { type: 'compaction/summary', summary: 's', replaced: 1, keepLeading: 1, keepTrailing: 1 },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'user', content: 'only' },
    { role: 'assistant', content: `${SUMMARY_MARKER} s` },
    { role: 'user', content: 'only' },
  ]);
});

test('rule 2: a fold with no keep counts drops everything before it', () => {
  const derived = deriveMessages(log(
    { type: 'user/message', content: 'gone' },
    { type: 'compaction/summary', summary: 's', replaced: 1 },
    { type: 'user/message', content: 'after' },
  ));
  assert.deepEqual(derived.messages, [
    { role: 'assistant', content: `${SUMMARY_MARKER} s` },
    { role: 'user', content: 'after' },
  ]);
});
