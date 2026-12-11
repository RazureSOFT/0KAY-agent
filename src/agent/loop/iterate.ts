// One iteration of the loop: stream the turn, fold its tool results, decide.
//
// The loop body was 508 lines and every one of them was a *rule about what
// happens next*. Four of those rules are invisible while they are written
// inline:
//
//   1. **An answer from a native tool batch ends the loop, and a batch without
//      one continues it** — but the two are told apart by `result` being
//      non-empty, not by which tools ran. A batch of failed tools is
//      information for the next turn, so it loops.
//   2. **An overflow is retried, not failed** — and the retry budget is the only
//      thing that ever turns it into an error. A fold that cannot bring the
//      history under the limit would otherwise retry on every pass until
//      `MAX_LOOP_ITERATIONS`, paying for a summarisation each time and finally
//      reporting "loop exceeded" instead of the real problem.
//   3. **The fallback path is not the native path.** A model that emitted a tool
//      call as prose gets the same tool run and the same transcript messages,
//      but its rule-gate refusals are counted against the same three-attempt
//      budget and its answer is taken immediately — there is no native batch to
//      wait for.
//   4. **Only a turn with no tool call at all is an answer.** Everything else
//      loops, including a turn whose tool calls all failed: a failed tool is
//      information for the next turn, not a reason to stop.
//
// The stage returns what to do rather than doing it, so the counters it touches
// stay owned by the loop.

import type { Message, MessagePart, ToolCall } from '../../provider/mocr.js'
import type { ToolResult } from '../../tools/types.js'
import { streamAssistant, type StreamedTurn, type StreamUsage } from './stream.js'
import { executeTools, nudgeIfStuck, outcomeText } from './tools.js'
import type { LoopBus } from './events.js'

/** What the loop should do after one iteration. */
export type StepNext = 'continue' | 'break' | 'retry'

export interface IterateOutcome {
  next: StepNext
  /** Set when `next === 'break'`. */
  result: string
  /** The review ran out of rejects and a human has to decide. */
  humanTakeover: boolean
  /** The rule gate's three-attempt budget, carried forward. */
  gateBlocks: number
  /** This turn was cut short by the token ceiling. */
  truncated: boolean
  /** Set only when `next === 'retry'`: the overflow the fold is meant to fix. */
  overflow?: any
}

/** Everything one iteration touches, passed explicitly so it can be tested alone. */
export interface IterateDeps {
  taskId: string
  sessionId: string
  signal: AbortSignal
  history: Message[]
  /** The step number, 1-based, as the event payloads spell it. */
  step: number
  /** Assembled request, from `composeStep`. */
  request: {
    modelId: string
    messages: Message[]
    systemPrompt: string
    tools: Array<{ name: string; description: string; parameters: Record<string, any> }>
    temperature: number
    maxTokens: number
    thinking: boolean
    difficultyHint: number
  }
  requireThinking: boolean
  gateBlocks: number
  /** Runs one tool call. Injected so the stage does not know about the registry. */
  runTool(call: ToolCall): Promise<ToolResult>
  /** Appends one message to the transcript and the session log. */
  record(message: Message): void
  supervisor: {
    recordToolCall(name: string, args: string, ok: boolean, rewrite?: { rawOutput: string; by: string }, output?: string): void
    checkpoint?(): { tool: string; count: number; level: 1 | 2; directive: string } | null
  }
  desktopResult(tool: string, result: ToolResult, images: MessagePart[]): ToolResult
  emitToolEvent(name: string, rawArgs: string, result: ToolResult, at: number, callId?: string): void
  gateFinish(output: string, supervisor: any): { blocked: boolean; message: string }
  runGate(output: string, toolCallId: string): Promise<{ pass: boolean; exhausted: boolean; payload: Record<string, any> }>
  takeoverMessage(payload: Record<string, any>, output: string): string
  reviewedResult(output: string, payload: Record<string, any>): string
  completeProgress(): Promise<void>
  addPolicyIntents?: (current: any) => Promise<{ added: number; rows: Array<{ description: string }> }>
  /** One model turn. Injected so the stage is testable without a provider. */
  stream: typeof streamAssistant
  generate: (request: any) => AsyncIterable<any>
  reportUsage(usage: StreamUsage & { model: string; taskId: string; sessionId: string; requestId: string }): void
  requestId(): string
  onUsage(usage: StreamUsage): void
  /** A tool call written as prose, for models that do not use the native channel. */
  parseToolCall(text: string): { name: string; args: Record<string, any> } | null
  /** True when an error is the provider saying the context did not fit. */
  looksContextOverflow(error: any): boolean
  bus: LoopBus
}

/** The rule gate's per-task budget. Three refusals, then the reviewer decides. */
const RULE_GATE_LIMIT = 3

