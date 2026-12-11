import test from 'node:test'
import assert from 'node:assert/strict'
import {
  inferContextWindow,
  resolveWindows,
  compactPolicy,
  cacheProfileFor,
  decideCompactTier,
  planCompactionChunks,
  DEFAULT_CONTEXT_WINDOW,
} from './window.js'

test('a configured window beats everything else', () => {
  assert.deepEqual(inferContextWindow('deepseek-v4.1-flash', 32_768, 1_048_576), {
    tokens: 32_768,
    source: 'configured',
  })
})

test('a window the provider reported is used with its provenance', () => {
  assert.deepEqual(inferContextWindow('some-unlisted-model', 0, 262_144), {
    tokens: 262_144,
    source: 'provider',
  })
})

test('a size suffix in the name is read as the window', () => {
  assert.deepEqual(inferContextWindow('glm-5-32k'), { tokens: 32 * 1024, source: 'inferred' })
  assert.deepEqual(inferContextWindow('vendor/model-1m'), { tokens: 1_000_000, source: 'inferred' })
})

test('an unknown name falls back to the default and says so', () => {
  assert.deepEqual(inferContextWindow('totally-unknown-model'), {
    tokens: DEFAULT_CONTEXT_WINDOW,
    source: 'default',
  })
})

// The batch path is what the provider panel renders. It must agree with the single-model
// path model for model, or the settings list and the context meter would disagree about
// the same model — which is exactly the class of bug the four-way source was added for.
test('a batch resolves each model the same way the single path does', () => {
  const models = ['glm-5.3', 'kimi-k3', 'qwen3.8-max', 'totally-unknown-model', 'glm-5-32k']
  const batch = resolveWindows(models, 0, () => 0)
  assert.deepEqual(
    batch.map((entry) => entry.model),
    models,
  )
  for (const entry of batch) {
    assert.deepEqual(
      { tokens: entry.window, source: entry.source },
      inferContextWindow(entry.model, 0, 0),
      `${entry.model} disagreed between the batch and single path`,
    )
  }
})

test('a batch lookup supplies the provider value, and a zero lookup does not', () => {
  const known = resolveWindows(['some-unlisted-model'], 0, () => 262_144)
  assert.deepEqual(known, [{ model: 'some-unlisted-model', window: 262_144, source: 'provider' }])

  const unknown = resolveWindows(['some-unlisted-model'], 0, () => 0)
  assert.equal(unknown[0].source, 'default')
  assert.equal(unknown[0].window, DEFAULT_CONTEXT_WINDOW)
})

test('a batch drops blanks and repeats instead of rendering duplicate rows', () => {
  const batch = resolveWindows(['glm-5.3', '', '   ', 'glm-5.3', 'kimi-k3'], 0, () => 0)
  assert.deepEqual(
    batch.map((entry) => entry.model),
    ['glm-5.3', 'kimi-k3'],
  )
})

test('a configured window applies to every model in the batch', () => {
  const batch = resolveWindows(['glm-5.3', 'kimi-k3'], 65_536, () => 1_048_576)
  assert.deepEqual(
    batch.map((entry) => entry.source),
    ['configured', 'configured'],
  )
  assert.deepEqual(
    batch.map((entry) => entry.window),
    [65_536, 65_536],
  )
})

test('an empty batch is not an error', () => {
  assert.deepEqual(resolveWindows([], 0, () => 0), [])
})

// The family table is the offline fallback for models the catalogue does not know. Its
// numbers are the vendors' published windows for the generation currently shipping; the
// table was once a generation stale and under-reported by 2x to 8x, which made the loop
// fold history far earlier than it needed to.
test('known families get their real window', () => {
  assert.equal(inferContextWindow('deepseek-v4.1-flash').tokens, 1_048_576)
  assert.equal(inferContextWindow('claude-sonnet-4').tokens, 1_000_000)
  assert.equal(inferContextWindow('gemini-2.5-pro').tokens, 1_048_576)
  assert.equal(inferContextWindow('kimi-k3').tokens, 1_000_000)
  assert.equal(inferContextWindow('qwen3.8-max').tokens, 1_000_000)
  assert.equal(inferContextWindow('glm-5.3').tokens, 1_048_576)
  // The older generation keeps its smaller window: this is a family table, not a global raise.
  assert.equal(inferContextWindow('gpt-4o').tokens, 128_000)
  // An explicit suffix still wins over the family.
  assert.equal(inferContextWindow('glm-5.3-32k').tokens, 32_768)
})

test('cache profile changes how eagerly history is folded', () => {
  assert.equal(cacheProfileFor('deepseek-v4.1-flash'), 'cache-preserving')
  assert.equal(cacheProfileFor('gpt-4o'), 'balanced')
  const ds = compactPolicy('deepseek-v4.1-flash')
  const gpt = compactPolicy('gpt-4o')
  assert.ok(ds.compact > gpt.compact, 'cache-preserving must compact later')
  assert.ok(ds.ceiling <= 0.95)
})

test('tiers step through watch, compact, reactive, ceiling', () => {
  const policy = compactPolicy('gpt-4o')
  const window = 100_000
  assert.equal(decideCompactTier(10_000, window, policy), 'none')
  assert.equal(decideCompactTier(65_000, window, policy), 'watch')
  assert.equal(decideCompactTier(80_000, window, policy), 'compact')
  assert.equal(decideCompactTier(90_000, window, policy), 'reactive')
  assert.equal(decideCompactTier(99_000, window, policy), 'ceiling')
  assert.equal(decideCompactTier(50_000, 0, policy), 'none')
})

// The fold used to be one request over the whole history. At a 1M window the trigger sits near
// 900k tokens, and a single request carrying that transcript exceeds the model input limit —
// so compaction failed exactly when it was needed.
test('compaction splits a large fold into requests that fit', () => {
  const budget = 60_000
  const sizes = [800, 2500, 400, 15000, 900, 32000, 1200, 700, 25000]
  const chunks = planCompactionChunks(sizes, budget)
  assert.ok(chunks.length > 1, 'a history larger than the budget must be split')
  for (const chunk of chunks) {
    const total = chunk.reduce((sum, index) => sum + Math.min(sizes[index], budget), 0)
    assert.ok(total <= budget, `chunk of ${total} tokens exceeds the ${budget} budget`)
  }
  // Every message is folded exactly once, in order.
  assert.deepEqual(chunks.flat(), [...sizes.keys()])
})

test('one message larger than the budget gets its own chunk', () => {
  // A single tool result can exceed the budget on its own; it must not be dropped, and it must
  // not be merged with anything else.
  const budget = 60_000
  const chunks = planCompactionChunks([100, 500_000, 100], budget)
  const huge = chunks.find((chunk) => chunk.includes(1))
  assert.ok(huge, 'the oversized message must appear')
  assert.equal(huge!.length, 1, 'it must be alone in its chunk')
  assert.deepEqual(chunks.flat(), [0, 1, 2])
})

test('a small history stays in one request', () => {
  const chunks = planCompactionChunks([1000, 2000, 3000], 60_000)
  assert.equal(chunks.length, 1)
})
