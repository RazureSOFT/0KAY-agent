import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent } from '../agent.js';
import { loopBus } from './events.js';

// A golden trace: run a real task through the loop with a scripted provider and
// assert the *order* of the boundaries it crossed.
//
// This is the safety net for lifting the loop apart. A refactor that moves a
// stage but accidentally runs it before its neighbour produces a perfectly
// working task and a different ordering, which no assertion about the final
// answer would catch. Pinning the sequence is what makes "only the location
// changed" a checkable claim rather than a hope.

/** A task id unique to each test, so one test's trace cannot mask another's. */
let counter = 0;
const nextTask = () => `trace-${++counter}-${Date.now()}`;

interface Script {
  /** One entry per model turn: the tool calls it asks for, or nothing to finish. */
  turns: Array<{ calls?: Array<{ id: string; name: string; args: any }>; text?: string }>;
}

/**
 * A provider that replays a script.
 *
 * It answers every call — including the internal ones the agent makes on its own
 * behalf (plan reviews, handoffs) — so a script only has to describe the main
 * loop's turns. Extra calls get an empty answer, which is what an internal
 * helper returning nothing looks like.
 */
function scriptedProvider(agent: Agent, script: Script): void {
  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      // `internal` marks the agent's own helper calls; they must not consume a
      // scripted turn or the main loop would skip one.
      if (request.internal) { yield { done: true, chunk: '' }; return }
      const entry = script.turns[turn++] || { text: 'done' };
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
}

/** The agent's tool gate asks before running anything; tests grant it up front. */
function readyAgent(script: Script): { agent: Agent; taskId: string } {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  (agent as any).settings.always_allow_tools = '*';
  agent.applySettings({ model_id: 'mock-model', max_iterations: 8 });
  scriptedProvider(agent, script);
  return { agent, taskId: nextTask() };
}

test('a one-shot answer raises turn, one step, and nothing in between', async () => {
  const { agent, taskId } = readyAgent({ turns: [{ text: 'the answer' }] });
  let names: string[] = [];
  try {
    await agent.executeTask(taskId, 'answer this', undefined, { permission_mode: 'full_access' });
    // Read the trace before forgetting it: `forget` is what keeps the map from
    // growing per task, and doing it first is how this assertion silently
    // became a comparison against an empty list.
    names = loopBus.events(taskId);
  } finally {
    loopBus.forget(taskId);
  }

  assert.deepEqual(names, ['turn/start', 'step/start', 'agent/pre-step', 'agent/request', 'llm/stream', 'step/end', 'turn/end']);
});

test('a tool call raises exactly one extra step, with the tool boundaries in order', async () => {
  const { agent, taskId } = readyAgent({
    turns: [
      { calls: [{ id: 'c1', name: 'bash', args: { command: 'echo hi' } }] },
      { text: 'the answer' },
    ],
  });
  let names: string[] = [];
  try {
    await agent.executeTask(taskId, 'run echo then answer', undefined, { permission_mode: 'full_access' });
    names = loopBus.events(taskId);
  } finally {
    loopBus.forget(taskId);
  }
  // Two steps: the first asks for a tool, the second answers.
  assert.equal(names.filter((name) => name === 'step/start').length, 2);
  assert.equal(names.filter((name) => name === 'step/end').length, 2);
  assert.equal(names[0], 'turn/start');
  assert.equal(names[names.length - 1], 'turn/end');

  // Every step opens with step/start and closes with step/end, before the next
  // one opens. A stage that leaked past its step would show up here.
  let open = 0;
  for (const name of names) {
    if (name === 'step/start') { open += 1; assert.equal(open, 1, 'a step was opened while another was still open') }
    if (name === 'step/end') { open -= 1; assert.equal(open, 0, 'a step closed twice') }
  }
  assert.equal(open, 0);
});

test('the pre-step and request seams fire in that order, before the stream', async () => {
  const { agent, taskId } = readyAgent({ turns: [{ text: 'ok' }] });
  const seen: string[] = [];
  const offPre = loopBus.on('agent/pre-step', (payload) => { if (payload.taskId === taskId) seen.push('pre-step') });
  const offRequest = loopBus.on('agent/request', (payload) => { if (payload.taskId === taskId) seen.push('request') });
  const offStream = loopBus.on('llm/stream', (payload) => { if (payload.taskId === taskId) seen.push('stream') });
  try {
    await agent.executeTask(taskId, 'go', undefined, { permission_mode: 'full_access' });
  } finally {
    offPre(); offRequest(); offStream();
    loopBus.forget(taskId);
  }
  assert.deepEqual(seen, ['pre-step', 'request', 'stream']);
});

test('a request policy can lower the temperature without touching the loop', async () => {
  const { agent, taskId } = readyAgent({ turns: [{ text: 'ok' }] });
  const temperatures: Array<number | undefined> = [];
  const off = loopBus.waterfall('agent/request', (payload) => {
    if (payload.taskId === taskId) temperatures.push(payload.controls.temperature);
    return { controls: { ...payload.controls, temperature: 0.15 } };
  });
  // Read back what the provider was actually handed, not what the seam returned:
  // the assertion is about the request leaving the process.
  const sent: number[] = [];
  const provider = (agent as any).mocr;
  const original = provider.generate.bind(provider);
  provider.generate = function (request: any) { sent.push(request.temperature); return original(request) };

  try {
    await agent.executeTask(taskId, 'go', undefined, { permission_mode: 'full_access' });
  } finally {
    off();
    loopBus.forget(taskId);
  }
  assert.ok(sent.includes(0.15), `the provider should have seen 0.15, saw ${JSON.stringify(sent)}`);
});

test('a pre-step refusal fails the task instead of silently running it', async () => {
  const { agent, taskId } = readyAgent({ turns: [{ text: 'should not be reached' }] });
  const off = loopBus.waterfall('agent/pre-step', (payload) =>
    payload.taskId === taskId ? { reject: 'this workspace is frozen' } : undefined);
  try {
    await assert.rejects(
      agent.executeTask(taskId, 'go', undefined, { permission_mode: 'full_access' }),
      /this workspace is frozen/,
    );
  } finally {
    off();
    loopBus.forget(taskId);
  }
});
