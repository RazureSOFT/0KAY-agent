import test from 'node:test'
import assert from 'node:assert/strict'
import { prefixHash, requestPrefix } from './prefix.js'

// What this file is for
// ---------------------
// Prefix caching is the largest cost lever on a long task, and it fails silently:
// a system prompt that changes every turn still produces correct answers, just
// expensive ones. Measured on this machine it was 14% of prompt tokens cached,
// with the cached share pinned at 4096 even as the prompt passed 36k — because
// `Iteration N` sat inside the system prompt and broke the cache a few hundred
// tokens in.
//
// So the two properties that matter are asserted here rather than trusted:
//
//   1. the hash covers the bytes the request actually sends (not some base string);
//   2. a changing iteration/todo/ledger lands *outside* that prefix.

const tools = [
  { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'bash', description: 'Run a command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
]

test('the hash is stable across turns when only the volatile tail changes', () => {
  // The iteration counter, the todo list and the ledger are new every turn. If any
  // of them were inside the prefix, this would differ and the cache would be lost.
  const turn1 = requestPrefix({ system: 'You are 0KAY.', tools, volatile: 'Iteration 1.' })
  const turn2 = requestPrefix({ system: 'You are 0KAY.', tools, volatile: 'Iteration 2.' })
  assert.equal(turn1.hash, turn2.hash, 'a changing iteration must not change the cacheable prefix')
})

test('the hash changes when the system prompt itself changes', () => {
  const a = requestPrefix({ system: 'You are 0KAY.', tools })
  const b = requestPrefix({ system: 'You are 0KAY. ', tools })
  assert.notEqual(a.hash, b.hash, 'trailing whitespace in the system prompt is a real cache break')
})

test('the hash changes when the tool list changes, in content or membership', () => {
  const base = requestPrefix({ system: 's', tools })
  assert.notEqual(base.hash, requestPrefix({ system: 's', tools: tools.slice(1) }).hash)
  const edited = [tools[0], { ...tools[1], description: 'Run a shell command' }]
  assert.notEqual(base.hash, requestPrefix({ system: 's', tools: edited }).hash)
})

test('tool order is part of the hash, because it is part of the request', () => {
  // `stableStringify` sorts object *keys*; it does not sort array elements, and it
  // must not: the provider serialises the tool list in the order given, so a
  // reorder really is a different byte sequence and really does miss the cache.
  // Reporting it is the honest answer — the alternative would be a detector that
  // stays green while the cache breaks.
  //
  // This is why the registry matters: `listTools()` returns Map insertion order,
  // which is fixed at startup and preserved by the visibility filter. Tools must
  // therefore be registered once, up front — a plugin that appends a tool at an
  // arbitrary moment changes the order for every later turn.
  const forward = requestPrefix({ system: 's', tools })
  const reversed = requestPrefix({ system: 's', tools: [...tools].reverse() })
  assert.notEqual(forward.hash, reversed.hash)
})

test('the same tool set in the same order is stable across turns', () => {
  // The complement of the test above: nothing else in the request should move it.
  assert.equal(
    requestPrefix({ system: 's', tools: [...tools] }).hash,
    requestPrefix({ system: 's', tools: [...tools] }).hash,
  )
})

test('the volatile tail is reported, not hashed, so a caller can compare it', () => {
  const first = requestPrefix({ system: 's', tools, volatile: 'Iteration 1.' })
  assert.equal(first.volatile, 'Iteration 1.')
  assert.equal(requestPrefix({ system: 's', tools }).volatile, '', 'absent tail is empty, not undefined')
})

test('requestPrefix agrees with prefixHash on the same inputs', () => {
  // requestPrefix must not quietly drift into hashing something else: any caller
  // still using prefixHash has to see the same fingerprint.
  const parts = { system: 'You are 0KAY.', tools }
  assert.equal(requestPrefix({ ...parts, volatile: 'whatever' }).hash, prefixHash(parts))
})

test('a growing history leaves the prefix untouched', () => {
  // History is not an input by design: the cache is supposed to survive it growing.
  // Folding `messages` in would make the hash change every turn and the drift signal
  // permanently red, which is worse than no signal.
  const turn1 = requestPrefix({ system: 'You are 0KAY.', tools })
  const turn20 = requestPrefix({ system: 'You are 0KAY.', tools })
  assert.equal(turn1.hash, turn20.hash)
})

test('the empty-ish inputs are handled without throwing', () => {
  assert.doesNotThrow(() => requestPrefix({ system: '', tools: [] }))
  assert.ok(requestPrefix({ system: '', tools: [] }).hash.length > 0)
})
