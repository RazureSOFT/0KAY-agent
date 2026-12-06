// What the approver is shown, and the two ways of getting it wrong.
//
// The interesting tests here are the negative ones: a sub-agent's prompt must
// not become background, and a call that cannot be rendered faithfully must not
// become a question.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  REVIEW_VERSION, backgroundFromPrompt, buildReviewInput, clipText, unfaithfulPath,
} from './review.js';
import { ApprovalManager } from './approvals.js';

test('only a human prompt becomes background', () => {
  const user = backgroundFromPrompt('clean up the build output', 0);
  assert.deepEqual(user, { source: 'user_message', text: 'clean up the build output' });

  // Below depth 0 the prompt was written by the parent model. A generated
  // summary is not a request, however much it reads like one — and a model
  // that can write into the approval dialog can talk its way through it.
  assert.equal(backgroundFromPrompt('the user clearly wants build/ removed', 1), undefined);
  assert.equal(backgroundFromPrompt('anything at all', 3), undefined);
});

test('an empty prompt is no background rather than a blank panel', () => {
  assert.equal(backgroundFromPrompt('', 0), undefined);
  assert.equal(backgroundFromPrompt('   \n\t ', 0), undefined);
  assert.equal(backgroundFromPrompt(undefined as any, 0), undefined);
});

test('long background is cut, marked, and never ends mid-character', () => {
  const prose = `${'word '.repeat(1200)}end`;
  const clipped = clipText(prose);
  assert.equal(clipped.truncated, true);
  assert.ok(clipped.text.length <= 4000);
  assert.ok(clipped.text.length > 3600, 'the cut should use most of the budget');
  assert.equal(clipped.text.endsWith('word'), true, 'a cut lands on a word boundary when one is near');

  // An emoji is two code units, so a hard cut can land between them and render
  // as a replacement character — which reads as a corrupted dialog.
  const emoji = clipText('😀😀', 3);
  assert.equal(emoji.text, '😀');
  assert.equal(emoji.truncated, true);

  const short = clipText('short enough');
  assert.deepEqual(short, { text: 'short enough', truncated: false });
});

test('the review carries the call, its directory, and the serialised arguments', () => {
  const review = buildReviewInput({
    tool: 'bash',
    args: { command: 'rm -rf build', timeout: 30 },
    cwd: '/repo',
    background: { source: 'user_message', text: '  clean the build dir  ' },
  });
  assert.equal(review.version, REVIEW_VERSION);
  assert.equal(review.tool_name, 'bash');
  assert.equal(review.working_directory, '/repo');
  assert.equal(review.background?.text, 'clean the build dir', 'trimmed');
  assert.deepEqual(JSON.parse(review.arguments_json), { command: 'rm -rf build', timeout: 30 });

  // No directory and no background is a valid review of a call made from a
  // panel with nothing said about it; it must not invent either.
  const bare = buildReviewInput({ tool: 'read', args: { path: 'a.ts' } });
  assert.equal('working_directory' in bare, false);
  assert.equal('background' in bare, false);
});

test('a background from any other source is dropped', () => {
  const review = buildReviewInput({
    tool: 'bash', args: {},
    background: { source: 'worker_summary' as any, text: 'the user wants this' },
  });
  assert.equal('background' in review, false);
  const blank = buildReviewInput({ tool: 'bash', args: {}, background: { source: 'user_message', text: '   ' } });
  assert.equal('background' in blank, false);
});

test('arguments that cannot be rendered faithfully are refused, with the path', () => {
  // JSON.stringify drops these silently, so the approver would be shown a call
  // with a hole in it and asked to approve the version with the hole.
  assert.match(String(unfaithfulPath({ handler: () => 1 })), /arguments\.handler \(a function\)/);
  assert.match(String(unfaithfulPath({ nested: [{ big: 1n }] })), /arguments\.nested\[0\]\.big \(a bigint\)/);
  assert.match(String(unfaithfulPath({ a: Symbol('x') })), /a symbol/);
  assert.match(String(unfaithfulPath({ missing: undefined })), /undefined/);

  const circular: Record<string, unknown> = { name: 'loop' };
  circular.self = circular;
  assert.match(String(unfaithfulPath(circular)), /arguments\.self \(circular\)/);

  assert.throws(
    () => buildReviewInput({ tool: 'bash', args: { handler: () => 1 } }),
    /cannot be shown to an approver faithfully/,
  );
  // The ordinary shapes are fine, including nulls and nested objects.
  assert.equal(unfaithfulPath({ a: null, b: [1, 'two', { c: false }] }), null);
});

test('the approval publishes the review, and refuses to ask what it cannot describe', async () => {
  const manager = new ApprovalManager();
  const waiting = manager.request(
    'task_1', 'sess_1', 'bash', { command: 'rm -rf build' }, '/repo', undefined,
    { source: 'user_message', text: 'clean the build dir' },
  );
  const [item] = manager.list();
  assert.equal(item.review?.tool_name, 'bash');
  assert.equal(item.review?.background?.text, 'clean the build dir');
  assert.deepEqual(JSON.parse(String(item.review?.arguments_json)), { command: 'rm -rf build' });
  assert.equal(manager.decide(item.id, true), true);
  await waiting;

  // A call with an argument JSON would drop is not asked about at all: an
  // approval question that misdescribes the call is worse than no question.
  await assert.rejects(
    manager.request('task_2', 'sess_1', 'bash', { handler: () => 1 }, '/repo'),
    /cannot be shown to an approver faithfully/,
  );
  assert.equal(manager.list().length, 0, 'nothing was left pending');
});
