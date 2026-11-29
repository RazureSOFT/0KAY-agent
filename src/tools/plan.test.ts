import test from 'node:test'
import assert from 'node:assert/strict'
import { PlanTool, planFor, clearPlan, diagramFor, planProjectName, planTimestampForTest } from './plan.js'
import type { ToolContext } from './types.js'

// The plan tool is the handoff between "we agreed on a plan" and "now execute
// it". It has to refuse something that cannot be executed, and it must not
// pretend a plan is complete when the sections are missing.

const tool = new PlanTool()

function context(taskId: string): ToolContext {
  return { cwd: process.cwd(), taskId, sessionId: `s-${taskId}`, agentType: 'general' } as ToolContext
}

const FULL_PLAN = `# Add provider kinds

## Problem
core/internal/providers/store.go has no notion of what a provider serves.

## Approach
Add a kind field and reconcile entries on every write.

## Steps
1. Add Kind to ProviderConfig in core/internal/providers/store.go
2. Migrate on load and persist once
3. Filter /api/providers by kind

## Verification
Run go test ./internal/providers/ and confirm the migration test passes.

## Risks
Old providers.json files could lose model metadata; mitigated by merging entries.
`

test('a short plan is rejected', async () => {
  clearPlan('p1')
  const result = await tool.execute({ markdown: '# too short' }, context('p1'))
  assert.equal(result.success, false)
  assert.match(result.error || '', /too short/)
  assert.equal(planFor('p1'), undefined)
})

test('a complete plan is accepted with its step count', async () => {
  clearPlan('p2')
  const result = await tool.execute({ markdown: FULL_PLAN }, context('p2'))
  assert.equal(result.success, true)
  assert.equal(result.data.accepted, true)
  assert.equal(result.data.steps, 3)
  assert.equal(result.data.missing_sections, undefined)
  const stored = planFor('p2')
  assert.equal(stored?.title, 'Add provider kinds')
  assert.equal(stored?.markdown, FULL_PLAN.trim())
})

test('missing sections are reported but do not block', async () => {
  clearPlan('p3')
  const thin = '# Quick change\n\n## Steps\n1. edit the file and hope\n\nThis paragraph is long enough to pass the length check on its own, honestly.'
  const result = await tool.execute({ markdown: thin }, context('p3'))
  assert.equal(result.success, true)
  assert.ok(result.data.missing_sections.includes('problem'))
  assert.ok(result.data.missing_sections.includes('verification'))
})

test('an explicit title wins over the heading', async () => {
  clearPlan('p4')
  const result = await tool.execute({ markdown: FULL_PLAN, title: 'Provider kinds v2' }, context('p4'))
  assert.equal(result.data.title, 'Provider kinds v2')
})

test('a demo document is kept alongside the plan', async () => {
  clearPlan('p5')
  await tool.execute({ markdown: FULL_PLAN, demo_html: '<!doctype html><p>demo</p>' }, context('p5'))
  assert.equal(planFor('p5')?.demoHtml, '<!doctype html><p>demo</p>')
})

// --- plan review ------------------------------------------------------------

const reviewReply = (over: Record<string, unknown> = {}) => JSON.stringify({
  feasibility: 90, confidence: 85, completeness: 80,
  strengths: [], objections: [], revise: '', ...over,
})

function reviewingContext(taskId: string, llm: any, threshold = 70, intent = 'add a provider kind field'): ToolContext {
  return {
    cwd: process.cwd(), taskId, sessionId: `s-${taskId}`, agentType: 'general',
    llm,
    options: { plan_threshold: String(threshold), user_intent: intent },
  } as ToolContext
}

test('with no threshold configured the plan is not reviewed and not blocked', async () => {
  clearPlan('r1')
  let called = false
  const result = await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r1', async () => { called = true; return reviewReply() }, 0))
  assert.equal(called, false)
  assert.equal(result.success, true)
})

test('a plan above the threshold is accepted', async () => {
  clearPlan('r2')
  const result = await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r2', async () => reviewReply()))
  assert.equal(result.success, true)
})

test('a plan below the threshold goes back with the reviewer objection', async () => {
  clearPlan('r3')
  const llm = async () => reviewReply({
    completeness: 40,
    objections: [{ where: 'Steps', problem: 'no step migrates the existing file', suggestion: 'add a migration step', severity: 'blocker' }],
    revise: 'Add a migration step before the filter is added.',
  })
  const result = await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r3', llm))
  assert.equal(result.success, false)
  assert.match(result.error || '', /quality threshold/)
  assert.match(result.error || '', /no step migrates the existing file/)
  assert.match(result.error || '', /Add a migration step/)
  // The rejected plan must not be published for a Build the user would regret.
  assert.equal(planFor('r3'), undefined)
})

test('a blocker alone sends the plan back even when it scored well', async () => {
  clearPlan('r4')
  const llm = async () => reviewReply({
    objections: [{ where: 'Step 2', problem: 'deletes the table before reading it', severity: 'blocker' }],
  })
  const result = await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r4', llm))
  assert.equal(result.success, false)
  assert.match(result.error || '', /deletes the table/)
})

