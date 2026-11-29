// One step's request: the model, the fold, the blocks, and the assembled bytes.
//
// This is the part of the loop with the most rules per line, and they are all
// rules about *ordering* — which is exactly what a reader cannot verify by
// skimming a loop body:
//
//   1. **The fold happens before the blocks are built**, because a block built
//      from history that is about to be folded describes turns the model will
//      never see.
//   2. **The cacheable head is the system prompt and the tool schemas only.**
//      The iteration counter, the todo list, the intent ledger, the fact block
//      and plugin text all change without the prompt changing, so they go at the
//      *end* of the message list. This used to be inverted, and the provider's
//      cache then covered the first few hundred tokens of a 36k prompt.
//   3. **The prefix hash is over the bytes that are sent**, not over the base
//      system prompt. The old call measured a string the request did not
//      contain, so it reported "stable" every turn while the cache broke.
//   4. **Steering lands here**, at the quiet moment when the previous tool
//      results are in and the next turn is not yet chosen — not before the loop,
//      where it would be one turn stale.
//
// `agent/pre-step` runs after assembly so a policy can rewrite or refuse the
// exact request that would have been sent.

import type { AgentContext } from '../agent.js'
import type { Message } from '../../provider/mocr.js'
import type { QualityGate } from '../gate.js'
import { prepareCall, type PreparedCall } from './call.js'
import { assembleRequest } from './request.js'
import { requestPrefix, trackSessionPrefix } from '../../context/prefix.js'
import type { LoopBus } from './events.js'

export interface StepDeps {
  context: AgentContext
  gate: QualityGate
  taskId: string
  step: number
  /** Previous step's prompt tokens; 0 forces a re-estimate. */
  usedTokens: number
  options: Record<string, string>
  settings: { model_id: string; context_window: number; temperature: number }
  minimal: boolean
  requireThinking: boolean
  difficultyHint: number
  maxTokens: number
  intensity: string
  libraryBlock: string
  runtimeDirectives: string
  gateDirective: string
  duetModel?: string
  /** Tools visible to this task, already filtered by group disclosure. */
  tools: Array<{ name: string; description: string; parameters: Record<string, any> }>
  baseSystem: string
  languageDirective: string
  minimalDirective: string
  thinkingDirective: string
  extensions?: {
    promptBlock(): string
    beforeModelCall(input: { iteration: number; model: string }): Promise<string>
  }
  /** Renders the todo block. Injected so this file does not duplicate its format. */
  formatTodo(todo: AgentContext['todo']): string
  /** Drops already-delivered steering into the history. Called once per step. */
  applySteering(context: AgentContext): void
  /** Folds history to fit. Called when the call preparation says it must. */
  compact(modelId: string, thresholds: unknown): Promise<void>
  /** Model selection. Injected so the ordering rules are testable without one. */
  prepareCall: typeof prepareCall
  chooseModel(prompt: string, thinking: boolean, difficulty: number, signal: AbortSignal): Promise<string>
  modelContextLength?: (id: string, signal: AbortSignal) => Promise<number>
  bus: LoopBus
}

export interface StepRequest {
  call: PreparedCall
  modelId: string
  /** True when this step folded history, so the caller resets its token counter. */
  folded: boolean
  /** True when a `agent/pre-step` handler refused the whole step. */
  rejected: string
  request: {
    messages: Message[]
    systemPrompt: string
    tools: Array<{ name: string; description: string; parameters: Record<string, any> }>
    temperature: number
    maxTokens: number
    thinking: boolean
    difficultyHint: number
  }
}

/** The `question` tool, spliced in per step. */
const QUESTION_TOOL = {
  name: 'question',
  description: 'Ask the user a question with suggested options and a free-text answer.',
  parameters: {
    type: 'object',
    required: ['question'],
    properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } },
  },
}

export async function composeStep(deps: StepDeps): Promise<StepRequest> {
  const { context, taskId, step, options, settings } = deps
  const iteration = step + 1

  // Rule 1: the fold first, so the blocks describe the history that survives.
  const call = await deps.prepareCall({
    pinnedModel: options.model_id,
    duetModel: deps.duetModel,
    settings: { model_id: settings.model_id, context_window: settings.context_window },
    chooseModel: (prompt, thinking, difficulty, signal) => deps.chooseModel(prompt, thinking, difficulty, signal),
    modelContextLength: deps.modelContextLength,
    prompt: context.prompt,
    requireThinking: deps.requireThinking,
    difficultyHint: deps.difficultyHint,
    signal: context.signal,
    usedTokens: deps.usedTokens,
  })
  const modelId = call.modelId
  const stepId = { taskId: context.taskId, sessionId: context.sessionId, turn: 1, step: iteration }
  deps.bus.emit('step/start', { ...stepId, model: modelId })

  let folded = false
  if (call.mustCompact) {
    // The token counters are the fold's own trigger, so resetting them is the
    // caller's job — this stage only reports that it happened.
    await deps.compact(modelId, call.thresholds)
    folded = true
  }

  const todoBlock = deps.formatTodo(context.todo)
  const intentBlock = deps.gate.ledger.promptBlock()
  // Fixed for the task, but kept beside the ledger because that is where a
  // reader looks for "what is already settled".
  const simuBlock = context.options.simuloop_block || ''
  const factBlock = context.facts?.promptBlock() || ''
  const extensionBlock = deps.extensions?.promptBlock() || ''
  const turnExtension = deps.extensions
    ? await deps.extensions.beforeModelCall({ iteration, model: modelId })
    : ''

  // Rule 4: the quiet moment.
  deps.applySteering(context)

  const requestTools = [...deps.tools, QUESTION_TOOL]
  // Rule 2 and 3 live in `assembleRequest` and `requestPrefix`.
  const { stableSystem, volatileSuffix, messages } = assembleRequest(context.history, {
    baseSystem: deps.baseSystem,
    minimalMode: deps.minimal,
    runtimeDirectives: deps.runtimeDirectives,
    libraryBlock: deps.libraryBlock,
    iteration,
    todoBlock,
    workspaceNote: context.options.workspace_note,
    gateDirective: deps.gateDirective,
    intentBlock,
    simuBlock,
    factBlock,
    extensionBlock,
    turnExtension,
  }, deps.languageDirective, deps.minimalDirective, deps.thinkingDirective)

  const prefix = trackSessionPrefix(
    context.sessionId,
    requestPrefix({ system: stableSystem, tools: requestTools, volatile: volatileSuffix }).hash,
  )
  if (context.ledger) context.ledger.prefixChanged = prefix.changed

  const preStep = await deps.bus.run('agent/pre-step', {
    ...stepId, request: { modelId, messages, systemPrompt: stableSystem },
  })
  const controls = await deps.bus.run('agent/request', {
    taskId: context.taskId, sessionId: context.sessionId, step: iteration, model: modelId,
    controls: { temperature: settings.temperature, maxTokens: deps.maxTokens, thinking: deps.requireThinking },
  })

  return {
    call,
    modelId,
    folded,
    rejected: preStep.rejected ?? '',
    request: {
      messages,
      systemPrompt: stableSystem,
      tools: requestTools,
      temperature: controls.payload.controls.temperature ?? settings.temperature,
      maxTokens: controls.payload.controls.maxTokens ?? deps.maxTokens,
      thinking: controls.payload.controls.thinking ?? deps.requireThinking,
      difficultyHint: deps.difficultyHint,
    },
  }
}
