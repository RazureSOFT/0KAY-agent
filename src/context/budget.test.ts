import test from 'node:test'
import assert from 'node:assert/strict'
import { inferContextWindow, compactPolicy, decideCompactTier, cacheProfileFor, planCompactionChunks, DEFAULT_CONTEXT_WINDOW } from './window.js'
import { allocateBudget, overBudget } from './budget.js'

// The window has to come from somewhere before the loop can decide anything.
// Precedence matters: a hand-typed value must win, an explicit `-32k` suffix
// must beat the family guess, and an unknown model must still get a usable
// number instead of 0 (which used to mean "never compact").

test('configured value wins over everything', () => {
  const info = inferContextWindow('deepseek-v4-flash', 64000, 128000)
  assert.deepEqual(info, { tokens: 64000, source: 'configured' })
})

test('provider value beats inference', () => {
  const info = inferContextWindow('deepseek-v4-flash', 0, 65536)
  assert.deepEqual(info, { tokens: 65536, source: 'provider' })
})

test('an explicit size suffix beats the family table', () => {
  assert.equal(inferContextWindow('qwen2.5-32k').tokens, 32 * 1024)
  assert.equal(inferContextWindow('some-model-1m').tokens, 1_000_000)
})

test('known families get their real window', () => {
  // These are the vendors' published windows for the current generation, checked against their
  // docs. The old expectations here (128k for DeepSeek, 200k for Claude) were the values this
  // table used to claim, and the table was a generation stale.
  assert.equal(inferContextWindow('deepseek-v4-flash').tokens, 1_048_576)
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

test('an unknown model falls back instead of reporting zero', () => {
  const info = inferContextWindow('totally-new-model')
  assert.equal(info.tokens, DEFAULT_CONTEXT_WINDOW)
  assert.equal(info.source, 'default')
})

test('cache profile changes how eagerly history is folded', () => {
  assert.equal(cacheProfileFor('deepseek-v4-flash'), 'cache-preserving')
  assert.equal(cacheProfileFor('gpt-4o'), 'balanced')
  const ds = compactPolicy('deepseek-v4-flash')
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

test('budget never exceeds the window and keeps room for the reply', () => {
  for (const window of [8_000, 32_768, 128_000, 1_000_000]) {
    const budget = allocateBudget(window)
    const sum = budget.system + budget.tools + budget.skills + budget.history + budget.toolResults
    assert.ok(sum <= budget.usable, `${window}: ${sum} > ${budget.usable}`)
    assert.ok(budget.outputReserve > 0)
    assert.ok(budget.history > budget.toolResults, 'history deserves the biggest share')
  }
})

test('a tiny window still gives every block something', () => {
  const budget = allocateBudget(8_000)
  assert.ok(budget.system >= 1)
  assert.ok(budget.tools >= 1)
  assert.ok(budget.history >= 1)
})

test('overBudget reports the trimming order', () => {
  const budget = allocateBudget(128_000)
  const order = overBudget(budget, {
    system: 0,
    tools: 0,
    skills: 0,
    history: budget.history + 1,
    toolResults: budget.toolResults + 1,
    used: 0,
  })
  assert.deepEqual(order, ['toolResults', 'history'])
})

test('compaction splits a large fold into requests that fit', () => {
  // The fold used to be one request over the whole history. At a 1M window the trigger sits near
  // 900k tokens, and a single request carrying that transcript exceeds the model input limit —
  // so compaction failed exactly when it was needed.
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
