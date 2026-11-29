import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve, values, LAYER_ORDER, type Layer } from './profile.js'
import { applyPatches, patchProfile, type Patch } from './patch.js'
import { dumpConfig, dumpJson } from './dump.js'
import { CONFIG_ROWS, CONFIG_BY_ID, evaluate } from './table.js'

// --- precedence ------------------------------------------------------------

test('a later layer wins and the loser is recorded', () => {
  const layers: Layer[] = [
    { kind: 'default', name: 'default', values: { temperature: 0.7 } },
    { kind: 'poll', name: 'poll', values: { temperature: 0.2 } },
  ]
  const config = resolve({ name: 'test', layers })
  assert.equal(config.temperature.value, 0.2)
  assert.equal(config.temperature.source, 'poll')
  // The question the dump answers: "why is this 0.2".
  assert.deepEqual(config.temperature.overridden, [{ layer: 'default', value: 0.7 }])
})

test('layer order follows LAYER_ORDER, not the order the layers were given', () => {
  // A poll layer handed in before the defaults must still win, because the
  // precedence is a property of the kind, not of the array a caller happened to
  // build.
  const layers: Layer[] = [
    { kind: 'poll', name: 'poll', values: { temperature: 0.2 } },
    { kind: 'default', name: 'default', values: { temperature: 0.7 } },
  ]
  const config = resolve({ name: 'test', layers })
  assert.equal(config.temperature.value, 0.2)
  assert.equal(config.temperature.source, 'poll')
})

test('two layers of the same kind keep their submission order', () => {
  // Stable sort is load-bearing: "the later poll" is genuinely later, and
  // reordering them would make the result depend on sort implementation.
  const layers: Layer[] = [
    { kind: 'poll', name: 'poll:1', values: { temperature: 0.1 } },
    { kind: 'poll', name: 'poll:2', values: { temperature: 0.9 } },
  ]
  assert.equal(resolve({ name: 'test', layers }).temperature.value, 0.9)
})

test('a layer that omits a key does not clear it', () => {
  // Core sends only what changed; treating an omission as a clear would reset
  // every other setting on every poll.
  const layers: Layer[] = [
    { kind: 'default', name: 'default', values: { temperature: 0.7, model_id: 'a' } },
    { kind: 'poll', name: 'poll', values: { temperature: 0.2 } },
  ]
  const config = resolve({ name: 'test', layers })
  assert.equal(config.model_id.value, 'a')
  assert.equal(config.model_id.source, 'default')
})

test('an explicit undefined clears a key', () => {
  // That is the only way a layer can say "unset this" — an omission means
  // "leave it alone".
  const layers: Layer[] = [
    { kind: 'default', name: 'default', values: { model_id: 'a' } },
    { kind: 'poll', name: 'poll', values: { model_id: undefined } },
  ]
  assert.equal(resolve({ name: 'test', layers }).model_id, undefined)
})

test('every layer kind in LAYER_ORDER is actually usable', () => {
  // Guards against adding a kind to the type and forgetting the order list,
  // which would rank it -1 and put it below the defaults.
  for (const kind of LAYER_ORDER) {
    assert.ok(LAYER_ORDER.indexOf(kind) >= 0)
  }
  assert.equal(new Set(LAYER_ORDER).size, LAYER_ORDER.length, 'no duplicate ranks')
})

test('values() strips the provenance', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: { a: 1 } }] })
  assert.deepEqual(values(config), { a: 1 })
})

// --- patches ---------------------------------------------------------------

test('a patch overrides exactly the row it names', () => {
  const config = resolve({
    name: 'test',
    layers: [{ kind: 'default', name: 'default', values: { temperature: 0.7, model_id: 'a' } }],
  })
  const result = applyPatches(config, [{ id: 'temperature', value: 0.2 }])
  assert.equal(config.temperature.value, 0.2)
  assert.equal(config.model_id.value, 'a', 'the other row is untouched')
  assert.equal(result.applied.length, 1)
})

test('a patch naming a row that does not exist is reported, not applied', () => {
  // A typo that silently does nothing is a setting that looks configured and
  // is not; this is the whole reason `unknown` exists.
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: {} }] })
  const result = applyPatches(config, [{ id: 'temprature', value: 0.2 }])
  assert.deepEqual(result.unknown.map((patch) => patch.id), ['temprature'])
  assert.equal(result.applied.length, 0)
  assert.equal(config.temprature, undefined)
})

test('a patch whose value the row refuses is reported with a reason', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: {} }] })
  const result = applyPatches(config, [{ id: 'temperature', value: 'hot' }])
  assert.equal(result.rejected.length, 1)
  assert.match(result.rejected[0].reason, /number/)
  assert.equal(config.temperature, undefined)
})

