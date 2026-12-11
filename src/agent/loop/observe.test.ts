/**
 * Turning a run's events into the steps it performed.
 *
 * The observer is the honest half of the trace: it reads the bus the loop
 * already emits to, so what it reports does not depend on the model summarising
 * itself. Three properties are what make it usable rather than merely present:
 *
 *   - a call that never returned is still a step. A cancelled probe did probe,
 *     and a trace that drops it reports that the agent never tried.
 *   - the pairing is by call id, not by order. Two tools in one batch finish in
 *     whatever order they finish in.
 *   - a run's steps are its own. Parallel workers share the bus, and a filter
 *     that is not exact would attribute one worker's probes to another.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { agentEvents } from '../events.js';
import { observeSteps } from './observe.js';

function announce(taskId: string, tool: string, callId: string, args: string) {
  agentEvents.emit({ type: 'tool.called', taskId, sessionId: 's', at: 1, data: { tool, callId, args } });
}

function result(taskId: string, tool: string, callId: string, summary: string, ok = true) {
  agentEvents.emit({ type: 'tool.result', taskId, sessionId: 's', at: 2, data: { tool, callId, ok, summary } });
}

test('a call and its result become one step', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', '{"command":"ls"}');
  result('t1', 'bash', 'c1', 'a.txt b.txt');
  observer.stop();
  assert.deepEqual(observer.steps(), [{ tool: 'bash', action: '{"command":"ls"}', detail: 'a.txt b.txt', ok: true }]);
});

test('a call that never returned is still a step, and is not called a success', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', '{"command":"nmap -p- host"}');
  observer.stop();
  const [step] = observer.steps();
  assert.equal(step.tool, 'bash');
  assert.equal(step.ok, false, 'nobody claimed it succeeded');
  assert.match(step.detail, /no result/);
});

test('results are paired by id, not by arrival order', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', 'first');
  announce('t1', 'httpx', 'c2', 'second');
  // The second call finishes first, which is what a parallel batch does.
  result('t1', 'httpx', 'c2', 'two hundred');
  result('t1', 'bash', 'c1', 'one hundred');
  observer.stop();
  assert.deepEqual(observer.steps(), [
    { tool: 'bash', action: 'first', detail: 'one hundred', ok: true },
    { tool: 'httpx', action: 'second', detail: 'two hundred', ok: true },
  ]);
});

test('another run\'s steps are not collected', () => {
  agentEvents.clear();
  const mine = observeSteps('t1');
  const theirs = observeSteps('t2');
  announce('t1', 'bash', 'c1', 'mine');
  announce('t2', 'bash', 'c2', 'theirs');
  result('t2', 'bash', 'c2', 'their output');
  mine.stop();
  theirs.stop();
  assert.deepEqual(mine.steps().map((step) => step.action), ['mine']);
  assert.deepEqual(theirs.steps().map((step) => step.action), ['theirs']);
});

test('a result with no announcement is still a step', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  // The direct path dispatches tools without going through the loop's announce.
  result('t1', 'read', '', 'file contents');
  observer.stop();
  assert.deepEqual(observer.steps(), [{ tool: 'read', action: '', detail: 'file contents', ok: true }]);
});

test('a multi-line body is folded to one line', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', 'line one\nline two');
  result('t1', 'bash', 'c1', 'first\nsecond\nthird');
  observer.stop();
  const [step] = observer.steps();
  assert.equal(step.action, 'line one line two');
  assert.equal(step.detail, 'first second third');
});

test('a long body is capped, and the cap is visible', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', 'x'.repeat(500));
  result('t1', 'bash', 'c1', 'y'.repeat(500));
  observer.stop();
  const [step] = observer.steps();
  assert.ok(step.action.length <= 201);
  assert.ok(step.action.endsWith('…'), 'a truncated line says so');
  assert.ok(step.detail.length <= 201);
});

test('stopping unsubscribes', () => {
  agentEvents.clear();
  const observer = observeSteps('t1');
  announce('t1', 'bash', 'c1', 'before');
  observer.stop();
  announce('t1', 'bash', 'c2', 'after');
  result('t1', 'bash', 'c2', 'after');
  assert.equal(observer.steps().length, 1);
  agentEvents.clear();
});
