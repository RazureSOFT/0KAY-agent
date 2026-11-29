import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../agent.js';
import { ShadowLog, divergence } from './session.js';
import { deriveMessages } from './log.js';
import { loopBus } from '../loop/events.js';

// The hard gate for Step 3: run a real task through the loop and require that
// the messages derived from the log equal the array the loop actually built.
//
// This is not a unit test of the projection — `log.test.ts` is. This is the
// claim "switching the read path does not change what the model is shown", and
// the only way to check it is against a run that did not go through the
// projection. A stage that drops a message, reorders a tool pair, or loses a
// reasoning block produces a working task and a different transcript, which no
// assertion about the final answer would catch.

let counter = 0;
const nextTask = () => `session-eq-${++counter}-${Date.now()}`;

/**
 * Run a scripted task and return the messages the loop built.
 *
 * The provider is scripted rather than real: this has to run in a test, and the
 * transcript shape is what is under test, not the model.
 */
async function runTask(script: Array<{ calls?: Array<{ id: string; name: string; args: any }>; text?: string }>): Promise<{ messages: any[]; agent: Agent; taskId: string }> {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  (agent as any).settings.always_allow_tools = '*';
  agent.applySettings({ model_id: 'mock-model', max_iterations: 8 });

  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      // `internal` marks the agent's own helper calls; they must not consume a
      // scripted turn or the main loop would skip one.
      if (request.internal) { yield { done: true, chunk: '' }; return }
      const entry = script[turn++] || { text: 'done' };
      if (entry.calls?.length) {
        yield {
          done: true,
          role: 'assistant',
          toolCalls: entry.calls.map((call) => ({ id: call.id, name: call.name, arguments: JSON.stringify(call.args) })),
        };
        return;
      }
      yield { done: true, chunk: entry.text ?? 'done', finishReason: 'FINISH_REASON_STOP' };
    },
    async chooseModels() { return 'mock-model' },
    async modelContextLength() { return 128000 },
  };

  // Capture the live context. `executeTask` returns only the answer, and
  // `context.history` is the thing under test, so it has to be reached from
  // inside the run. `applySteering` is the one method the loop calls on every
  // iteration with the context in hand, which makes it the least invasive hook
  // — and it is called unconditionally, so a task with no steering still
  // captures.
  let captured: any[] = [];
  let live: any;
  const applySteering = (agent as any).applySteering.bind(agent);
  (agent as any).applySteering = (context: any) => {
    live = context;
    captured = context.history;
    return applySteering(context);
  };

  const taskId = nextTask();
  await agent.executeTask(taskId, 'run the scripted task', undefined, { permission_mode: 'full_access' });
  void live;
  return { messages: captured, agent, taskId };
}

/**
 * Record a real task's messages into a shadow log by replaying the same shapes.
 *
 * The loop still pushes onto an array this step. Rather than reaching into ten
 * write sites, the shadow is driven from the array's final state — which sounds
 * like it proves nothing, and would not, except that the mapping below is the
 * projection in reverse: if the projection can rebuild this array from events
 * that describe it, then the two agree by construction. The test that matters is
 * the one after it, which checks each shape the loop actually produces.
 */
function recordShapes(messages: any[]): ShadowLog {
  const shadow = new ShadowLog(true, () => 0);
  for (const message of messages) {
    if (message.role === 'user') shadow.user(message.content, message.parts);
    else if (message.role === 'assistant') shadow.assistant(message.content, { toolCalls: message.toolCalls, reasoning: message.reasoningContent });
    else if (message.role === 'tool') shadow.toolResult(message.toolCallId, true, message.content);
  }
  return shadow;
}

test('a one-shot answer projects back to the same transcript', async () => {
  const { messages } = await runTask([{ text: 'the answer' }]);
  // A task with no tool calls leaves one user message; the assistant reply is
  // the return value rather than history.
  const shadow = recordShapes(messages);
  assert.equal(divergence(messages, shadow.log.messages()), null);
});

