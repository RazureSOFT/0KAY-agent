// Before the first turn: workspace note, exploration, and the silent passes.
//
// This is the part of the loop that decides *what this task is going to do*
// before it does any of it. It is all optional by construction — nothing here
// can fail the task — which is exactly why it was easy to leave in the middle of
// a 624-line method and impossible to see as a unit.
//
// Two rules that stay here rather than move into a caller:
//
//   - **an explore task replaces its own prompt with a digest**, and that digest
//     is a *user* message, not a system one. It is what the task was asked to
//     consider, and the model should treat it as the request.
//   - **the thinking intensity has a numeric and a named form.** `[thinking_
//     intensity=70]` and `high` mean the same difficulty, and both are accepted;
//     an unrecognised value falls back to the middle rather than to the maximum,
//     because the cost of guessing high is paid on every step.
//
// The duet plan and the silent reasoning pass live in `loop/preroll.ts`; this
// file decides the inputs they take and applies what they produce.

import type { AgentContext } from '../agent.js'
import type { Message } from '../../provider/mocr.js'
import type { MultiAgentMode } from '../modes.js'
import { preroll } from './preroll.js'
import { runSimuLoop, statePromptBlock } from '../simuloop.js'
import { DUET_IMPLEMENT_USER_PROMPT, DUET_PLAN_SYSTEM_PROMPT, DUET_PLAN_USER_PROMPT } from '../prompts.js'

/** Named intensities. A number wins over a name; an unknown name takes `medium`. */
const NAMED_DIFFICULTY: Record<string, number> = { off: 0, low: 0.2, medium: 0.5, high: 0.75, max: 1 }
const INTENSITY_TAG = /\[thinking_intensity=(\w+)\]/i

export interface TurnPrepDeps {
  context: AgentContext
  taskId: string
  type: string
  depth: number
  cwd: string
  options: Record<string, string>
  settings: {
    minimal_mode: boolean
    duet_mode: boolean
    simuloop: boolean
    simuloop_rounds: number
    model_id: string
  }
  /** The workspace's own note. A failure here must not fail the task. */
  workspaceContext(cwd: string): Promise<string>
  /** Explores alternatives for an explore task. */
  exploreSolutions(
    context: AgentContext,
    taskId: string,
    prompt: string,
    baseType: string,
    mode: MultiAgentMode,
  ): Promise<Array<{ angle: string; result: string }>>
  /** Renders the exploration result as the text the model is given. */
  explorationDigest(proposals: Array<{ angle: string; result: string }>, mode: MultiAgentMode): string
  resolveMode(multiAgentMode: string | undefined): MultiAgentMode
  forceSkill: string
  /** A model call that returns text. Used by duet and by the handoff extraction. */
  chooseModelPair(prompt: string, thinking: boolean, difficulty: number, signal: AbortSignal): Promise<{ thinkModel: string; outputModel: string }>
  generateText(request: { modelId: string; messages: Array<{ role: string; content: string }>; systemPrompt: string; maxTokens?: number; signal: AbortSignal }): Promise<string>
  /** The silent reasoning pass's own caller. May return null when offline. */
  simuLlm: (request: any) => Promise<string | null>
  recordSimuRound(row: { round: number; applied: number; edits: number; hint: string; refused: string[]; digest: string }): Promise<unknown>
  record(message: Message): void
  warn(message: string): void
  /** True for the explore agent type. */
  isExploreType: boolean
}

export interface TurnPrepResult {
  /** The model that duet chose and the implementer should use, if duet ran. */
  duetOutputModel?: string
  /** The resolved intensity name, for the system prompt's directive. */
  intensity: string
  /** Messages produced before the loop starts, already appended by the caller. */
  append: Message[]
  /** The silent pass's conclusion block, for the per-step prompt. */
  simuBlock?: string
  requireThinking: boolean
  difficultyHint: number
  maxTokens: number
  minimal: boolean
}

