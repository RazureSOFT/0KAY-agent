/**
 * The settings table.
 *
 * `applySettings` used to be ninety hand-written branches, each with its own
 * rule about which values it accepts: some trim, some refuse empty strings,
 * some clamp, some compare against the current value before writing, some also
 * push the value into a subsystem. The rules differ for real reasons — a token
 * field should trim, a temperature of 40 means two — but as branches nobody
 * could see them all at once, and the ones nobody tested were the ones that got
 * them wrong.
 *
 * Here each rule is a row. The row says which value it accepts (`accept`), how
 * to derive what is stored (`coerce`), and what else has to happen when it lands
 * (`side`). Coercion helpers are shared rather than copied, because the point of
 * a table is that two fields with the same rule visibly have the same rule.
 *
 * Deliberately *not* a schema validator. Nothing here rejects a settings object
 * or reports an error: `applySettings` has always been a filter that takes what
 * it understands and ignores the rest, and the settings poll depends on that —
 * Core sends every field on every tick, and rejecting a payload would mean a
 * field could never be left alone. `accept` decides per row.
 *
 * **Where the bound lives matters.** A lower bound belongs in `accept`, not in
 * `coerce`. `gate_max_rejects: -1` must be *ignored* (leaving 3), not clamped up
 * to 1; clamping in `coerce` would accept the value and then quietly rewrite it,
 * which is a different and worse behaviour. `coerce` only shapes values that
 * have already been accepted.
 */

import type { AgentSettings } from '../agent/agent.js'
import { parseSandboxMode } from '../sandbox/policy.js'
import { resolveGateMode } from '../agent/gate.js'
import { resolveJudgeAction } from '../agent/judge.js'

/** Derives the stored value. Only ever called for a value `accept` already took. */
export type Coerce = (value: unknown) => unknown

/**
 * Value predicates.
 *
 * `num`/`bool`/`text`/`raw` are the plain ones. The rest exist because the
 * settings layer has real distinctions a single `typeof` check would flatten.
 */
export const accept = {
  /** Any finite number. NaN and Infinity never reach a setting. */
  num: (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value),
  /** A finite number at or above `min`. The bound is here so an out-of-range
   *  value is ignored rather than clamped into something the caller never asked
   *  for. */
  numAtLeast: (min: number) => (value: unknown): boolean =>
    typeof value === 'number' && Number.isFinite(value) && value >= min,
  /** Any boolean, including `false` — which is why `if (partial.x)` is not a
   *  valid shortcut anywhere in this file. */
  bool: (value: unknown): boolean => typeof value === 'boolean',
  /** Any string, including empty. */
  text: (value: unknown): boolean => typeof value === 'string',
  /** Any non-empty string. `''` is refused, which is what keeps a select from
   *  being blanked by an empty poll. Whitespace is *not* empty. */
  nonEmptyText: (value: unknown): boolean => typeof value === 'string' && value !== '',
  /** Any defined value, for rows whose normaliser handles every representation. */
  any: (value: unknown): boolean => value !== undefined,
}

const floor = (value: unknown): number => Math.floor(value as number)
const round = (value: unknown): number => Math.round(value as number)
const trimmed = (value: unknown): string => String(value).trim()

/** Clamp an already-accepted number into range, keeping its fractional part. */
const clamp = (min: number, max: number): Coerce => (value) =>
  Math.max(min, Math.min(max, value as number))

/** Clamp and floor, for values that are counts. */
const within = (min: number, max: number): Coerce => (value) =>
  Math.max(min, Math.min(max, floor(value)))

export interface ConfigRow {
  /** The settings key. Doubles as the row id that `patch` matches on. */
  readonly id: keyof AgentSettings
  readonly accept: (value: unknown) => boolean
  readonly coerce?: Coerce
  /**
   * Name of the post-write effect, resolved by the executor.
   *
   * A string rather than a callback so this file stays data: a row can be
   * printed, diffed and compared without executing anything, and the effects
   * themselves live next to the subsystems they touch.
   */
  readonly side?: string
  /** Why this row's rule is what it is, printed by `--dump-config --rows`. */
  readonly note?: string
}

