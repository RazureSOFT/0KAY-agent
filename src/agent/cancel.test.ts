/**
 * A cancellation that says who cancelled it.
 *
 * Every abort reaches the loop as an error with no content beyond "aborted", so
 * a crash, an operator pressing stop, a pause and a deleted task all look the
 * same — and the note written after an empty turn said "it was cancelled" and
 * stopped there. The reason is known at the site that cancels, so it is attached
 * there and read back here.
 *
 * The cases that matter are the unglamorous ones: a signal that was never
 * aborted must not report a cause, and a cancellation with no named cause must
 * say so rather than pick a plausible one — naming one would hide the site that
 * forgot, which is the only thing that gets such a site fixed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CancelCause, cancelCause, describeCancel } from './cancel.js';

test('a named cause survives the trip through the signal', () => {
  const controller = new AbortController();
  controller.abort(cancelCause('task_paused'));
  const info = describeCancel(controller.signal);
  assert.equal(info?.code, 'task_paused');
  assert.match(String(info?.text), /paused/);
});

test('a signal that was never aborted has no cause', () => {
  assert.equal(describeCancel(new AbortController().signal), undefined);
});

test('a bare abort is reported as unnamed rather than guessed', () => {
  const controller = new AbortController();
  controller.abort();
  const info = describeCancel(controller.signal);
  assert.equal(info?.code, 'unknown');
  assert.match(String(info?.text), /attached no reason/);
});

test('an error carrying no cause keeps its own message', () => {
  // The message is what the site actually said, and it is worth more than the
  // generic sentence. The `unknown` code is the part that flags the site.
  const info = describeCancel(new Error('Task cancelled'));
  assert.equal(info?.code, 'unknown');
  assert.equal(info?.text, 'Task cancelled');
});

test('an error carrying a cause is read from the error', () => {
  // The settle stage usually holds the thrown error, not the signal.
  assert.equal(describeCancel(cancelCause('goal_met'))?.code, 'goal_met');
});

test('a cause is an Error, because call sites fall back on that', () => {
  // Several tools do `signal.reason instanceof Error ? signal.reason : new
  // Error('aborted')`. A plain object would replace a useful message with the
  // generic one, silently.
  const cause = cancelCause('subagent_cancelled');
  assert.ok(cause instanceof Error);
  assert.ok(cause instanceof CancelCause);
  assert.equal(cause.name, 'CancelCause');
  assert.match(cause.message, /parent agent cancelled/);
});

test('nothing at all is not a cancellation', () => {
  assert.equal(describeCancel(undefined), undefined);
  assert.equal(describeCancel(null), undefined);
  assert.equal(describeCancel('aborted'), undefined);
});
