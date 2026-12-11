/**
 * The trace a worker returns, taken from the run rather than from its own account.
 *
 * `makeWorker` used to depend entirely on the model ending with a JSON list of
 * the tools it called. That list is a request, not a record: it is missing
 * exactly when the run was long, truncated or cancelled — the run a planner most
 * needs to read before deciding whether to re-dispatch the direction. These
 * tests pin the precedence and, more importantly, the merge: what the tap saw is
 * the record, what the model narrated without calling a tool is kept, and the
 * same probe is not counted twice.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ReconGraph } from './graph.js'
import { makeWorker } from './loop.js'

function context() {
  return {
    objective: 'find one hole',
    scopeLine: 'Scope (never leave it): example.com',
    constraints: [] as string[],
    fallbackAssets: ['example.com'],
    graph: new ReconGraph(),
  }
}

test('the observed steps are the trace when the run produced any', async () => {
  const worker = makeWorker({
    llm: async () => null,
    subagent: async () => 'should not be called',
    subagentTraced: async () => ({
      // The model's own list is deliberately absent: this is the case the tap
      // exists for — a run that did the work and did not write it down.
      text: '{"note":"probed the form"}',
      steps: [
        { tool: 'bash', action: 'curl -X POST /auth', detail: '200 with a session cookie', ok: true },
        { tool: 'httpx', action: 'GET /admin', detail: '403', ok: false },
      ],
    }),
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.deepEqual(result.steps, [
    { tool: 'bash', action: 'curl -X POST /auth', detail: '200 with a session cookie', ok: true },
    { tool: 'httpx', action: 'GET /admin', detail: '403', ok: false },
  ])
  assert.equal(result.note, 'probed the form')
})

test('a tool call the model also described is not counted twice', async () => {
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async () => ({
      // The echo repeats the bash call. Two entries for one probe would read as
      // twice the work, and the planner sizes a re-dispatch by what was tried.
      text: '{"steps":[{"tool":"bash","action":"curl -X POST /auth","detail":"200","ok":true}],"note":"done"}',
      steps: [{ tool: 'bash', action: 'curl -X POST /auth', detail: '200 with a session cookie', ok: true }],
    }),
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.equal(result.steps?.length, 1)
  assert.equal(result.steps?.[0].detail, '200 with a session cookie', 'the observed detail wins')
})

test('a narrated step survives, because no tool ran to record it', async () => {
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async () => ({
      text: '{"steps":[{"tool":"step","action":"compared the two responses","detail":"the length differs by one byte","ok":true}],"note":"done"}',
      steps: [{ tool: 'bash', action: 'curl /a /b', detail: 'two bodies', ok: true }],
    }),
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.deepEqual(result.steps?.map((step) => step.tool), ['bash', 'step'])
})

test('a run the tap saw nothing in falls back to the model list', async () => {
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async () => ({
      text: '{"steps":[{"tool":"bash","action":"ls","detail":"one file","ok":true}],"note":"done"}',
      // Empty is not "the run did nothing" — it is "no tap events arrived",
      // which must not erase the only trace that exists.
      steps: [],
    }),
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.equal(result.steps?.length, 1)
  assert.equal(result.steps?.[0].tool, 'bash')
})

test('a failing traced runner is a blocked intent, not a thrown run', async () => {
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async () => { throw new Error('provider refused') },
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.match(String(result.note), /provider refused/)
  assert.equal(result.steps, undefined)
})

test('the plain runner is still used when no tap is available', async () => {
  let used = 0
  const worker = makeWorker({
    llm: async () => null,
    subagent: async () => { used += 1; return '{"steps":[{"tool":"bash","action":"ls","detail":"ok","ok":true}]}' },
  }, context())
  const result = await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.equal(used, 1)
  assert.equal(result.steps?.length, 1)
})

test('a traced run still carries the task\'s permission mode', async () => {
  // The permission mode is the task's own decision and outlives the
  // conversation. A traced run that quietly dropped it would ask for approval
  // the task had already settled — a worse outcome than having no trace.
  let seen: Record<string, string> | undefined
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async (_prompt, _agentType, overrides) => {
      seen = overrides
      return { text: '{}', steps: [] }
    },
  }, { ...context(), permissionMode: 'full_access' })
  await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.deepEqual(seen, { permission_mode: 'full_access' })
})

test('a task with no permission mode passes no overlay', async () => {
  let seen: Record<string, string> | undefined = { untouched: 'yes' }
  const worker = makeWorker({
    llm: async () => null,
    subagentTraced: async (_prompt, _agentType, overrides) => {
      seen = overrides
      return { text: '{}', steps: [] }
    },
  }, context())
  await worker({ text: 'probe the login form', assets: ['example.com'] }, {} as any)
  assert.equal(seen, undefined, 'the caller\'s setting applies, as it did before')
})
