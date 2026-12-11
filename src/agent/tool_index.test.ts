import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Agent } from './agent.js'

/**
 * The prose tool index has one job: say which tools exist and what each is for.
 *
 * It is not the tool documentation. The full schema travels in the same request
 * as the native `tools` parameter, so anything the index restates from
 * `parameters` is paid for twice on every call — and it used to: a per-tool
 * `args: name:type,...` line, 788 tokens on a coding turn.
 *
 * These tests pin the division rather than the exact text, because the wording
 * of a description is allowed to change and the duplication is not.
 */
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), '0kay-tool-index-'))
process.env.AGENT_DATA_DIR = dataDir
after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

function fresh(): any {
  return new Agent({} as any) as any
}

test('every visible tool is named in the index, with a reason to pick it', () => {
  const agent = fresh()
  const visible = agent.tools.listTools(agent.toolVisible('task-index'))
  assert.ok(visible.length > 0, 'the fixture must have tools to index')

  const index = agent.compactToolBlock(visible)
  for (const tool of visible) {
    assert.ok(index.includes(`- ${tool.name}: `), `${tool.name} is missing from the index`)
  }

  // A bare name list would be smaller and useless: the model has to be told what
  // the tool is for, or it picks by name alone.
  for (const tool of visible) {
    const line = index.split('\n').find((entry: string) => entry.startsWith(`- ${tool.name}: `))
    assert.ok(line.length > `- ${tool.name}: `.length + 10, `${tool.name} has no description in the index`)
  }
})

test('the index does not restate the parameters the schema already carries', () => {
  const agent = fresh()
  const index = agent.compactToolBlock(agent.tools.listTools(agent.toolVisible('task-index')))

  // The old second line, verbatim in shape: `args: path:string, limit?:integer`.
  assert.doesNotMatch(index, /(?:^|\n)\s+args:/)

  // And no parameter name rendered as `name:type`, which is what that line was.
  const visible = agent.tools.listTools(agent.toolVisible('task-index'))
  const names = new Set<string>()
  for (const tool of visible) {
    for (const name of Object.keys(tool.parameters?.properties || {})) names.add(name)
  }
  for (const name of names) {
    assert.doesNotMatch(index, new RegExp(`\\b${name}\\??:(?:string|number|integer|boolean|array|object|any)\\b`))
  }
})

test('the index costs less than the schemas it sits next to', () => {
  const agent = fresh()
  const visible = agent.tools.listTools(agent.toolVisible('task-index'))
  const index = agent.compactToolBlock(visible)
  const schemas = visible.reduce(
    (sum: number, tool: any) => sum + (tool.description || '').length + JSON.stringify(tool.parameters || {}).length,
    0,
  )
  // A ratio rather than a byte count: it stays true as tools are added, and it
  // fails if the parameter restatement comes back. Measured: 0.20 without the
  // `args:` lines, 0.33 with them — so 0.25 separates the two rather than
  // passing both, which is what a looser bound would have done.
  assert.ok(
    index.length < schemas * 0.25,
    `the index is ${index.length} chars against ${schemas} of schema, which is too close to a second copy`,
  )
})
