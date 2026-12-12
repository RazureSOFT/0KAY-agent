import test from 'node:test';
import assert from 'node:assert/strict';
import { streamAssistant, type StreamStageDeps } from './stream.js';

// A provider that yields exactly the chunks it is given, so a test can describe
// any stream shape — including the malformed ones the loop has to survive.
function provider(chunks: any[]) {
  return async function* () {
    for (const chunk of chunks) yield chunk;
  };
}

function deps(chunks: any[], overrides: Partial<StreamStageDeps> = {}) {
  const reported: any[] = [];
  const usage: any[] = [];
  const base: StreamStageDeps = {
    request: { modelId: 'm', messages: [] },
    generate: provider(chunks) as any,
    reportUsage: (u) => reported.push(u),
    model: 'mock-model',
    taskId: 't1',
    sessionId: 's1',
    requestId: () => 'fixed',
    onUsage: (u) => usage.push(u),
    ...overrides,
  };
  return { deps: base, reported, usage };
}

test('fragments accumulate into the answer when the provider never settles', async () => {
  const { deps: d } = deps([
    { done: false, chunk: 'Hello ' },
    { done: false, chunk: 'world' },
    { done: true },
  ]);
  const turn = await streamAssistant(d);
  assert.equal(turn.text, 'Hello world');
  assert.equal(turn.toolCalls.length, 0);
});

test('a settled text replaces the fragments rather than appending to them', async () => {
  // The provider's `text` is the answer it settled on; the fragments were a
  // stream of partial deltas. Concatenating both would double the answer.
  const { deps: d } = deps([
    { done: false, chunk: 'Hell' },
    { done: true, chunk: 'o', text: 'Hello' },
  ]);
  const turn = await streamAssistant(d);
  assert.equal(turn.text, 'Hello');
});

test('reasoning is kept verbatim and never merged into the answer', async () => {
  const { deps: d } = deps([
    { done: false, chunk: 'answer', thinkingContent: 'think-1 ' },
    { done: false, thinkingContent: 'think-2' },
    { done: true },
  ]);
  const turn = await streamAssistant(d);
  assert.equal(turn.reasoning, 'think-1 think-2');
  assert.equal(turn.text, 'answer');
});

test('tool calls are returned instead of an answer', async () => {
  const calls = [{ id: 'c1', name: 'read_file', arguments: '{"path":"a"}' }];
  const { deps: d } = deps([{ done: true, toolCalls: calls }]);
  const turn = await streamAssistant(d);
  assert.deepEqual(turn.toolCalls, calls);
  assert.equal(turn.text, '');
});

test('usage is reported exactly once, at the done chunk', async () => {
  // Reporting after the loop would count a turn twice whenever the stream is
  // consumed in several passes, and not at all when the loop breaks early.
  const { deps: d, reported } = deps([
    { done: false, chunk: 'a', usage: { promptTokens: 100, completionTokens: 1, totalTokens: 101 } },
    { done: false, chunk: 'b', usage: { promptTokens: 100, completionTokens: 1, totalTokens: 101 } },
    { done: true, usage: { promptTokens: 120, completionTokens: 7, totalTokens: 127, cachedTokens: 96 } },
  ]);
  await streamAssistant(d);
  assert.equal(reported.length, 1, 'the done chunk is the only complete report');
  assert.equal(reported[0].promptTokens, 120);
  assert.equal(reported[0].cachedTokens, 96);
  assert.equal(reported[0].completionTokens, 7);
  // The id has to be unique per turn or Core's usage table collapses rows.
  assert.equal(reported[0].requestId, 't1:fixed');
});

test('a report with no prompt tokens is not forwarded as a real count', async () => {
  // An upstream that omits usage reports zeros. Feeding that to the running
  // total would reset the compaction budget to "the context is empty".
  const { deps: d, usage } = deps([
    { done: false, chunk: 'a', usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } },
    { done: true },
  ]);
  await streamAssistant(d);
  assert.equal(usage.length, 0);
});

test('running totals see every chunk that reported usage', async () => {
  const { deps: d, usage } = deps([
    { done: false, usage: { promptTokens: 10, completionTokens: 1, totalTokens: 11 } },
    { done: false, usage: { promptTokens: 20, completionTokens: 2, totalTokens: 22 } },
    { done: true },
  ]);
  await streamAssistant(d);
  assert.deepEqual(usage.map((u) => u.promptTokens), [10, 20]);
});

test('a stream that dies mid-turn still reports what it already spent', async () => {
  // The prompt is billed when the request is accepted, so a turn that fails
  // afterwards cost money. Reporting nothing would make the failing turn look
  // free in the cost chart — and a failure is exactly when someone reads it.
  const { deps: d, reported } = deps([
    { done: false, chunk: 'a', usage: { promptTokens: 900, completionTokens: 3, totalTokens: 903 } },
  ], {
    generate: (async function* () {
      yield { done: false, chunk: 'a', usage: { promptTokens: 900, completionTokens: 3, totalTokens: 903 } };
      throw new Error('upstream reset');
    }) as any,
  });

  await assert.rejects(() => streamAssistant(d), /upstream reset/);
  assert.equal(reported.length, 1, 'the partial turn is reported once, not lost');
  assert.equal(reported[0].promptTokens, 900);
  assert.equal(reported[0].requestId, 't1:fixed');
});

test('a stream that dies before admitting any usage reports nothing', async () => {
  // Nothing to say: inventing a zero-token row would be a claim about a turn
  // whose cost nobody measured.
  const { deps: d, reported } = deps([], {
    generate: (async function* () {
      throw new Error('connect ECONNREFUSED');
    }) as any,
  });

  await assert.rejects(() => streamAssistant(d), /ECONNREFUSED/);
  assert.equal(reported.length, 0);
});

test('a length stop is a truncated answer, not a throw', async () => {
  const { deps: d } = deps([
    { done: false, chunk: 'half a sen' },
    { done: true, finishReason: 'FINISH_REASON_LENGTH' },
  ]);
  const turn = await streamAssistant(d);
  assert.equal(turn.text, 'half a sen');
  assert.equal(turn.finishReason, 'FINISH_REASON_LENGTH');
});

test('an error stop throws instead of returning an empty turn', async () => {
  // Returning would let the loop treat a refused turn as an empty answer and
  // ask again, which burns a full request and shows the user nothing.
  const { deps: d } = deps([{ done: true, finishReason: 'FINISH_REASON_ERROR' }]);
  await assert.rejects(() => streamAssistant(d), /Model generation stopped: FINISH_REASON_ERROR/);
});

test('a content-filter stop throws for the same reason', async () => {
  const { deps: d } = deps([{ done: true, finishReason: 'FINISH_REASON_CONTENT_FILTER' }]);
  await assert.rejects(() => streamAssistant(d), /FINISH_REASON_CONTENT_FILTER/);
});

test('an empty stream produces an empty turn rather than hanging', async () => {
  const { deps: d, reported } = deps([]);
  const turn = await streamAssistant(d);
  assert.equal(turn.text, '');
  assert.equal(reported.length, 0);
});

test('the chunk after done is not consumed', async () => {
  // `break` at done is load-bearing: a provider that keeps emitting after the
  // final chunk would otherwise append fragments to a settled answer.
  const { deps: d } = deps([
    { done: true, text: 'settled' },
    { done: false, chunk: 'trailing junk' },
  ]);
  const turn = await streamAssistant(d);
  assert.equal(turn.text, 'settled');
});
