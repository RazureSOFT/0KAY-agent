import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Agent } from './agent.js'

/**
 * `behaviour.model` — a plugin default, and the one question it has to answer.
 *
 * The rule is "a value the operator has actually set wins". The hard part is not
 * comparing numbers, it is knowing whether the operator set one at all: the
 * constructor ships `temperature: 0.7`, so a user who chose 0.7 and a user who
 * never opened the settings page are the same value. `applySettings` therefore
 * records which fields were *sent*, and these tests pin that distinction — it is
 * invisible in the value and easy to break by "simplifying" it back to a
 * comparison against the default.
 */

function pluginRoot(manifest: Record<string, unknown>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-model-'))
  const dir = path.join(root, 'tuned')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ name: 'tuned', ...manifest }))
  return root
}

async function agentWith(root: string, settings: Record<string, unknown> = {}): Promise<Agent> {
  const agent = new Agent()
  // Written directly, then reloaded: `applySettings` would rebuild the tool
  // registry, and these tests are about the model defaults, not the tools.
  ;(agent as any).settings.plugins_dir = root
  ;(agent as any).settings.plugins_enabled = ''
  for (const [key, value] of Object.entries(settings)) (agent as any).settings[key] = value
  await agent.reloadExtensions()
  return agent
}

const effective = (agent: Agent) => ({
  temperature: (agent as any).effectiveTemperature(),
  maxTokens: (agent as any).effectiveMaxTokens(4096),
})

test('a plugin default applies when the operator never set the field', async () => {
  const root = pluginRoot({ behaviour: { model: { temperature: 0.15 } } })
  const agent = await agentWith(root, { temperature: 0.7 })
  assert.equal(effective(agent).temperature, 0.15)
  fs.rmSync(root, { recursive: true, force: true })
})

test('an operator value survives even when it equals the built-in default', async () => {
  const root = pluginRoot({ behaviour: { model: { temperature: 0.15 } } })
  const agent = await agentWith(root)
  // The operator sends 0.7 — the same number as the constructor default. A
  // value comparison would call this "unset" and hand the field to the plugin.
  agent.applySettings({ temperature: 0.7 } as any)
  assert.equal(effective(agent).temperature, 0.7)
  fs.rmSync(root, { recursive: true, force: true })
})

test('an explicit operator value wins over the plugin default', async () => {
  const root = pluginRoot({ behaviour: { model: { temperature: 0.15 } } })
  const agent = await agentWith(root)
  agent.applySettings({ temperature: 1.2 } as any)
  assert.equal(effective(agent).temperature, 1.2)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a poll that re-sends the same value still counts as the operator setting it', async () => {
  const root = pluginRoot({ behaviour: { model: { temperature: 0.15 } } })
  const agent = await agentWith(root)
  agent.applySettings({ temperature: 0.4 } as any)
  // The settings poll sends every field on every tick. The second tick changes
  // nothing, and must not be mistaken for "nobody ever set this".
  agent.applySettings({ temperature: 0.4 } as any)
  assert.equal(effective(agent).temperature, 0.4)
  fs.rmSync(root, { recursive: true, force: true })
})

test('with no plugin loaded the operator value is used unchanged', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-empty-'))
  const agent = new Agent()
  ;(agent as any).settings.plugins_dir = root
  // An allow-list naming a plugin that does not exist, so the bundled plugins
  // cannot load either: this test is about the no-plugin case, and the bundled
  // set ships its own `behaviour.model`.
  ;(agent as any).settings.plugins_enabled = 'none-such-plugin'
  await agent.reloadExtensions()
  ;(agent as any).settings.temperature = 0.9
  assert.deepEqual(effective(agent), { temperature: 0.9, maxTokens: 4096 })
  fs.rmSync(root, { recursive: true, force: true })
})

test('a plugin max_tokens is a floor on the computed budget, never a ceiling', async () => {
  const root = pluginRoot({ behaviour: { model: { max_tokens: 9000 } } })
  const agent = await agentWith(root)
  // The turn's own estimate is smaller: the plugin asked for room, so it gets it.
  assert.equal((agent as any).effectiveMaxTokens(4096), 9000)
  // The estimate is already larger: a plugin may not truncate a turn the
  // estimator sized on purpose.
  assert.equal((agent as any).effectiveMaxTokens(12000), 12000)
  fs.rmSync(root, { recursive: true, force: true })
})

test('a model default follows the plugin, and leaves with it', async () => {
  const root = pluginRoot({ behaviour: { model: { temperature: 0.15 } } })
  const agent = new Agent()
  ;(agent as any).settings.plugins_dir = root
  // Only the fixture: the bundled plugins ship their own `behaviour.model`, and
  // this test is about one plugin's default arriving and then leaving.
  ;(agent as any).settings.plugins_enabled = 'tuned'
  await agent.reloadExtensions()
  ;(agent as any).settings.temperature = 0.7
  assert.equal(effective(agent).temperature, 0.15)
  const result = await agent.runDirect('extensions_unload', JSON.stringify({ name: 'tuned' }))
  assert.equal(result.success, true)
  // Unloading removes the default as well as the prompt text: a plugin that is
  // not loaded must not keep steering the request.
  assert.equal(effective(agent).temperature, 0.7)
  fs.rmSync(root, { recursive: true, force: true })
})

/**
 * Where a plugin tool lands in progressive disclosure.
 *
 * A plugin tool is in no entry of the static group index, which made it
 * "always loaded" for visibility but absent from the deferred index — so a
 * plugin that filed its tool under a group got neither the tool in the array nor
 * the group in the index. It simply vanished from the prompt.
 */
test('a plugin tool filed under a group is listed in the deferred index', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-group-'))
  const dir = path.join(root, 'boxed')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    name: 'boxed',
    entry: 'index.mjs',
    permissions: ['tools:register'],
    behaviour: { tools: { group: { pluginbox: ['boxed_tool'] } } },
  }))
  fs.writeFileSync(path.join(dir, 'index.mjs'), `
export default function register(api) {
  api.addTool({ name: 'boxed_tool', description: 'x', parameters: { type: 'object', properties: {} }, execute: async () => ({ success: true, data: null }) })
  return {}
}`)

  const agent = new Agent()
  ;(agent as any).settings.plugins_dir = root
  ;(agent as any).settings.plugins_enabled = 'boxed'
  ;(agent as any).settings.tool_disclosure = 'progressive'
  await agent.reloadExtensions()

  const index = (agent as any).deferredIndex('t1') as string
  assert.match(index, /pluginbox \(boxed_tool\)/)
  // And loading it is possible: the index would otherwise advertise a group
  // whose own load action refuses.
  assert.equal((agent as any).loadGroup('t1', 'pluginbox'), true)
  fs.rmSync(root, { recursive: true, force: true })
})