/**
 * The table.
 *
 * Order is the order rows are applied. It matters only where a `side` effect
 * reads a value another row sets: the token rows run before `forge`, and
 * `evolve_branch_prefix` is normalised after its own write.
 */
export const CONFIG_ROWS: readonly ConfigRow[] = [
  { id: 'model_id', accept: accept.text, coerce: trimmed, note: 'empty = let the router choose' },
  // Clamped but not floored: temperature is a real number, and `1.7` means 1.7.
  { id: 'temperature', accept: accept.num, coerce: clamp(0, 2) },
  // Legacy, and deliberately inert: a regression test pins that execution
  // continues past this value, because capping a turn at N steps truncated real
  // work. It is still stored so an old config keeps loading, but nothing reads
  // it — `step_budget` is the setting that works, and it settles instead of
  // cutting the turn off.
  { id: 'max_iterations', accept: accept.numAtLeast(1), coerce: floor, side: 'maxIterations' },
  // 0 = no per-turn budget (the default). A positive value settles when it runs
  // out rather than throwing, so the turn ends with what it found written back
  // and one sentence about it.
  { id: 'step_budget', accept: accept.numAtLeast(0), coerce: floor, side: 'stepBudget' },
  { id: 'max_concurrent_tasks', accept: accept.numAtLeast(1), coerce: floor, side: 'concurrency' },
  // Not trimmed, and whitespace is accepted as given. Preserved rather than
  // corrected: a whitespace agent type fails loudly in the one place that
  // switches on it, and trimming it here would make that search harder.
  { id: 'default_agent_type', accept: accept.nonEmptyText },
  { id: 'tool_disclosure', accept: accept.text, coerce: (value) => (value === 'all' ? 'all' : 'progressive') },
  // The normaliser maps anything unrecognised to `workspace-write`, so an
  // unknown value cannot silently become "no restriction".
  { id: 'sandbox_mode', accept: accept.nonEmptyText, coerce: (value) => parseSandboxMode(String(value)) },
  { id: 'enable_shell_tool', accept: accept.bool },
  { id: 'enable_filesystem_tool', accept: accept.bool },
  { id: 'self_evolve_enabled', accept: accept.bool, side: 'toolToggles' },
  // Untrimmed: trimming changed the value the user sees in the field, and a
  // repository URL with a trailing space is still a valid thing to store.
  { id: 'self_evolve_repo', accept: accept.text },
  { id: 'github_token', accept: accept.text, coerce: trimmed, side: 'forge' },
  { id: 'gitlab_token', accept: accept.text, coerce: trimmed, side: 'forge' },
  // Trimmed but not defaulted: `''` is stored as `''`. The `'self/'` fallback
  // belongs to the subsystem, which applies it when it reads the setting.
  { id: 'evolve_branch_prefix', accept: accept.text, coerce: trimmed, side: 'branchPrefix' },
  { id: 'enable_web_tools', accept: accept.bool },
  { id: 'enable_computer_use', accept: accept.bool },
  { id: 'enable_browser_tool', accept: accept.bool },
  { id: 'enable_document_tool', accept: accept.bool },
  { id: 'enable_slides_tool', accept: accept.bool },
  { id: 'enable_terminal', accept: accept.bool },
  { id: 'vision_model', accept: accept.text, coerce: trimmed },
  { id: 'context_window', accept: accept.numAtLeast(0), coerce: floor },
  { id: 'compaction_model', accept: accept.text, coerce: trimmed },
  { id: 'enable_mcp_tool', accept: accept.bool },
  { id: 'enable_plugin_tools', accept: accept.bool },
  { id: 'enable_task_tool', accept: accept.bool },
  // `''` means "no servers", which the subsystem encodes as `[]` rather than as
  // an empty string it would then have to special-case.
  { id: 'mcp_servers_json', accept: accept.text, coerce: (value) => trimmed(value) || '[]', side: 'mcp' },
  { id: 'enable_skills', accept: accept.bool },
  { id: 'skills_dir', accept: accept.text, coerce: trimmed, side: 'skills' },
  { id: 'plugins_dir', accept: accept.text, coerce: trimmed, side: 'plugins' },
  { id: 'plugins_enabled', accept: accept.text, coerce: trimmed, side: 'plugins' },
  { id: 'always_allow_tools', accept: accept.text, coerce: trimmed },
  { id: 'minimal_mode', accept: accept.bool },
  { id: 'duet_mode', accept: accept.bool },
  { id: 'simuloop', accept: accept.bool },
  { id: 'simuloop_rounds', accept: accept.num, coerce: within(2, 8) },
  // Accepts anything: `resolveGateMode` normalises every representation people
  // actually send (0/1/2, true/false, off/rules/full) and falls back on garbage.
  // Narrowing `accept` would have dropped `gate_mode: true`, which Core sends.
  { id: 'gate_mode', accept: accept.any, coerce: (value) => resolveGateMode(value), side: 'gate' },
  { id: 'reviewer_model', accept: accept.text, coerce: trimmed },
  { id: 'gate_max_rejects', accept: accept.numAtLeast(1), coerce: within(1, 10) },
  { id: 'gate_max_tool_steps', accept: accept.numAtLeast(0), coerce: within(0, 30) },
  { id: 'gate_budget_seconds', accept: accept.numAtLeast(5), coerce: within(5, 900) },
  { id: 'gate_require_plan', accept: accept.bool },
  { id: 'guard_rules', accept: accept.text, side: 'guardRules' },
  // The judge's five settings share one side effect: the config is resolved as
  // a whole, so re-resolving on any of them is the only correct move — a
  // half-applied policy would judge calls under a prompt that does not match
  // the fail action stored beside it.
  { id: 'judge_enabled', accept: accept.bool, side: 'judge' },
  { id: 'judge_model', accept: accept.text, coerce: trimmed, side: 'judge' },
  // Not trimmed: a policy prompt is prose, and its leading newline is the
  // author's business. `resolveJudgeConfig` trims only to test for emptiness.
  { id: 'judge_prompt', accept: accept.text, side: 'judge' },
  { id: 'judge_timeout_seconds', accept: accept.numAtLeast(1), coerce: within(1, 300), side: 'judge' },
  // Normalised at write time, like `sandbox_mode` and `gate_mode`: the field
  // shows the value that will actually be used, so garbage from a poll cannot
  // sit in the setting looking deliberate.
  { id: 'judge_fail_action', accept: accept.any, coerce: (value) => resolveJudgeAction(value), side: 'judge' },
  // `round` rather than `floor`: a threshold is a score, and 69.6 is closer to
  // 70 than to 69. Everything else in this file floors.
  { id: 'plan_threshold', accept: accept.num, coerce: (value) => Math.max(0, Math.min(100, round(value))) },
  { id: 'library_enabled', accept: accept.bool },
  { id: 'agent_self_write', accept: accept.bool },
]

/** Rows by id, for `patch` and `dump`. */
export const CONFIG_BY_ID: ReadonlyMap<string, ConfigRow> = new Map(
  CONFIG_ROWS.map((row) => [String(row.id), row]),
)

/**
 * What a row would store for this value, or nothing if it does not apply.
 *
 * A discriminated result rather than `T | undefined`: `undefined` is a
 * legitimate value nowhere in this table but is very easy to produce by
 * accident, and confusing "no row matched" with "the row stored nothing" is the
 * kind of silent bug this file is meant to prevent.
 */
export type Verdict = { applies: false } | { applies: true; next: unknown }

export function evaluate(row: ConfigRow, value: unknown): Verdict {
  if (!row.accept(value)) return { applies: false }
  return { applies: true, next: row.coerce ? row.coerce(value) : value }
}
