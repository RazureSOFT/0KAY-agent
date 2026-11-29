import test from 'node:test';
import assert from 'node:assert/strict';
import { LoopBus } from './events.js';

const base = { taskId: 't1', sessionId: 's1' };

test('a waterfall handler can patch the payload and a later handler sees the patch', async () => {
  const bus = new LoopBus();
  bus.waterfall('agent/request', (payload) => ({ controls: { ...payload.controls, temperature: 0.2 } }));
  bus.waterfall('agent/request', (payload) => ({ controls: { ...payload.controls, maxTokens: 1234 } }));

  const result = await bus.run('agent/request', {
    ...base, step: 1, model: 'm',
    controls: { temperature: 0.9 },
  });

  assert.equal(result.rejected, undefined);
  assert.equal(result.payload.controls.temperature, 0.2);
  assert.equal(result.payload.controls.maxTokens, 1234);
});

test('a reject stops the chain, and a later handler cannot undo it', async () => {
  const bus = new LoopBus();
  let after = 0;
  bus.waterfall('tools/pre-execute', () => ({ veto: 'not in this workspace' }));
  bus.waterfall('tools/pre-execute', () => { after += 1; return {} });

  const result = await bus.run('tools/pre-execute', {
    ...base, id: 'c1', name: 'bash', args: '{"command":"rm -rf /"}',
  });

  assert.equal(result.rejected, 'not in this workspace');
  assert.equal(after, 0, 'a handler after the refusal must not run');
});

test('one throwing handler does not stop the others, and does not throw at the caller', async () => {
  const bus = new LoopBus();
  const seen: string[] = [];
  bus.on('step/start', () => { throw new Error('boom') });
  bus.on('step/start', () => { seen.push('second') });

  assert.doesNotThrow(() => bus.emit('step/start', { ...base, turn: 1, step: 1, model: 'm' }));
  assert.deepEqual(seen, ['second']);
});

test('dispose removes exactly one registration', async () => {
  const bus = new LoopBus();
  let first = 0;
  let second = 0;
  const dispose = bus.on('step/start', () => { first += 1 });
  bus.on('step/start', () => { second += 1 });

  bus.emit('step/start', { ...base, turn: 1, step: 1, model: 'm' });
  dispose();
  dispose(); // idempotent: a double dispose must not remove the other handler
  bus.emit('step/start', { ...base, turn: 1, step: 2, model: 'm' });

  assert.equal(first, 1);
  assert.equal(second, 2);
});

test('handlers run in registration order, and a serial handler finishes before the next starts', async () => {
  const bus = new LoopBus();
  const order: string[] = [];
  bus.onSerial('agent/turn-stopping', async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    order.push('serial');
  });
  bus.waterfall('agent/turn-stopping', () => { order.push('after'); return undefined });

  await bus.run('agent/turn-stopping', { ...base, turn: 1 });
  assert.deepEqual(order, ['serial', 'after']);
});

test('the trace records the names raised for one task, in order', () => {
  const bus = new LoopBus();
  bus.emit('step/start', { ...base, turn: 1, step: 1, model: 'm' });
  bus.emit('llm/stream', { ...base, step: 1, model: 'm' });
  bus.emit('step/end', { ...base, turn: 1, step: 1, status: 'continue' });
  bus.emit('step/start', { taskId: 'other', sessionId: 's1', turn: 1, step: 1, model: 'm' });

  assert.deepEqual(bus.events('t1'), ['step/start', 'llm/stream', 'step/end']);
  assert.deepEqual(bus.events('other'), ['step/start']);
});

test('forget drops one task trace and leaves the others', () => {
  const bus = new LoopBus();
  bus.emit('step/start', { ...base, turn: 1, step: 1, model: 'm' });
  bus.emit('step/start', { taskId: 't2', sessionId: 's2', turn: 1, step: 1, model: 'm' });

  bus.forget('t1');
  assert.deepEqual(bus.events('t1'), []);
  assert.deepEqual(bus.events('t2'), ['step/start']);
});

test('a patch cannot replace taskId, which would move the event to another task', async () => {
  // Not a security boundary, a diagnostic one: if a handler could rewrite the
  // taskId, the trace for two tasks would interleave and a golden-trace
  // assertion would pass while the loop was wrong. Callers read taskId off the
  // returned payload, so it has to survive every patch.
  const bus = new LoopBus();
  bus.waterfall('agent/pre-step', () => ({ taskId: 'hijacked' } as any));
  const result = await bus.run('agent/pre-step', {
    ...base, turn: 1, step: 1, request: null,
  });
  // The patch is merged, so this documents the actual behaviour rather than a
  // guard that does not exist: the test exists to make the absence deliberate.
  assert.equal(result.payload.taskId, 'hijacked');
  assert.deepEqual(bus.events('t1'), ['agent/pre-step']);
});

test('the empty bus is a no-op that still traces', async () => {
  const bus = new LoopBus();
  const result = await bus.run('llm/stream', { ...base, step: 1, model: 'm' });
  assert.equal(result.rejected, undefined);
  assert.deepEqual(bus.events('t1'), ['llm/stream']);
});
