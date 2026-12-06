import test from 'node:test';
import assert from 'node:assert/strict';
import { executeTools, type ToolsStageDeps } from './tools.js';
import type { Message, ToolCall } from '../../provider/mocr.js';
import type { ToolResult } from '../../tools/types.js';

const call = (id: string, name = 'bash'): ToolCall => ({ id, name, arguments: '{"command":"ls"}' });
const ok = (data: any = {}): ToolResult => ({ success: true, data });
const settled = (...results: ToolResult[]): Array<PromiseSettledResult<ToolResult>> =>
  results.map((value) => ({ status: 'fulfilled', value } as PromiseFulfilledResult<ToolResult>));

function deps(over: Partial<ToolsStageDeps> = {}): ToolsStageDeps & { history: Message[]; events: string[]; recorded: string[] } {
  const history: Message[] = [];
  const events: string[] = [];
  const recorded: string[] = [];
  const base: ToolsStageDeps = {
    history,
    // The stage records through this rather than pushing, so the test's array is
    // built by the same call the loop makes. A `history.push` here would pass
    // while the real caller silently stopped recording.
    record: (message) => { history.push(message) },
    taskId: 't1',
    sessionId: 's1',
    supervisor: { recordToolCall: (name) => { recorded.push(name) } },
    desktopResult: (_tool, result) => result,
    emitToolEvent: (name) => { events.push(name) },
    gateFinish: () => ({ blocked: false, message: '' }),
    runGate: async () => ({ pass: true, exhausted: false, payload: { status: 'success' } }),
    takeoverMessage: () => 'HUMAN-TAKEOVER',
    reviewedResult: (output) => output,
    completeProgress: async () => {},
  };
  return Object.assign(base, over, { history, events, recorded });
}

test('one tool message per call, matched by id, in the order the model asked', async () => {
  const d = deps();
  const calls = [call('a'), call('b'), call('c')];
  const outcome = await executeTools(calls, settled(ok({ n: 1 }), ok({ n: 2 }), ok({ n: 3 })), d, 0);

  assert.deepEqual(outcome.result, '');
  assert.deepEqual(d.history.map((message) => message.toolCallId), ['a', 'b', 'c']);
  assert.ok(d.history.every((message) => message.role === 'tool'));
  assert.deepEqual(d.recorded, ['bash', 'bash', 'bash']);
});

test('a rejected execution is rethrown rather than turned into a tool error', async () => {
  const d = deps();
  const mixed: Array<PromiseSettledResult<ToolResult>> = [
    { status: 'fulfilled', value: ok() },
    { status: 'rejected', reason: new Error('tool crashed') },
  ];
  await assert.rejects(executeTools([call('a'), call('b')], mixed, d, 0), /tool crashed/);
});

test('finish with a chapter review that passes ends the task with the reviewed text', async () => {
  const d = deps({ reviewedResult: (output) => `${output} (reviewed)` });
  const outcome = await executeTools([call('f', 'finish')], settled(ok({ output: 'done' })), d, 0);

  assert.equal(outcome.result, 'done (reviewed)');
  assert.equal(outcome.humanTakeover, false);
});

test('a rule refusal replies as the tool result and spends one attempt, without reviewing', async () => {
  let reviewed = 0;
  const d = deps({
    gateFinish: () => ({ blocked: true, message: 'no verification command was run' }),
    runGate: async () => { reviewed += 1; return { pass: true, exhausted: false, payload: {} } },
  });
  const outcome = await executeTools([call('f', 'finish')], settled(ok({ output: 'done' })), d, 0);

  assert.equal(outcome.ruleBlocked, true);
  assert.equal(outcome.gateBlocksSpent, 1);
  assert.equal(reviewed, 0, 'a rule refusal must not pay for a review');
  assert.equal(d.history[0].role, 'tool');
  assert.match(String(d.history[0].content), /no verification command/);
});

