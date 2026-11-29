// The gate stage: decide the mode, build the gate, and let plugins speak first.
//
// Three rules live here, and each one is a decision somebody made deliberately:
//
//   1. **A plugin may raise the mode but never lower it.** A plugin that turned
//      the gate off would silently withdraw the guarantee another plugin relies
//      on, so the preference is applied only in the raising direction.
//   2. **The gate is armed for every turn and settles when it runs**, from what
//      the turn actually did. It used to be disarmed before the first model call
//      on a guess made by regexing the user's message, which armed it over
//      "count to 40" and left it off over "画个架构图". A guess before the work
//      cannot beat the facts after it.
//   3. **Declared intents land before the first turn**, so the agent plans
//      against them instead of discovering them at the gate.
//
// Kept separate from the loop because the mode resolution is the part most
// likely to be edited, and it is the part with no type protecting it.

import { QualityGate, resolveGateMode, type GateMode } from '../gate.js'
import type { AgentContext } from '../agent.js'
import type { AgentEventBus } from '../events.js'

export interface GateDeps {
  context: AgentContext
  taskId: string
  depth: number
  options: Record<string, string>
  settings: {
    gate_mode: string
    reviewer_model: string
    gate_max_rejects: number
    gate_max_tool_steps: number
    gate_budget_seconds: number
    gate_require_plan: boolean
    agent_self_write: boolean
  }
  /** A plugin's preference. `true` may raise `off` to `rules`; nothing lowers. */
  pluginGate: boolean | undefined
  events: AgentEventBus
  extensions?: {
    startTask(): void
    taskStart(payload: { prompt: string; cwd: string; taskId: string; sessionId: string }): Promise<void>
    declaredIntents(): unknown[]
  }
  /** Records the opening intent rows. Fire-and-forget, never fatal. */
  recordIntentState(context: AgentContext, gate: QualityGate): Promise<void>
}

export interface GateStageResult {
  gate: QualityGate
  /** The resolved mode, after the plugin preference was applied. */
  mode: GateMode
  /** The ledger's instruction block for this task. */
  directive: string
}

/** Resolve the gate mode. Exported because it is the rule worth testing alone. */
export function resolveGateModeSetting(operator: unknown, pluginGate: boolean | undefined): GateMode {
  const operatorGate = resolveGateMode(operator, 'full')
  // Raising only. See rule 1.
  return pluginGate === true && operatorGate === 'off' ? 'rules' : operatorGate
}

export async function openGate(deps: GateDeps): Promise<GateStageResult> {
  const { context, taskId, depth, options, settings } = deps
  const mode = resolveGateModeSetting(options.gate_mode || settings.gate_mode, deps.pluginGate)

  const gate = new QualityGate({
    settings: {
      mode,
      reviewerModel: options.reviewer_model || settings.reviewer_model,
      // `Number(undefined)` is NaN and `NaN || x` is x, so an unset per-task
      // override falls back to the setting. Spelled out rather than relied on.
      maxRejects: Number(options.gate_max_rejects) || settings.gate_max_rejects,
      maxToolSteps: Number.isFinite(Number(options.gate_max_tool_steps))
        ? Number(options.gate_max_tool_steps)
        : settings.gate_max_tool_steps,
      budgetMs: (Number(options.gate_budget_seconds) || settings.gate_budget_seconds) * 1000,
      // The three states matter: unset means "use the setting", `'0'`/`'off'`
      // means "off for this task", anything else means on. A plain
      // `Boolean(options.gate_require_plan)` would read `'0'` as true.
      requirePlan: options.gate_require_plan === undefined
        ? (settings.gate_require_plan ?? true)
        : resolveGateMode(String(options.gate_require_plan)) !== 'off',
    },
    events: deps.events,
  })
  context.gate = gate

  if (depth === 0 && deps.extensions) {
    // The hook budget resets here, so a long session cannot accumulate against a
    // previous task's count.
    deps.extensions.startTask()
    await deps.extensions.taskStart({
      prompt: context.prompt,
      cwd: context.cwd,
      taskId,
      sessionId: context.sessionId,
    })
    const declared = deps.extensions.declaredIntents()
    if (declared.length && mode !== 'off') {
      gate.updateIntents(declared as any, '', 'agent', { taskId: context.taskId, sessionId: context.sessionId })
    }
  }

  const directive = gate.directive()
  if (depth === 0 && mode !== 'off') {
    // Not awaited: the intent rows are a report, not a precondition, and a
    // recorder that is slow must not delay the first model call.
    void deps.recordIntentState(context, gate)
  }
  return { gate, mode, directive }
}