export async function iterateStep(deps: IterateDeps): Promise<IterateOutcome> {
  const { taskId, sessionId, step, request } = deps
  const stepId = { taskId, sessionId, turn: 1, step }

  deps.bus.emit('llm/stream', { taskId, sessionId, step, model: request.modelId })

  let turn: StreamedTurn
  try {
    turn = await deps.stream({
      request: {
        modelId: request.modelId,
        messages: request.messages,
        systemPrompt: request.systemPrompt,
        temperature: request.temperature,
        thinking: request.thinking,
        difficultyHint: request.difficultyHint,
        requireThinking: deps.requireThinking,
        maxTokens: request.maxTokens,
        tools: request.tools,
        toolChoice: 'auto',
        signal: deps.signal,
        taskId,
        sessionId,
      },
      // The wrapper stays outside rather than inside the stage: swapping to the
      // vision model is a decision about *which model*, and the stage only
      // consumes whatever it is handed.
      generate: deps.generate,
      reportUsage: deps.reportUsage,
      model: request.modelId,
      taskId,
      sessionId,
      requestId: deps.requestId,
      onUsage: deps.onUsage,
    })
  } catch (error: any) {
    // Rule 2: an overflow is retried. The stage does not own the retry budget,
    // so it reports the retry and the loop decides whether there is any left.
    if (!deps.looksContextOverflow(error) || deps.history.length <= 2) throw error
    return { next: 'retry', result: '', humanTakeover: false, gateBlocks: deps.gateBlocks, truncated: false, overflow: error }
  }

  const truncated = turn.finishReason === 'FINISH_REASON_LENGTH'

  if (turn.toolCalls.length) {
    // `executeTools` returns the task's answer when the batch contained a
    // `finish` the gate accepted. That answer is taken here; a batch without one
    // continues the loop, including a batch whose tools all failed.
    deps.record({
      role: 'assistant',
      content: turn.text,
      toolCalls: turn.toolCalls,
      reasoningContent: turn.reasoning || undefined,
    })
    const settled = await Promise.allSettled(turn.toolCalls.map((call) => deps.runTool(call)))
    const outcome = await executeTools(turn.toolCalls, settled, {
      history: deps.history,
      record: deps.record,
      taskId,
      sessionId,
      supervisor: deps.supervisor,
      desktopResult: deps.desktopResult,
      emitToolEvent: deps.emitToolEvent,
      gateFinish: deps.gateFinish,
      runGate: deps.runGate,
      takeoverMessage: deps.takeoverMessage,
      reviewedResult: deps.reviewedResult,
      completeProgress: deps.completeProgress,
      addPolicyIntents: deps.addPolicyIntents,
    }, deps.gateBlocks)

    return {
      // The answer, if there is one, is taken now: a native batch has already
      // put its exchange in the transcript, so there is nothing left to wait
      // for. An empty result is the loop's signal to take another pass.
      next: outcome.result ? 'break' : 'continue',
      result: outcome.result,
      humanTakeover: outcome.humanTakeover,
      gateBlocks: outcome.gateBlocksSpent,
      truncated,
    }
  }

  const text = turn.text
  const toolCall = deps.parseToolCall(text)
  if (!toolCall) {
    // Rule 4: no tool call at all is the only thing that is an answer.
    return { next: 'break', result: text, humanTakeover: false, gateBlocks: deps.gateBlocks, truncated }
  }

  // Rule 3: the prose path. Same tool, same transcript shape, same budget — but
  // the answer is taken here, because there is no native batch to wait for.
  const callId = `fallback_${step - 1}`
  const args = JSON.stringify(toolCall.args)
  const toolResult = await deps.runTool({ id: callId, name: toolCall.name, arguments: args })
  deps.supervisor.recordToolCall(
    toolCall.name,
    args,
    toolResult.success,
    toolResult.rewritten ? { rawOutput: toolResult.rewritten.raw, by: toolResult.rewritten.by } : undefined,
    outcomeText(toolResult),
  )
  deps.emitToolEvent(toolCall.name, args, toolResult, Date.now(), callId)
  deps.record({
    role: 'assistant',
    content: text,
    toolCalls: [{ id: callId, name: toolCall.name, arguments: args }],
    reasoningContent: turn.reasoning || undefined,
  })
  const desktopImages: MessagePart[] = []
  deps.record({ role: 'tool', toolCallId: callId, content: JSON.stringify(deps.desktopResult(toolCall.name, toolResult, desktopImages)) })
  if (desktopImages.length) deps.record({ role: 'user', content: '', parts: desktopImages })
  // The prose path bypasses `executeTools`, so it asks the same question here
  // rather than losing the warning on models that do not use the native channel.
  nudgeIfStuck(deps)

  if (!(toolResult.success && toolCall.name === 'finish')) {
    // A prose tool call that is not a finish has not answered anything yet.
    return { next: 'continue', result: '', humanTakeover: false, gateBlocks: deps.gateBlocks, truncated }
  }

  const output = toolResult.data?.output || 'Task completed'
  const ruleGate = deps.gateFinish(output, deps.supervisor)
  if (ruleGate.blocked && deps.gateBlocks < RULE_GATE_LIMIT) {
    deps.record({ role: 'user', content: ruleGate.message })
    return { next: 'continue', result: '', humanTakeover: false, gateBlocks: deps.gateBlocks + 1, truncated }
  }
  const gateOutcome = await deps.runGate(output, callId)
  if (!gateOutcome.pass) {
    deps.record({ role: 'user', content: `Review verdict on your finish: ${JSON.stringify(gateOutcome.payload)}` })
    // Exhausted: the reviewer is out of rejects and a human decides. Otherwise
    // the refusal is a correction and the loop takes another pass.
    return {
      next: gateOutcome.exhausted ? 'break' : 'continue',
      result: gateOutcome.exhausted ? deps.takeoverMessage(gateOutcome.payload, output) : '',
      humanTakeover: gateOutcome.exhausted,
      gateBlocks: deps.gateBlocks,
      truncated,
    }
  }
  return {
    next: 'break',
    result: deps.reviewedResult(output, gateOutcome.payload),
    humanTakeover: false,
    gateBlocks: deps.gateBlocks,
    truncated,
  }
}
