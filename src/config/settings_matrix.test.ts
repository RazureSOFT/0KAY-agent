import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Agent } from '../agent/agent.js'

/**
 * A golden master for `applySettings`.
 *
 * The settings layer is about to be restructured: ninety `if (typeof ...)`
 * branches become a declarative table. Every one of those branches encodes a
 * different rule — some write any value of the right type, some refuse empty
 * strings, some clamp, some compare against the current value first — and the
 * suite touches perhaps a dozen of them.
 *
 * So the rule set is captured here before anything moves. The table below is
 * the *only* thing that knows what "unchanged" means, and it was produced by
 * the implementation it describes: every candidate value is pushed through and
 * the resulting settings are recorded verbatim.
 *
 * Regenerate with `UPDATE_GOLDEN=1`. A diff in the fixture is a behaviour
 * change, which is exactly the point — it should be reviewed, not rubber-stamped.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN = path.join(HERE, 'settings.golden.json')

/**
 * Candidate values, applied one at a time to every setting.
 *
 * Deliberately includes the wrong type for each field: a string where a number
 * is expected is how the settings poll actually fails (Core sends everything as
 * a string when a widget changes), and the guard is what decides whether that
 * lands or is ignored.
 */
const CANDIDATES: unknown[] = [
  '',
  '   ',
  'x',
  'all',
  'read-only',
  42,
  0,
  -1,
  1.7,
  1_000_000,
  true,
  false,
]

/** The settings object an Agent starts with, captured before anything mutates it. */
function defaultSettings(): Record<string, unknown> {
  const agent = new Agent()
  return JSON.parse(JSON.stringify(agent.getSettings()))
}

function capture(): Record<string, string> {
  const agent = new Agent()
  // The async refreshers read plugin directories, the MCP list and the skills
  // folder from disk. This fixture is about value coercion — the side effects
  // are covered by their own tests — so they are stubbed to keep 564 cases from
  // turning into 564 disk scans.
  const anyAgent = agent as any
  anyAgent.reloadExtensions = async () => {}
  anyAgent.refreshPluginTools = async () => {}
  anyAgent.refreshMcpServers = async () => {}
  anyAgent.refreshPluginSkills = async () => {}
  anyAgent.mcp = { configure: () => {}, refresh: async () => {} }

  const defaults = defaultSettings()
  const fields = Object.keys(defaults)
  const out: Record<string, string> = {}

  for (const field of fields) {
    for (const value of CANDIDATES) {
      // Reset rather than reconstruct: a fresh Agent per case would be 564
      // registries, and the constructor's own state is not what is under test.
      anyAgent.settings = JSON.parse(JSON.stringify(defaults))
      const key = `${field}|${JSON.stringify(value) ?? String(value)}`
      try {
        agent.applySettings({ [field]: value } as any)
        out[key] = JSON.stringify(agent.getSettings()[field as keyof ReturnType<typeof agent.getSettings>])
      } catch (error: any) {
        // A throw is behaviour too: `guard_rules` that cannot be parsed must
        // keep throwing the same way after the table lands.
        out[key] = `THROW ${error?.message ?? String(error)}`
      }
    }
  }
  return out
}

test('applySettings behaves exactly as it did before the config table', () => {
  const actual = capture()
  if (process.env.UPDATE_GOLDEN === '1') {
    fs.writeFileSync(GOLDEN, `${JSON.stringify(actual, null, 2)}\n`, 'utf-8')
    return
  }
  assert.ok(fs.existsSync(GOLDEN), `missing ${GOLDEN}; regenerate with UPDATE_GOLDEN=1`)
  const expected = JSON.parse(fs.readFileSync(GOLDEN, 'utf-8')) as Record<string, string>

  // Compared key by key rather than as one blob, so a single changed rule names
  // the field and value instead of dumping half a megabyte of JSON.
  const differences: string[] = []
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (expected[key] !== actual[key]) {
      differences.push(`${key}: was ${expected[key] ?? '<missing>'}, now ${actual[key] ?? '<missing>'}`)
    }
  }
  assert.deepEqual(differences, [], `settings behaviour changed in ${differences.length} case(s)`)
})
