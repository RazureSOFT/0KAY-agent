import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Agent } from './agent.js'

/**
 * The `extensions_unload` route.
 *
 * The registry-level behaviour is covered in `plugins/host.test.ts`; what these
 * tests are about is the seam between that and the agent, because that seam is
 * where the unload can look like it worked and quietly not:
 *
 *  - the tool has to leave the *agent's* registry, not just the host's list,
 *    or the model keeps calling a tool nothing answers;
 *  - the exclusion has to survive `reloadExtensions()`, which `applySettings()`
 *    calls unconditionally on the settings poll;
 *  - and it has to be reversible, because a disable button with no enable
 *    counterpart means restarting the process.
 */

function pluginRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ext-'))
}

function writePlugin(root: string, name: string): void {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify({
      name,
      entry: 'index.mjs',
      permissions: ['tools:register', 'hooks:prompt'],
      behaviour: { prompt: `prompt from ${name}` },
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'index.mjs'),
    `export default function register(api) {
      api.addTool({ name: '${name}_tool', description: 'from ${name}', execute: () => ({ success: true, data: {} }) })
      return {}
    }`,
  )
}

/** An agent whose plugin directory is a fresh temp root with two plugins in it. */
async function agentWithPlugins(): Promise<{ agent: Agent; root: string }> {
  const root = pluginRoot()
  writePlugin(root, 'alpha')
  writePlugin(root, 'beta')
  const agent = new Agent()
  // Written directly rather than through applySettings: that ends in a tool
  // rebuild, which would replace the registry this test inspects.
  ;(agent as any).settings.plugins_dir = root
  ;(agent as any).settings.plugins_enabled = ''
  await agent.reloadExtensions()
  return { agent, root }
}

const toolNames = (agent: Agent): string[] => (agent as any).tools.names()

test('extensions_unload removes the plugin\'s tool from the agent registry', async () => {
  const { agent, root } = await agentWithPlugins()
  try {
    assert.ok(toolNames(agent).includes('alpha_tool'))
    const result = await agent.runDirect('extensions_unload', JSON.stringify({ name: 'alpha' }))
    assert.equal(result.success, true, result.error)
    // Gone from the registry the model reads, not only from the host's listing.
    assert.equal(toolNames(agent).includes('alpha_tool'), false)
    assert.ok(toolNames(agent).includes('beta_tool'), 'the other plugin must keep working')
    // And the report is the server's truth, not an echo of the request. The
    // bundled plugins load from the second root as well, so this asserts on the
    // absence of `alpha` rather than on an exact list.
    const report = JSON.parse(result.result)
    assert.equal(report.unloaded, 'alpha')
    assert.deepEqual(report.removedTools, ['alpha_tool'])
    const names = report.plugins.map((plugin: any) => plugin.manifest.name)
    assert.equal(names.includes('alpha'), false, 'the unloaded plugin must leave the report')
    assert.ok(names.includes('beta'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an unloaded plugin does not come back on the next reload', async () => {
  // applySettings() calls reloadExtensions() unconditionally, and the settings
  // poll calls applySettings() on a timer. Without an exclusion that outlives
  // the reload, "disable" lasts until the next poll.
  const { agent, root } = await agentWithPlugins()
  try {
    await agent.runDirect('extensions_unload', JSON.stringify({ name: 'alpha' }))
    await agent.reloadExtensions()
    assert.equal(toolNames(agent).includes('alpha_tool'), false)
    assert.ok(toolNames(agent).includes('beta_tool'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an unload survives a settings write that leaves the enabled list alone', async () => {
  // The realistic path: the settings page changes an unrelated field, the agent
  // applies it, the tail of applySettings reloads plugins.
  const { agent, root } = await agentWithPlugins()
  try {
    await agent.runDirect('extensions_unload', JSON.stringify({ name: 'alpha' }))
    agent.applySettings({ minimal_mode: true })
    // applySettings fires the reload without awaiting it; give it the turn.
    await new Promise((resolve) => setImmediate(resolve))
    await (agent as any).reloadExtensions()
    assert.equal(toolNames(agent).includes('alpha_tool'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an explicit reload with an enabled list brings the plugin back', async () => {
  // Disable has to be reversible without a restart, or it is not a toggle.
  const { agent, root } = await agentWithPlugins()
  try {
    await agent.runDirect('extensions_unload', JSON.stringify({ name: 'alpha' }))
    assert.equal(toolNames(agent).includes('alpha_tool'), false)

    const result = await agent.runDirect('extensions_reload', JSON.stringify({ enabled: 'alpha,beta' }))
    assert.equal(result.success, true, result.error)
    assert.ok(toolNames(agent).includes('alpha_tool'), 'an explicit enabled list is a re-enable request')
    assert.ok(toolNames(agent).includes('beta_tool'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a bare reload does not re-enable what was unloaded', async () => {
  // The distinction the route draws: `{enabled}` is a request, no `enabled` is
  // a refresh. If a bare reload re-enabled, the poll would undo every unload.
  const { agent, root } = await agentWithPlugins()
  try {
    await agent.runDirect('extensions_unload', JSON.stringify({ name: 'alpha' }))
    const result = await agent.runDirect('extensions_reload', '{}')
    assert.equal(result.success, true, result.error)
    assert.equal(toolNames(agent).includes('alpha_tool'), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('extensions_unload without a name is refused', async () => {
  const { agent, root } = await agentWithPlugins()
  try {
    const result = await agent.runDirect('extensions_unload', '{}')
    assert.equal(result.success, false)
    assert.match(result.error, /needs a name/)
    // Nothing was removed on the way to the error.
    assert.ok(toolNames(agent).includes('alpha_tool'))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('extensions_unload of an unknown plugin reports a failure, not a silent success', async () => {
  // Success here would be the worst answer: the caller would believe a plugin
  // it never managed to name had been stopped.
  const { agent, root } = await agentWithPlugins()
  try {
    const result = await agent.runDirect('extensions_unload', JSON.stringify({ name: 'nope' }))
    assert.equal(result.success, false)
    assert.match(result.error, /plugin not loaded: nope/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