test('a reviewer that cannot be reached does not block the build', async () => {
  clearPlan('r5')
  const llm = async () => { throw new Error('reviewer offline') }
  const result = await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r5', llm))
  assert.equal(result.success, true, result.error)
  assert.ok(planFor('r5'))
})

test('the user intent is what the plan is judged against', async () => {
  clearPlan('r6')
  let seen = ''
  const llm = async (request: any) => { seen = String(request.messages[0].content); return reviewReply() }
  await tool.execute({ markdown: FULL_PLAN }, reviewingContext('r6', llm, 70, 'turn the modal into a page'))
  assert.match(seen, /turn the modal into a page/)
  assert.match(seen, /Add provider kinds/)
})

test('a structured plan is validated, rendered and gets a diagram', async () => {
  const ctx = context('structured')
  clearPlan('structured')
  const result = await tool.execute({
    plan: {
      goal: 'Add provider kinds',
      assumptions: ['the store is the only writer'],
      non_goals: ['changing the wire format'],
      steps: [
        { title: 'add Kind', files: ['core/internal/providers/store.go'], verify: 'go test ./internal/providers/', risk: 'low' },
        { title: 'filter by kind', files: ['core/internal/gateway/providers.go'], verify: 'curl /api/providers?kind=tts', risk: 'med' },
      ],
      data_model: 'ProviderConfig gains kind',
      api_changes: ['GET /api/providers?kind='],
      migration: 'fill kind=llm on load',
      rollback: 'revert the commit',
      tests: ['go test ./internal/providers/'],
      open_questions: ['should embeddings be its own kind?'],
    },
  }, ctx)
  assert.equal(result.success, true, result.error)
  const record = planFor('structured')
  assert.ok(record)
  assert.equal(record.steps, 2)
  assert.match(record.markdown, /## Steps/)
  assert.match(record.markdown, /## Open questions/)
  assert.match(record.diagram || '', /^flowchart TD/)
  assert.deepEqual(record.openQuestions, ['should embeddings be its own kind?'])
  assert.deepEqual(record.missing, [], 'every block is present')
  clearPlan('structured')
})

test('an incomplete structured plan lists every problem at once', async () => {
  const result = await tool.execute({ plan: { goal: '', steps: [{ title: '' }] } }, context('incomplete'))
  assert.equal(result.success, false)
  assert.match(result.error || '', /goal is required/)
  assert.match(result.error || '', /step 1 needs a title/)
  assert.match(result.error || '', /step 1 needs a verify command/)
})

test('the diagram chains the steps in order', () => {
  const doc = {
    goal: 'g', assumptions: [], non_goals: [],
    steps: [
      { id: 's1', title: 'first', files: [], verify: 'v', risk: 'low' as const },
      { id: 's2', title: 'second', files: [], verify: 'v', risk: 'high' as const },
    ],
    tests: [], open_questions: [],
  }
  const diagram = diagramFor(doc)
  assert.match(diagram, /s1 --> s2/)
  assert.match(diagram, /s2\["2\. second"\]/)
})

// --- the file the Build button lives on -------------------------------------

test('the tool is write_plan, because the plan is a file', () => {
  assert.equal(tool.name, 'write_plan')
})

test('the plan lands at the workspace root as <project>_<timestamp>.plan.md', async () => {
  const fs = await import('fs/promises')
  const os = await import('os')
  const path = await import('path')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-name-'))
  const project = path.basename(dir)
  try {
    clearPlan('file1')
    const result = await tool.execute({ markdown: FULL_PLAN }, { cwd: dir, taskId: 'file1', sessionId: 's', agentType: 'general' } as ToolContext)
    assert.equal(result.success, true, result.error)
    const file = String(result.data.file || '')
    assert.ok(file, 'the plan must be written so the file manager can offer Build on it')
    const base = path.basename(file)
    // The project half is escaped because a temp folder name can carry regex
    // metacharacters; an unescaped one would make this assertion match nothing.
    const escaped = project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.match(base, new RegExp(`^${escaped}_\\d{8}-\\d{4}\\.plan\\.md$`), base)
    // At the root, not hidden in a dot-directory: a plan nobody can see in the
    // tree is a plan nobody can build from.
    assert.equal(path.dirname(file), dir)
    assert.equal(planFor('file1')?.file, file)
    assert.equal(planFor('file1')?.project, project)
    const written = await fs.readFile(file, 'utf8')
    assert.match(written, /Add provider kinds/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('the timestamp is minute-resolution local time, not a slug of the title', () => {
  // The old scheme named the file after the title, so two plans with the same
  // title overwrote each other. This pins the shape the Build button matches on.
  assert.match(planTimestampForTest(0), /^\d{8}-\d{4}$/)
})

test('a project name is taken from the folder, not from the plan title', () => {
  assert.equal(planProjectName('/home/me/0kay-agent/billing'), 'billing')
  assert.equal(planProjectName('D:\\work\\My Proj'), 'My-Proj')
  assert.equal(planProjectName(''), 'project')
})