/** The difficulty a thinking intensity describes, as 0..1. */
export function difficultyOf(options: Record<string, string>, prompt: string): { intensity: string; hint: number; require: boolean } {
  const match = INTENSITY_TAG.exec(prompt)
  const intensity = (options.thinking_intensity || match?.[1] || 'medium').toLowerCase()
  const numeric = Number(intensity)
  const hint = Number.isFinite(numeric)
    // A bare number is a percentage; anything outside the range is clamped
    // rather than refused, because refusing would silently disable thinking.
    ? Math.max(0, Math.min(100, numeric)) / 100
    : (NAMED_DIFFICULTY[intensity] ?? 0.5)
  return { intensity, hint, require: intensity !== 'off' && hint > 0 }
}

export async function prepareTurnInputs(deps: TurnPrepDeps): Promise<TurnPrepResult> {
  const { context, taskId, depth, cwd, options, settings } = deps

  try {
    const note = await deps.workspaceContext(cwd)
    if (note) context.options.workspace_note = note
  } catch { /* a workspace note is a convenience, never a precondition */ }

  const multiAgentMode = deps.resolveMode(options.multi_agent_mode)
  if (deps.isExploreType && depth === 0 && options.skip_explore !== '1') {
    const baseType = options.base_agent_type || 'code'
    if (multiAgentMode.readOnly) context.options.read_only_tools = '1'
    const proposals = await deps.exploreSolutions(context, taskId, context.prompt, baseType, multiAgentMode)
    // A user message, not a system one: the digest is what the task was asked to
    // consider, so it belongs in the request.
    deps.record({ role: 'user', content: deps.explorationDigest(proposals, multiAgentMode) })
  }

  const { intensity, hint: difficultyHint, require: requireThinking } = difficultyOf(options, context.prompt)
  const minimal = options.minimal_mode === '1' || (options.minimal_mode !== '0' && settings.minimal_mode)
  // 4k floor: a response cut off at 2k is a truncation, which costs a whole
  // extra turn to recover from — cheaper to always allow the floor.
  const maxTokens = Math.max(4096, Math.round(difficultyHint * 32768))

  const pre = await preroll({
    taskId: context.taskId,
    sessionId: context.sessionId,
    prompt: context.prompt,
    cwd,
    depth,
    options,
    settings: {
      duet_mode: !!settings.duet_mode,
      simuloop: !!settings.simuloop,
      simuloop_rounds: settings.simuloop_rounds,
      model_id: settings.model_id,
    },
    minimalMode: minimal,
    requireThinking,
    difficultyHint,
    maxTokens,
    signal: context.signal,
    chooseModelPair: (prompt, thinking, difficulty, signal) => deps.chooseModelPair(prompt, thinking, difficulty, signal),
    generateText: async (request) => deps.generateText({
      modelId: request.modelId,
      messages: request.messages,
      systemPrompt: request.systemPrompt ?? '',
      maxTokens: request.maxTokens,
      signal: context.signal,
    }),
    runSimu: (taskPrompt) => runSimuLoop(taskPrompt, (request) => deps.simuLlm(request), {
      maxRounds: settings.simuloop_rounds,
      signal: context.signal,
      onRound: (round) => {
        // Recorded as steps rather than spoken: the reader can open the rounds
        // and see what was concluded, in order, without the loop pretending to
        // answer.
        void deps.recordSimuRound({
          round: round.round,
          applied: round.applied,
          edits: round.edits,
          hint: round.hint,
          refused: round.refused,
          digest: round.digest,
        })
      },
    }),
    recordSimuRound: () => { },
    simuBlock: (result) => statePromptBlock(result),
    prompts: {
      planSystem: DUET_PLAN_SYSTEM_PROMPT,
      planUser: DUET_PLAN_USER_PROMPT,
      implementUser: DUET_IMPLEMENT_USER_PROMPT,
    },
    warn: deps.warn,
  })

  return {
    duetOutputModel: pre.duetOutputModel,
    intensity,
    append: pre.append,
    simuBlock: pre.simuBlock,
    requireThinking,
    difficultyHint,
    maxTokens,
    minimal,
  }
}