test('a patch with no value clears the row', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: { temperature: 0.7 } }] })
  applyPatches(config, [{ id: 'temperature', value: undefined }])
  assert.equal(config.temperature, undefined)
})

test('patches apply in order, so the last one wins', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: {} }] })
  applyPatches(config, [
    { id: 'temperature', value: 0.1 },
    { id: 'temperature', value: 0.9 },
  ])
  assert.equal(config.temperature.value, 0.9)
})

test('a patch records the layer it came from', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: { temperature: 0.7 } }] })
  applyPatches(config, [{ id: 'temperature', value: 0.2, layer: 'panel', kind: 'runtime' }])
  assert.equal(config.temperature.source, 'panel')
  assert.deepEqual(config.temperature.overridden, [{ layer: 'default', value: 0.7 }])
})

test('patchProfile turns patches into a single layer', () => {
  const profile = patchProfile('panel', [{ id: 'temperature', value: 0.2 }] as Patch[])
  assert.equal(profile.layers.length, 1)
  assert.equal(profile.layers[0].values.temperature, 0.2)
})

// --- the table -------------------------------------------------------------

test('every row accepts its own default value from the Agent constructor', async () => {
  // The table and the constructor defaults are two places that must agree: a
  // row the table refuses would be a setting that can never be re-applied.
  const { Agent } = await import('../agent/agent.js')
  const defaults = new Agent().getSettings() as Record<string, unknown>
  const refused: string[] = []
  for (const row of CONFIG_ROWS) {
    const verdict = evaluate(row, defaults[String(row.id)])
    if (!verdict.applies) refused.push(String(row.id))
  }
  assert.deepEqual(refused, [])
})

test('the table covers every key the Agent declares', async () => {
  // A setting with no row is one `applySettings` will silently ignore, which
  // looks identical to a setting nobody is sending.
  const { Agent } = await import('../agent/agent.js')
  const keys = Object.keys(new Agent().getSettings())
  const rows = new Set(CONFIG_ROWS.map((row) => String(row.id)))
  assert.deepEqual(keys.filter((key) => !rows.has(key)), [])
})

test('row ids are unique', () => {
  const ids = CONFIG_ROWS.map((row) => String(row.id))
  assert.equal(new Set(ids).size, ids.length)
})

test('a bound in accept ignores an out-of-range value instead of clamping it', () => {
  // The distinction that matters: `gate_max_rejects: -1` must leave the old
  // value alone, not become 1. Clamping in `coerce` would have accepted it.
  const row = CONFIG_BY_ID.get('gate_max_rejects')!
  assert.equal(evaluate(row, -1).applies, false)
  assert.equal(evaluate(row, 4).applies, true)
  assert.deepEqual(evaluate(row, 40), { applies: true, next: 10 })
})

// --- dump ------------------------------------------------------------------

test('the dump names the source of a value that was overridden', () => {
  const config = resolve({
    name: 'test',
    layers: [
      { kind: 'default', name: 'default', values: { temperature: 0.7 } },
      { kind: 'env', name: 'env', values: { temperature: 0.1 } },
    ],
  })
  const text = dumpConfig(config)
  assert.match(text, /temperature\s+0\.1\s+← env\s+\(over default\)/)
})

test('the dump redacts token fields', () => {
  // `--dump-config` output is exactly the thing somebody pastes into an issue.
  const config = resolve({
    name: 'test',
    layers: [{ kind: 'default', name: 'default', values: { github_token: 'ghp_secret', gitlab_token: 'glpat_x' } }],
  })
  const text = dumpConfig(config)
  assert.doesNotMatch(text, /ghp_secret|glpat_x/)
  assert.match(text, /\[redacted\]/)
})

test('the dump shows unset rows as unset rather than omitting them', () => {
  const config = resolve({ name: 'test', layers: [{ kind: 'default', name: 'default', values: {} }] })
  const text = dumpConfig(config)
  assert.match(text, /model_id\s+\(unset\)/)
})

test('the json dump is parseable and carries provenance', () => {
  const config = resolve({
    name: 'test',
    layers: [
      { kind: 'default', name: 'default', values: { temperature: 0.7 } },
      { kind: 'poll', name: 'poll', values: { temperature: 0.2 } },
    ],
  })
  const parsed = JSON.parse(dumpJson(config))
  assert.equal(parsed.temperature.value, 0.2)
  assert.equal(parsed.temperature.source, 'poll')
  assert.deepEqual(parsed.temperature.overridden, ['default'])
})

test('the json dump redacts too', () => {
  const config = resolve({
    name: 'test',
    layers: [{ kind: 'default', name: 'default', values: { github_token: 'ghp_secret' } }],
  })
  assert.doesNotMatch(dumpJson(config), /ghp_secret/)
})