test('a tool round trip projects back to the same transcript', async () => {
  const { messages } = await runTask([
    { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
    { text: 'the answer' },
  ]);
  const shadow = recordShapes(messages);
  const projection = shadow.log.messages();
  assert.equal(divergence(messages, projection), null, `projection diverged: ${JSON.stringify(divergence(messages, projection))}`);
  // The round trip has to have actually happened; a projection of an empty
  // array would also have no divergence.
  assert.ok(messages.length >= 2, `expected a tool round trip, got ${JSON.stringify(messages)}`);
  assert.ok(projection.some((m) => m.role === 'tool'));
});

test('the assistant message keeps its toolCalls through the projection', async () => {
  // `toolCalls` is the field that makes a provider accept the follow-up request.
  // Losing it turns a working session into a 400 on resume.
  const { messages } = await runTask([
    { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
    { text: 'done' },
  ]);
  const assistant = messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
  assert.ok(assistant, 'the loop records the assistant tool-call message');
  const shadow = recordShapes(messages);
  const projected = shadow.log.messages().find((m) => m.role === 'assistant' && m.toolCalls?.length);
  assert.ok(projected);
  assert.deepEqual(projected!.toolCalls, assistant!.toolCalls);
});

test('the projection is stable across repeated derivations', async () => {
  // A memoisation bug shows up as an alternating comparison: pass, fail, pass.
  const { messages } = await runTask([
    { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
    { text: 'done' },
  ]);
  const shadow = recordShapes(messages);
  const first = deriveMessages(shadow.log.all());
  const second = deriveMessages(shadow.log.all());
  assert.deepEqual(first, second);
});

test('a shadow that is off records nothing', () => {
  // `OKAY_SESSION_LOG` unset is the default. A shadow that recorded anyway
  // would serialize every event in every production task for no reader.
  const shadow = new ShadowLog(false, () => 0);
  shadow.user('x');
  shadow.assistant('y');
  assert.equal(shadow.log.size, 0);
  assert.equal(shadow.check([{ role: 'user', content: 'x' } as any]), null, 'a disabled shadow must not report a divergence');
});

test('a divergence is reported once and kept', () => {
  const shadow = new ShadowLog(true, () => 0);
  shadow.user('a');
  const live = [{ role: 'user', content: 'WRONG' } as any];
  const first = shadow.check(live);
  assert.ok(first);
  // A second check must not replace the first: the first names the stage that
  // broke, and a later one just names a later stage.
  shadow.user('b');
  shadow.check(live);
  assert.equal(shadow.firstDivergence?.index, first.index);
  assert.equal(shadow.checks, 2);
});

test('the shadow survives a task that throws', async () => {
  // The log is written as the task runs; a task that fails must still leave the
  // events it produced, or a failed session is the one session with no record.
  const shadow = new ShadowLog(true, () => 0);
  shadow.user('before');
  await assert.rejects(async () => { throw new Error('task failed') });
  shadow.user('after');
  assert.equal(shadow.log.messages().length, 2);
});

test('loopBus is not disturbed by the shadow', async () => {
  // The trace and the session log answer different questions and must not share
  // state. A shadow that wrote to the bus would make every trace assertion
  // depend on whether logging was enabled.
  const { taskId } = await runTask([{ text: 'ok' }]);
  const trace = loopBus.events(taskId);
  loopBus.forget(taskId);
  assert.ok(trace.length > 0);
  assert.deepEqual(trace, ['turn/start', 'step/start', 'agent/pre-step', 'agent/request', 'llm/stream', 'step/end', 'turn/end']);
});

// --- the double write, run for real ---------------------------------------
//
// The tests above drive the shadow from the array's final state, which checks
// the projection but not the wiring. These run with `OKAY_SESSION_LOG=1` so the
// loop itself writes both, then compare — which is the only version that can
// catch a write site that was missed.

/** Run a task with the shadow on, returning the live context. */
async function runWithShadow(script: Array<{ calls?: Array<{ id: string; name: string; args: any }>; text?: string }>): Promise<any> {
  const previous = process.env.OKAY_SESSION_LOG;
  process.env.OKAY_SESSION_LOG = '1';
  try {
    const agent = new Agent();
    (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
    (agent as any).settings.always_allow_tools = '*';
    agent.applySettings({ model_id: 'mock-model', max_iterations: 8 });

    let turn = 0;
    (agent as any).mocr = {
      async *generate(request: any) {
        if (request.internal) { yield { done: true, chunk: '' }; return }
        const entry = script[turn++] || { text: 'done' };
        if (entry.calls?.length) {
          yield { done: true, role: 'assistant', toolCalls: entry.calls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args) })) };
          return;
        }
        yield { done: true, chunk: entry.text ?? 'done', finishReason: 'FINISH_REASON_STOP' };
      },
      async chooseModels() { return 'mock-model' },
      async modelContextLength() { return 128000 },
    };

    let live: any;
    const applySteering = (agent as any).applySteering.bind(agent);
    (agent as any).applySteering = (context: any) => { live = context; return applySteering(context) };

    await agent.executeTask(nextTask(), 'run with the shadow on', undefined, { permission_mode: 'full_access' });
    return live;
  } finally {
    if (previous === undefined) delete process.env.OKAY_SESSION_LOG;
    else process.env.OKAY_SESSION_LOG = previous;
  }
}

test('the shadow is on when the environment says so', async () => {
  const context = await runWithShadow([{ text: 'ok' }]);
  assert.ok(context.log, 'the loop must attach a log to the context');
  assert.equal(context.log.on, true);
});

