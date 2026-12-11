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
//   - **The step budget, and the settlement that follows it.** A budget is a
//     limit the operator set, so running out of it is not a failure: the loop
//     spends one last round writing back what was found. The ceiling below is a
//     different number for a different reason.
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
import type { StopReason } from './terminal.js'
import { SETTLEMENT_DIRECTIVE } from './terminal.js'
import { loopBus } from './events.js'

/**
 * How many times the loop may run before it is declared stuck.
 *
 * Not the operator's budget — that is `max_iterations`, and running out of it
 * settles. This is the number that means the loop itself is broken, so reaching
 * it after a settlement still throws.
 */
export const MAX_LOOP_ITERATIONS = 500

/** How many folds an overflow may cost before the error is the truth. */
const OVERFLOW_FOLD_LIMIT = 2

/**
 * Steps the settlement round gets.
 *
 * Fixed rather than configurable, because it is not a preference: a settlement
 * that needs more than a few steps is not settling, it is continuing, and the
 * budget it was supposed to respect has already been exceeded. Enough for the
 * write-backs plus one sentence.
 */
const SETTLEMENT_STEPS = 4

export interface RunLoopDeps {
  taskId: string
  context: AgentContext
  /**
   * Steps this turn may take before it settles. 0 = no budget.
   *
   * Read once at the start: a budget that could change mid-turn would make the
   * step count mean two different things in one run.
   */
  budget: number
  /**
   * Composes one step's request. `usedTokens` is the caller's freshest count.
   * `extraDirective` is the settlement instruction, present only for the
   * settling round.
   */
  composeStep(step: number, usedTokens: number, extraDirective?: string): Promise<StepRequest>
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
  /** The task's answer, or empty when the turn never produced text. */
  result: string
  gateBlocks: number
  truncatedTurns: number
  humanTakeover: boolean
  /** How the turn ended, for the note that explains an empty answer. */
  stop: StopReason
  /** The budget that was hit, when `stop === 'budget'`. */
  budget?: number
}

/**
 * The last round of a budgeted turn.
 *
 * The point is not to keep working — it is to make what already happened
 * survive. The gate in `authorizeToolCall` refuses everything that can act on
 * the world while `options.settling` is set, so this round can record findings
 * and cannot start a new scan. That is the whole difference between a
 * settlement and one more step.
 *
 * Returns the text the round produced, which is empty when the model still had
 * nothing to say — in which case the caller reports an empty answer with a
 * reason rather than inventing a summary.
 */
async function runSettlement(
  deps: RunLoopDeps,
  startStep: number,
  state: { gateBlocks: number; truncatedTurns: number; humanTakeover: boolean },
): Promise<string> {
  const { context, taskId } = deps
  const sessionId = context.sessionId
  let text = ''

  // Set on the shared options object because that is what `executeToolCall`
  // hands to the policy chain. Cleared in `finally`: a flag that outlives its
  // round would silently disarm every later tool call in the task.
  context.options.settling = '1'
  try {
    for (let step = 0; step < SETTLEMENT_STEPS; step++) {
      context.signal.throwIfAborted()
      if (startStep + step >= MAX_LOOP_ITERATIONS) break
      const request = await deps.composeStep(startStep + step, deps.promptTokens() || deps.estimateTokens(context.history), SETTLEMENT_DIRECTIVE)
      deps.onModel(request.modelId)
      deps.onContext({
        used: request.call.usedTokens,
        window: request.call.window.tokens,
        tier: request.call.tier,
        source: request.call.window.source,
      })
      if (request.folded) deps.onFold()
      if (request.rejected) break

      const iteration = await deps.iterateStep(startStep + step + 1, state.gateBlocks, request)
      state.gateBlocks = iteration.gateBlocks
      if (iteration.truncated) state.truncatedTurns += 1
      if (iteration.humanTakeover) state.humanTakeover = true
      if (iteration.result) text = iteration.result
      loopBus.emit('step/end', {
        taskId, sessionId, turn: 1, step: startStep + step + 1,
        status: iteration.next === 'break' ? 'finished' : 'continue',
      })
      if (iteration.next === 'break') break
      if (iteration.next === 'retry') break
    }
  } finally {
    delete context.options.settling
  }
  return text
}

export async function runLoop(deps: RunLoopDeps): Promise<LoopOutcome> {
  const { context, taskId } = deps
  const sessionId = context.sessionId
  // Floored and clamped once: a fractional or negative budget would make the
  // comparison below mean something the operator never asked for.
  const budget = Math.max(0, Math.floor(Number(deps.budget) || 0))

  let result = ''
  let stop: StopReason = 'no_answer'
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

    // The operator's budget, which is not the ceiling above. Reaching it is an
    // expected end to a bounded turn, so it settles instead of throwing — and
    // the settlement itself is what makes the difference visible to the user.
    if (budget > 0 && i >= budget) {
      const state = { gateBlocks, truncatedTurns, humanTakeover }
      const settled = await runSettlement(deps, i, state)
      gateBlocks = state.gateBlocks
      truncatedTurns = state.truncatedTurns
      humanTakeover = state.humanTakeover
      if (settled) result = settled
      stop = 'budget'
      break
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
    if (iteration.next === 'break') {
      // The model ended the turn. Whether it said anything is a different fact
      // from the fact that it stopped, and the caller needs both.
      stop = iteration.result ? 'finished' : 'no_answer'
      break
    }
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
  return { result, gateBlocks, truncatedTurns, humanTakeover, stop, ...(stop === 'budget' ? { budget } : {}) }
}
