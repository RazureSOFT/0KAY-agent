import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_LOOP_ITERATIONS, runLoop, type RunLoopDeps } from './run.js'
import { SETTLEMENT_DIRECTIVE } from './terminal.js'
import type { StepRequest } from './step.js'
import type { IterateOutcome } from './iterate.js'

/**
 * The loop body, tested where it decides.
 *
 * Two numbers bound this loop and they mean different things: `step_budget` is
 * the operator's allowance, and running out of it settles; `MAX_LOOP_ITERATIONS`
 * is the anti-hang ceiling, and reaching it throws because a loop that cannot
 * finish is broken rather than budgeted. Conflating them is the mistake these
 * tests exist to prevent.
 */

function step(over: Partial<StepRequest> = {}): StepRequest {
  return {
    call: { modelId: 'm', usedTokens: 10, window: { tokens: 1000, source: 'table' }, thresholds: {} as any, tier: 'normal', mustCompact: false },
    modelId: 'm',
    folded: false,
    rejected: '',
    request: { messages: [], systemPrompt: '', tools: [], temperature: 0, maxTokens: 100, thinking: false, difficultyHint: 0 },
    ...over,
  }
}

function outcome(over: Partial<IterateOutcome> = {}): IterateOutcome {
  return { next: 'continue', result: '', humanTakeover: false, gateBlocks: 0, truncated: false, ...over }
}

interface Harness {
  deps: RunLoopDeps
  /** Directives each composed step received, in order. */
  directives: Array<string | undefined>
  /** What `options.settling` was at the moment each step was composed. */
  settling: boolean[]
}

function harness(options: {
  budget: number
  /** Called per step; decides what that step does. */
  onStep?: (index: number) => IterateOutcome
}): Harness {
  const directives: Array<string | undefined> = []
  const settling: boolean[] = []
  const context = {
    taskId: 't1',
    sessionId: 's1',
    signal: new AbortController().signal,
    options: {} as Record<string, string>,
    history: [],
  } as any
  const deps: RunLoopDeps = {
    taskId: 't1',
    context,
    budget: options.budget,
    composeStep: async (_index, _tokens, extraDirective) => {
      directives.push(extraDirective)
      settling.push(context.options.settling === '1')
      return step()
    },
    iterateStep: async (stepNumber) => options.onStep ? options.onStep(stepNumber) : outcome(),
    compact: async () => {},
    promptTokens: () => 0,
    estimateTokens: () => 0,
    onModel: () => {},
    onContext: () => {},
    onFold: () => {},
  }
  return { deps, directives, settling }
}

test('with no budget the loop runs until the model ends it', async () => {
  const h = harness({ budget: 0, onStep: (n) => (n === 5 ? outcome({ next: 'break', result: 'done' }) : outcome()) })
  const result = await runLoop(h.deps)
  assert.equal(result.result, 'done')
  assert.equal(result.stop, 'finished')
  assert.equal(h.directives.length, 5, 'five steps, none of them a settlement')
  assert.ok(h.directives.every((d) => d === undefined))
})

test('a budget of zero is not a budget of nothing', async () => {
  // The failure this guards is a `|| default` somewhere turning 0 into a limit,
  // which is the value a user reaches for when they mean "no limit".
  const h = harness({ budget: 0, onStep: (n) => (n === 20 ? outcome({ next: 'break', result: 'ok' }) : outcome()) })
  const result = await runLoop(h.deps)
  assert.equal(result.result, 'ok')
  assert.equal(result.stop, 'finished')
})

test('running out of budget settles instead of throwing', async () => {
  const h = harness({
    budget: 2,
    onStep: (n) => (n === 3 ? outcome({ next: 'break', result: 'what I found' }) : outcome()),
  })
  const result = await runLoop(h.deps)
  assert.equal(result.stop, 'budget')
  assert.equal(result.budget, 2)
  assert.equal(result.result, 'what I found', 'the settlement round produced the answer')
  // Two ordinary steps, then the settlement: the directive appears only on the
  // third, and only there is the mode flag set.
  assert.deepEqual(h.directives.slice(0, 2), [undefined, undefined])
  assert.equal(h.directives[2], SETTLEMENT_DIRECTIVE)
  assert.deepEqual(h.settling, [false, false, true])
})

test('the settling flag is cleared even when the settlement throws', async () => {
  // A flag left on the shared options would disarm every later tool call in the
  // task, and the symptom would appear somewhere else entirely.
  const h = harness({
    budget: 1,
    onStep: (n) => {
      if (n === 2) throw new Error('provider exploded')
      return outcome()
    },
  })
  await assert.rejects(() => runLoop(h.deps), /provider exploded/)
  assert.equal(h.deps.context.options.settling, undefined)
})

test('a budget spent with nothing to say still reports budget, not failure', async () => {
  // The caller turns this into an explanation. Returning a bare empty string
  // would read as "the agent did nothing".
  const h = harness({ budget: 1, onStep: () => outcome() })
  const result = await runLoop(h.deps)
  assert.equal(result.result, '')
  assert.equal(result.stop, 'budget')
})

test('the settlement round is bounded, so it cannot become a second turn', async () => {
  const h = harness({ budget: 1, onStep: () => outcome() })
  await runLoop(h.deps)
  // One ordinary step plus the settlement's own handful, not an open-ended run.
  assert.ok(h.directives.length > 1 && h.directives.length <= 6, `took ${h.directives.length} steps`)
})

test('the model ending a turn without text is no_answer, not finished', async () => {
  const h = harness({ budget: 0, onStep: () => outcome({ next: 'break', result: '' }) })
  const result = await runLoop(h.deps)
  assert.equal(result.stop, 'no_answer')
})

test('the ceiling still throws, because reaching it is a bug rather than a budget', async () => {
  const h = harness({ budget: 0, onStep: () => outcome() })
  await assert.rejects(() => runLoop(h.deps), new RegExp(`exceeded ${MAX_LOOP_ITERATIONS} iterations`))
})

test('a fold that cannot fix the overflow is reported as the overflow', async () => {
  // Otherwise the loop retries until the ceiling and reports "exceeded
  // iterations" instead of the real problem.
  const h = harness({ budget: 0, onStep: () => outcome({ next: 'retry', overflow: new Error('too big') }) })
  await assert.rejects(() => runLoop(h.deps), /context still overflows after 2 folds/)
})