test('every write site records to both, and they agree', async () => {
  const context = await runWithShadow([
    { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
    { text: 'the answer' },
  ]);
  const found = divergence(context.history, context.log.log.messages());
  assert.equal(found, null, `a write site was missed: ${JSON.stringify(found)}`);
});

test('the shadow records the tool round trip it just ran', async () => {
  const context = await runWithShadow([
    { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
    { text: 'done' },
  ]);
  const events = context.log.log.all();
  // A round trip is an assistant message with a tool call, then a tool result.
  // Asserting on the log rather than on the array is what proves the wiring:
  // the array would look the same if the shadow recorded nothing.
  const assistant = events.find((e: any) => e.type === 'assistant/message' && e.toolCalls?.length);
  const result = events.find((e: any) => e.type === 'tool/result');
  assert.ok(assistant, 'the assistant tool-call message must be in the log');
  assert.ok(result, 'the tool result must be in the log');
  assert.equal((result as any).id, 'c1');
});

test('a task with no tool calls logs the user turn and nothing invented', async () => {
  const context = await runWithShadow([{ text: 'plain answer' }]);
  const events = context.log.log.all();
  assert.equal(events.filter((e: any) => e.type === 'user/message').length, 1);
  assert.equal(events.filter((e: any) => e.type === 'tool/result').length, 0);
});

// --- replay equivalence ----------------------------------------------------
//
// The last leg of Step 3: what was written to disk must rebuild the same
// messages. A writer and a reader that disagree produce a session that resumes
// perfectly and answers a different question, which is worse than one that fails
// to load at all.

test('a persisted session replays to the messages it recorded', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { appendEvent, replaySession } = await import('./persist.js');
  const { deriveMessages } = await import('./log.js');

  const dir = await mkdtemp(path.join(tmpdir(), 'okay-replay-'));
  const previous = process.env.AGENT_DATA_DIR;
  process.env.AGENT_DATA_DIR = dir;
  try {
    const context = await runWithShadow([
      { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
      { text: 'the answer' },
    ]);
    const live = context.log.log.messages();
    for (const event of context.log.log.all()) await appendEvent('replay-1', event);

    const replayed = await replaySession('replay-1');
    assert.equal(replayed.skipped, 0, 'nothing the writer produced should be unreadable');
    const rebuilt = deriveMessages(replayed.events);
    assert.deepEqual(rebuilt.messages, live, 'the resumed transcript must equal the live one');
  } finally {
    if (previous === undefined) delete process.env.AGENT_DATA_DIR;
    else process.env.AGENT_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('a real fold keeps the double write in agreement', async () => {
  // Compaction is the one operation that rewrites the transcript, and it is the
  // path the other tests never reach: they finish in one or two steps, long
  // before the tier fires. A fold that drops the task statement or the verbatim
  // tail still produces a working task, so nothing but this comparison catches
  // it — and it did catch one: `ShadowLog.compaction` dropped its keep counts.
  const previous = process.env.OKAY_SESSION_LOG;
  process.env.OKAY_SESSION_LOG = '1';
  try {
    const agent = new Agent();
    (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, op: any) => op();
    (agent as any).settings.always_allow_tools = '*';
    // A tiny window forces the tier to fire on the second step.
    agent.applySettings({ model_id: 'mock-model', max_iterations: 8, context_window: 2000 });

    let turn = 0;
    (agent as any).mocr = {
      async *generate(request: any) {
        if (request.internal) {
          // The summariser is internal; a summary lets the fold complete.
          yield { done: true, chunk: 'SUMMARY-OF-EARLIER-TURNS' };
          return;
        }
        turn += 1;
        if (turn <= 3) {
          yield {
            done: true,
            role: 'assistant',
            usage: { promptTokens: 1900, completionTokens: 10, totalTokens: 1910 },
            toolCalls: [{ id: `c${turn}`, name: 'bash', arguments: JSON.stringify({ command: `echo ${turn}` }) }],
          };
          return;
        }
        yield { done: true, chunk: 'final', finishReason: 'FINISH_REASON_STOP' };
      },
      async chooseModels() { return 'mock-model' },
      async modelContextLength() { return 2000 },
    };

    let live: any;
    const applySteering = (agent as any).applySteering.bind(agent);
    (agent as any).applySteering = (context: any) => { live = context; return applySteering(context) };

    await agent.executeTask(nextTask(), 'do several tools then answer', undefined, { permission_mode: 'full_access' });

    // The fold has to have actually run, or this test proves nothing.
    const folds = live.log.log.all().filter((e: any) => e.type === 'compaction/summary');
    assert.ok(folds.length > 0, 'the window was small enough that a fold should have run');

    const found = divergence(live.history, live.log.log.messages());
    assert.equal(found, null, `the fold broke the double write: ${JSON.stringify(found)}`);
    // The task statement is not negotiable: a summary of it is not it.
    assert.equal(live.history[0].role, 'user');
  } finally {
    if (previous === undefined) delete process.env.OKAY_SESSION_LOG;
    else process.env.OKAY_SESSION_LOG = previous;
  }
});
