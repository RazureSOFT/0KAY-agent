import test from 'node:test'
import assert from 'node:assert/strict'
import { inferContextWindow, resolveWindows, DEFAULT_CONTEXT_WINDOW } from './window.js'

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
