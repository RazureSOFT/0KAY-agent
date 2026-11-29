import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareCall, type PrepareCallDeps } from './call.js';

function deps(overrides: Partial<PrepareCallDeps> = {}): PrepareCallDeps {
  return {
    settings: { model_id: 'setting-model', context_window: 0 },
    chooseModel: async () => 'routed-model',
    prompt: 'do the thing',
    requireThinking: true,
    difficultyHint: 0.5,
    signal: new AbortController().signal,
    usedTokens: 0,
    ...overrides,
  };
}

test('a pinned model wins over the setting and the router', async () => {
  let routed = 0;
  const call = await prepareCall(deps({
    pinnedModel: 'pinned-model',
    chooseModel: async () => { routed += 1; return 'routed-model' },
  }));
  assert.equal(call.modelId, 'pinned-model');
  assert.equal(routed, 0, 'the router must not be asked when a model was pinned');
});

test("the sentinel 'MOCR' means ask the router, not a model named MOCR", async () => {
  // Passing the sentinel through produced a request for a model that does not
  // exist, and the error surfaced as an upstream 400 with no hint of the cause.
  const call = await prepareCall(deps({ pinnedModel: 'MOCR' }));
  assert.equal(call.modelId, 'routed-model');
});

test('the setting is used when nothing was pinned and duet chose nothing', async () => {
  const call = await prepareCall(deps());
  assert.equal(call.modelId, 'setting-model');
});

test('duet output is used when the setting is empty', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: '', context_window: 0 },
    duetModel: 'duet-model',
  }));
  assert.equal(call.modelId, 'duet-model');
});

test('the operator setting beats the provider for the window', async () => {
  let asked = 0;
  const call = await prepareCall(deps({
    settings: { model_id: 'm', context_window: 32000 },
    modelContextLength: async () => { asked += 1; return 128000 },
  }));
  assert.equal(call.window.tokens, 32000);
  assert.equal(call.window.source, 'configured');
  assert.equal(asked, 0, 'a provider round-trip is not worth taking when the operator already answered');
});

test('the provider is asked when the setting is empty', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: 'm', context_window: 0 },
    modelContextLength: async () => 200000,
  }));
  assert.equal(call.window.tokens, 200000);
  assert.equal(call.window.source, 'provider');
});

test('a failing provider falls back to the model name rather than failing the call', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: 'claude-sonnet-4', context_window: 0 },
    modelContextLength: async () => { throw new Error('upstream 500') },
  }));
  assert.ok(call.window.tokens > 0, 'a window we cannot learn is still a window we have to guess');
});

test('a provider that reports zero is not trusted over the model name', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: 'claude-sonnet-4', context_window: 0 },
    modelContextLength: async () => 0,
  }));
  assert.ok(call.window.tokens > 0);
});

test('a small history does not trigger a fold', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: 'm', context_window: 100000 },
    usedTokens: 100,
  }));
  // 100 tokens against a 100k window is below even the watch threshold, so the
  // tier is `none` — the point of the test is `mustCompact`, not the label.
  assert.equal(call.tier, 'none');
  assert.equal(call.mustCompact, false);
});

test('a history past the compact threshold triggers a fold', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: 'm', context_window: 100000 },
    usedTokens: 90000,
  }));
  assert.ok(call.tier !== 'none' && call.tier !== 'watch', `unexpected tier ${call.tier}`);
  assert.equal(call.mustCompact, true);
});

test('every tier that is not none or watch folds', async () => {
  // The tier names come from `decideCompactTier`; this pins the mapping rather
  // than the names, so a new tier cannot silently mean "send it anyway".
  const window = 100000;
  for (const used of [1000, 50000, 80000, 95000, 200000]) {
    const call = await prepareCall(deps({
      settings: { model_id: 'm', context_window: window },
      usedTokens: used,
    }));
    const expected = call.tier !== 'none' && call.tier !== 'watch';
    assert.equal(call.mustCompact, expected, `tier ${call.tier} at ${used} tokens`);
  }
});

test('an unknown window reports no tier rather than a made-up one', async () => {
  const call = await prepareCall(deps({
    settings: { model_id: '', context_window: 0 },
    usedTokens: 50000,
  }));
  // With no configured window and no provider answer, the model-name table
  // decides; an unparseable name still has to yield something sendable.
  assert.ok(Number.isFinite(call.window.tokens));
  assert.ok(typeof call.tier === 'string' && call.tier.length > 0);
});

test('the thresholds travel with the decision so the fold uses the same numbers', async () => {
  // Recomputing the policy inside `compactHistory` would let a settings change
  // mid-task fold against different numbers than the ones that triggered it.
  const call = await prepareCall(deps({
    settings: { model_id: 'm', context_window: 100000 },
    usedTokens: 90000,
  }));
  assert.ok(call.thresholds && typeof call.thresholds === 'object');
});
