/**
 * A spent balance is not a rate limit.
 *
 * Providers report "no money left" as a 429, which is the same status a rate limit
 * uses, and the two need opposite handling: a rate limit recovers if you wait, an
 * exhausted account does not recover until somebody pays. Classified as
 * `rate-limited`, the second one consumes the whole retry budget — with backoff,
 * so the turn stalls for the better part of a minute — and then fails anyway, with
 * a message about retries rather than about the balance.
 *
 * These tests pin the distinction and, just as importantly, pin the cases where it
 * must NOT apply. A classifier that reads "quota" anywhere in the text would take
 * genuine per-minute limits for spent accounts and stop retrying work that would
 * have succeeded on the next attempt, which is a worse failure than the one being
 * fixed: it turns a recoverable limit into a dead turn.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, isQuotaExhausted } from './failure.js';
import { resolveRetryOptions, shouldRetry } from './retry.js';

test('an exhausted balance is recognised by the phrases that mean it', () => {
  // OpenAI-style hard quota.
  assert.equal(isQuotaExhausted('You exceeded your current quota, please check your plan and billing details'), true);
  assert.equal(isQuotaExhausted('{"error":{"type":"insufficient_quota"}}'), true);
  // Billing state rather than usage.
  assert.equal(isQuotaExhausted('billing_hard_limit_reached'), true);
  assert.equal(isQuotaExhausted('Your credit balance is too low to access the API'), true);
  // The upstream this talks to reports it in Chinese; an English-only list would
  // classify the one provider that actually fails this way as `unknown`.
  assert.equal(isQuotaExhausted('余额不足，请充值后再试'), true);
  assert.equal(isQuotaExhausted('当前账户额度已用尽'), true);
});

test('a rate limit is not read as an exhausted balance', () => {
  // The generic phrase every 429 carries. It is deliberately not decisive: on its
  // own it means nothing, and treating it as quota would hide the real case.
  assert.equal(isQuotaExhausted('HTTP 429: too many requests'), false);
  // Per-minute metrics are decisive in the other direction.
  assert.equal(isQuotaExhausted('quota exceeded: 20 requests per minute'), false);
  assert.equal(isQuotaExhausted('Rate limit reached for gpt-4 in organization org-x on tokens per min (TPM)'), false);
  assert.equal(isQuotaExhausted(''), false);
});

test('a status that says who refused overrides a quota-looking body', () => {
  // A gateway echoing a quota phrase alongside an authentication failure is
  // reporting the 401. Rotating on it spends the same bad credentials elsewhere.
  assert.equal(isQuotaExhausted('HTTP 401 unauthorized: insufficient credit'), false);
  assert.equal(isQuotaExhausted('status code: 503 — billing hard limit reached'), false);
});

test('an ambiguous status with a hard marker classifies as quota', () => {
  const bare = classifyFailure(new Error('insufficient_quota'));
  assert.equal(bare.reason, 'quota-exhausted');
  assert.equal(bare.retryable, false);

  // 429 is exactly the status that cannot be told apart without reading the body.
  const asRateLimit = classifyFailure(new Error('HTTP 429 insufficient_quota'));
  assert.equal(asRateLimit.reason, 'quota-exhausted');
  assert.equal(asRateLimit.statusCode, 429);

  const chinese = classifyFailure(new Error('HTTP 429 余额不足'));
  assert.equal(chinese.reason, 'quota-exhausted');
});

test('402 needs no body at all — the status is the answer', () => {
  const failure = classifyFailure({ statusCode: 402, message: 'Payment Required' });
  assert.equal(failure.reason, 'quota-exhausted');
  assert.equal(failure.retryable, false);
  assert.equal(failure.statusCode, 402);
});

test('a genuine rate limit still classifies as one', () => {
  // The pre-existing assertions in regression.test.ts, restated here because the
  // quota check runs before the status classifiers and must not swallow them.
  assert.equal(classifyFailure(new Error('HTTP 429 rate limited')).reason, 'rate-limited');
  assert.equal(classifyFailure({ code: 8 }).reason, 'rate-limited');
  assert.equal(classifyFailure(new Error('HTTP 429 quota exceeded: 20 requests per minute')).reason, 'rate-limited');
  assert.equal(classifyFailure(new Error('HTTP 429 rate limited')).retryable, true);
});

test('an authentication failure stays authentication even with quota wording', () => {
  const failure = classifyFailure(new Error('HTTP 401 authentication failed: insufficient credit'));
  assert.equal(failure.reason, 'auth');
  assert.equal(failure.retryable, false);
});

test('a server failure stays a server failure even with quota wording', () => {
  // A 5xx means the request did not complete, whatever the body claims. Retrying
  // it is right, and marking it non-retryable would drop a turn that would recover.
  const failure = classifyFailure(new Error('HTTP 503 service unavailable: billing hard limit reached'));
  assert.equal(failure.reason, 'server');
  assert.equal(failure.retryable, true);
});

test('an exhausted balance ends the attempt budget instead of spending it', () => {
  // The consequence the whole distinction exists for: a rate limit is worth the
  // remaining attempts, a spent account is not.
  const options = resolveRetryOptions({});
  assert.equal(shouldRetry(classifyFailure(new Error('HTTP 429 rate limited')), 0, options, false), true);
  assert.equal(shouldRetry(classifyFailure(new Error('HTTP 429 insufficient_quota')), 0, options, false), false);
});
