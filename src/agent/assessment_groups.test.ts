import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Agent } from './agent.js'

/**
 * Constructing an `Agent` starts its task recorder, which persists a ledger
 * under `AGENT_DATA_DIR`. Left at the default that is the repository's own data
 * directory, and `node --test` runs every file in its own process — two of them
 * renaming the same ledger file is a race that fails whichever loses, in
 * whichever file happens to be unlucky. Point it at a private temp dir instead.
 */
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), '0kay-assessment-'))
process.env.AGENT_DATA_DIR = dataDir
after(() => fs.rmSync(dataDir, { recursive: true, force: true }))

/**
 * The recon toolset is loaded per task, not always.
 *
 * Both halves of that are load-bearing. If it is always loaded, every request
 * carries ~2.8k tokens of schema for a graph the task will never touch. If it
 * is never pre-loaded, an assessment starts by asking for tools it could have
 * had — and the graph workflow, which is the point of the whole thing, starts a
 * turn late or not at all.
 *
 * These tests drive `toolVisible`, which is what actually decides whether the
 * model is told about a tool, rather than checking a set membership that could
 * be true while the filter ignores it.
 */

function fresh(): any {
  return new Agent({} as any) as any
}

test('an assessment prompt has the graph tools visible from turn one', () => {
  const agent = fresh()
  const taskId = 'task-assessment'
  const visible = agent.toolVisible(taskId)
  assert.equal(visible('graph_overview'), false, 'deferred by default')

  const loaded = agent.seedGroups(taskId, '对 example.com 做一次渗透测试，先收集子域')
  assert.deepEqual(loaded, ['assessment', 'reconOps', 'assessmentRuntime'])

  const after = agent.toolVisible(taskId)
  for (const tool of ['graph_overview', 'record_fact', 'add_intent', 'prove_goal']) {
    assert.equal(after(tool), true, `${tool} should be visible`)
  }
  // And the runtime half too — the ledger tools are used while the assessment
  // runs, not only when it starts.
  assert.equal(after('traffic_log'), true)
  assert.equal(after('assessment_report'), true)
  // The pentest tools are part of this, not of the always-loaded set: an
  // assessment must not have to discover its own entry point.
  assert.equal(after('pentest'), true)
  assert.equal(after('deep_scan'), true)
})

test('a coding prompt pays for none of it', () => {
  const agent = fresh()
  const taskId = 'task-coding'
  const loaded = agent.seedGroups(taskId, '把 src/utils.ts 里的 formatDate 改个名字，然后跑测试')
  assert.deepEqual(loaded, [])
  const visible = agent.toolVisible(taskId)
  assert.equal(visible('graph_overview'), false)
  assert.equal(visible('traffic_log'), false)
  assert.equal(visible('pentest'), false)
  assert.equal(visible('assessments'), false)
  // The core set is unaffected either way, and so is binary analysis.
  assert.equal(visible('read'), true)
  assert.equal(visible('bash'), true)
  assert.equal(visible('binary_analyze'), true)
})

test('seeding twice is harmless', () => {
  const agent = fresh()
  const taskId = 'task-twice'
  assert.deepEqual(agent.seedGroups(taskId, 'recon the target'), ['assessment', 'reconOps', 'assessmentRuntime'])
  assert.deepEqual(agent.seedGroups(taskId, 'recon the target'), ['assessment', 'reconOps', 'assessmentRuntime'])
  assert.equal(agent.toolVisible(taskId)('graph_overview'), true)
})

// Having the tools and being told how to use them are two different things, and
// the gap between them is where the graph stayed empty: a model with
// `record_fact` available will still report in chat if nothing tells it that
// chat is not where a fact goes. The block is injected from the same condition
// as the tools, so this test is the one that keeps them together.

test('the prompt teaches the graph workflow only when the tools are there', () => {
  const agent = fresh()
  agent.seedGroups('task-assessment', '对目标做渗透测试')
  const withGraph = agent.getSystemPrompt('', process.cwd(), '', false, 'task-assessment')
  assert.match(withGraph, /Assessment work \(the recon tools are loaded\)/)
  assert.match(withGraph, /record_fact/)
  assert.match(withGraph, /report_finding/)
  assert.match(withGraph, /set_constraints/)

  agent.seedGroups('task-coding', 'rename formatDate')
  const withoutGraph = agent.getSystemPrompt('', process.cwd(), '', false, 'task-coding')
  // Only the block is asserted absent. The tool *names* still appear, in the
  // one-line-per-group index that tells the model what exists without paying for
  // its schema — that line is how a task that turns out to need the graph can
  // load it, so its presence is correct rather than a leak.
  assert.doesNotMatch(withoutGraph, /Assessment work/)
  assert.match(withoutGraph, /- reconOps \(/)
})

test('a minimal prompt carries neither the tools nor the block', () => {
  const agent = fresh()
  agent.seedGroups('task-minimal', '对目标做渗透测试')
  const prompt = agent.getSystemPrompt('', process.cwd(), '', true, 'task-minimal')
  assert.doesNotMatch(prompt, /Assessment work/)
})
