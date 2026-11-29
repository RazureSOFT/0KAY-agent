import { startPlugin } from './plugin.js'
import { Agent } from './agent/agent.js'
import { buildProfile } from './config/sources.js'
import { dumpConfig, dumpJson } from './config/dump.js'
import { resolve } from './config/profile.js'

// `--dump-config` prints the resolved settings tree and exits.
//
// It runs before `startPlugin()` on purpose: the point is to answer "what will
// this process believe" without starting it, which is the only way the answer is
// useful when the process is failing to start.
//
// The tree is built from a real `Agent`, because the defaults are literals in
// its constructor and a copy of them here would be a second source of truth that
// drifts. The constructor does open an MCP manager and a tool registry; neither
// connects to anything until a task runs.
if (process.argv.includes('--dump-config')) {
  const agent = new Agent()
  const profile = buildProfile({ defaults: agent.getSettings() as Record<string, unknown> })
  const config = resolve(profile)
  process.stdout.write(`${process.argv.includes('--json') ? dumpJson(config) : dumpConfig(config)}\n`)
  process.exit(0)
}

console.log('Starting 0kay Agent...')

startPlugin().catch((err) => {
  console.error('Fatal error:', err)
  process.exit(1)
})