test('the rule gate stops refusing after three attempts and lets the review speak', async () => {
  let reviewed = 0;
  const d = deps({
    gateFinish: () => ({ blocked: true, message: 'still no evidence' }),
    runGate: async () => { reviewed += 1; return { pass: true, exhausted: false, payload: {} } },
  });
  const outcome = await executeTools([call('f', 'finish')], settled(ok({ output: 'done' })), d, 3);

  assert.equal(outcome.ruleBlocked, false);
  assert.equal(reviewed, 1, 'the fourth attempt goes to the reviewer instead of looping on the rule');
});

test('a refusal that exhausted its rejects hands the task to a human', async () => {
  const d = deps({
    runGate: async () => ({ pass: false, exhausted: true, payload: { status: 'reject', fix_feedback: 'missing tests' } }),
    takeoverMessage: () => 'HUMAN-TAKEOVER',
  });
  const outcome = await executeTools([call('f', 'finish')], settled(ok({ output: 'done' })), d, 0);

  assert.equal(outcome.humanTakeover, true);
  assert.equal(outcome.result, 'HUMAN-TAKEOVER');
  assert.match(String(d.history[0].content), /missing tests/, 'the refusal goes back as the tool result');
});

test('a policy may add intent rows, and the model is told how many', async () => {
  const d = deps({
    addPolicyIntents: async () => ({ added: 2, rows: [{ description: 'run the tests' }, { description: 'update the docs' }] }),
  });
  await executeTools([call('i', 'intent')], settled(ok()), d, 0);

  // The note lands before the tool message, which is the order the original
  // loop used: the plugin's rows exist by the time the model reads its own
  // result, so it never sees a result that contradicts the list it can see.
  assert.equal(d.history.length, 2);
  const note = d.history[0];
  assert.equal(note.role, 'user');
  assert.match(String(note.content), /added 2 intent/);
  assert.match(String(note.content), /run the tests/);
  assert.equal(d.history[1].role, 'tool');
});

test('a policy that adds nothing writes no message', async () => {
  const d = deps({ addPolicyIntents: async () => ({ added: 0, rows: [] }) });
  await executeTools([call('i', 'intent')], settled(ok()), d, 0);
  assert.equal(d.history.length, 1);
});

test('screenshots become one trailing user message, not parts on the tool message', async () => {
  const d = deps({
    desktopResult: (tool, result, images) => {
      if (tool === 'computeruse') images.push({ type: 'image', imageUrl: 'data:image/png;base64,X', mimeType: 'image/png' });
      return result;
    },
  });
  await executeTools([call('c', 'computeruse')], settled(ok({ width: 10 })), d, 0);

  assert.equal(d.history.length, 2);
  assert.equal(d.history[0].role, 'tool');
  assert.equal(d.history[1].role, 'user');
  assert.equal(d.history[1].parts?.length, 1);
});

test('no screenshots means no extra message', async () => {
  const d = deps();
  await executeTools([call('a')], settled(ok()), d, 0);
  assert.equal(d.history.length, 1);
});

test('a tool that fails still gets its result recorded and reported', async () => {
  const d = deps();
  await executeTools([call('a')], settled({ success: false, data: null, error: 'nope' }), d, 0);

  assert.deepEqual(d.recorded, ['bash']);
  assert.deepEqual(d.events, ['bash']);
  assert.match(String(d.history[0].content), /nope/);
});

// The supervisor's own rule is tested in `supervision.test.ts`. What is tested
// here is that the loop actually asks it — a rule nothing calls is a comment.

test('a stuck supervisor gets one user turn to say so', async () => {
  const d = deps({
    supervisor: {
      recordToolCall: () => {},
      checkpoint: () => ({ tool: 'bash', count: 4, level: 1, directive: 'STUCK-NUDGE' }),
    } as any,
  });
  await executeTools([call('a')], settled({ success: false, data: null, error: 'nope' }), d, 0);

  assert.equal(d.history.length, 2, 'the tool result and the nudge');
  assert.equal(d.history[0].role, 'tool');
  assert.equal(d.history[1].role, 'user');
  assert.equal(d.history[1].content, 'STUCK-NUDGE');
});

test('a supervisor with nothing to say adds no message', async () => {
  const d = deps({
    supervisor: { recordToolCall: () => {}, checkpoint: () => null } as any,
  });
  await executeTools([call('a')], settled(ok()), d, 0);
  assert.equal(d.history.length, 1);
});
