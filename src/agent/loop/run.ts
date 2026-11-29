// The loop itself: ask for a step, run it, decide whether to go round again.
//
// What is left in here is small on purpose. Every rule the loop used to hold
// inline now lives in the stage that owns it, and this file is the sequence:
//
//   turn/start -> [ step/start -> composeStep -> iterateStep -> step/end ]* -> turn/end
//
// The three things it does own are the ones that are about the *task* rather
// than about one step:
//
//   - **The iteration ceiling.** A loop that never finishes is a bug, and the
//     error has to name the ceiling rather than surface as a hung task.
//   - **The overflow budget.** Two folds is enough: the first folds, the second
//     folds what the first kept. A third means the fold is not the problem.
//   - **The counters** — prompt tokens, truncations, the rule-gate budget, the
//     human-takeover flag. They outlive a step, so they cannot live in one.
//
// `turn/start` and `turn/end` bracket the whole thing and are raised here
// rather than by a stage, because a stage runs *inside* the turn.
//
// The two stages are passed as closures bound to the task, not as bags of
// individual dependencies: each is called once per step with only what varies
// between steps, and everything else it needs is already in scope where the
// closure was written.

import type { AgentContext } from '../agent.js'
import type { StepRequest } from './step.js'
import type { IterateOutcome } from './iterate.js'
import type { Message } from '../../provider/mocr.js'
import { loopBus } from './events.js'

/** How many times the loop may run before it is declared stuck. */
export const MAX_LOOP_ITERATIONS = 500

/** How many folds an overflow may cost before the error is the truth. */
const OVERFLOW_FOLD_LIMIT = 2

export interface RunLoopDeps {
  taskId: string
  context: AgentContext
  /** Composes one step's request. `usedTokens` is the caller's freshest count. */
  composeStep(step: number, usedTokens: number): Promise<StepRequest>
  /** Runs one step. */
  iterateStep(step: number, gateBlocks: number, request: StepRequest): Promise<IterateOutcome>
  /** Folds the history. The retry path calls this without a policy. */
  compact(modelId: string): Promise<void>
  /** Prompt tokens the last turn reported, or 0 to fall back to an estimate. */
  promptTokens(): number
  estimateTokens(messages: Message[]): number
  /** Records which model is running, for the panels that read it. */
  onModel(modelId: string): void
  /** Records the window and tier, for the context meter. */
  onContext(fill: { used: number; window: number; tier: string; source: string }): void
  /** The step folded history, so the token count is stale. */
  onFold(): void
}

export interface LoopOutcome {
  /** The task's answer, or empty when the loop ran out of iterations. */
  result: string
  gateBlocks: number
  truncatedTurns: number
  humanTakeover: boolean
}

export async function runLoop(deps: RunLoopDeps): Promise<LoopOutcome> {
  const { context, taskId } = deps
  const sessionId = context.sessionId

  let result = ''
  let gateBlocks = 0
  let truncatedTurns = 0
  let humanTakeover = false
  let overflowFolds = 0

  // The loop raises a named event at every boundary it crosses. Nothing listens
  // yet beyond the trace: the point of registering them now is that the
  // sequence becomes an observable contract, so the inlined policies below can
  // be moved to listeners one at a time without any of them silently changing
  // order.
  loopBus.emit('turn/start', { taskId, sessionId, turn: 1 })

  for (let i = 0; ; i++) {
    context.signal.throwIfAborted()
    if (i >= MAX_LOOP_ITERATIONS) {
      throw new Error(`Agent loop exceeded ${MAX_LOOP_ITERATIONS} iterations without finishing`)
    }

    // Read fresh every step, never cached: the previous step's usage report is
    // the most accurate count there is, and the fold's trigger is exactly this
    // number. Caching it here would make every step decide against the count
    // from before the first tool result, and the tier would never fire.
    const step = await deps.composeStep(i, deps.promptTokens() || deps.estimateTokens(context.history))
    // The stage decides; the loop records. These fields are how the rest of the
    // process asks "what is running and how full is it", and they belong to the
    // task rather than to one step's request.
    deps.onModel(step.modelId)
    deps.onContext({
      used: step.call.usedTokens,
      window: step.call.window.tokens,
      tier: step.call.tier,
      source: step.call.window.source,
    })
    // The counters are the fold's own trigger, so resetting them belongs here
    // rather than inside the stage that decided the tier.
    if (step.folded) deps.onFold()
    // `agent/pre-step` is where a policy may rewrite the request or refuse the
    // step outright. A refusal fails the task: continuing would run a step the
    // policy just said no to.
    if (step.rejected) throw new Error(`Step refused: ${step.rejected}`)

    const iteration = await deps.iterateStep(i + 1, gateBlocks, step)

    gateBlocks = iteration.gateBlocks
    if (iteration.truncated) truncatedTurns += 1
    if (iteration.humanTakeover) humanTakeover = true
    if (iteration.result) result = iteration.result
    // Every step that opened a `step/start` closes exactly one `step/end`,
    // whatever it decided. The trace is the contract the extraction is checked
    // against, so the pairing has to hold on every path.
    loopBus.emit('step/end', {
      taskId, sessionId, turn: 1, step: i + 1,
      status: iteration.next === 'break' ? 'finished' : 'continue',
    })
    if (iteration.next === 'break') break
    if (iteration.next === 'retry') {
      // A fold that cannot bring the history under the limit would otherwise
      // retry on every pass until the ceiling, paying for a summarisation each
      // time and finally reporting "loop exceeded" instead of the real problem.
      overflowFolds += 1
      if (overflowFolds > OVERFLOW_FOLD_LIMIT) {
        throw new Error(`context still overflows after ${overflowFolds - 1} folds: ${iteration.overflow?.message || String(iteration.overflow)}`)
      }
      await deps.compact(step.modelId)
    }
  }

  loopBus.emit('turn/end', { taskId, sessionId, turn: 1, status: result ? 'finished' : 'failed' })
  return { result, gateBlocks, truncatedTurns, humanTakeover }
}
