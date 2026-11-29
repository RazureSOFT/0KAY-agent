/**
 * `--dump-config`: print the resolved settings tree and where each value came
 * from.
 *
 * The reason this exists is the same reason `profile.ts` exists. When a machine
 * behaves in a way nobody expects, the first question is "which layer set this",
 * and there has never been a way to answer it short of reading the constructor
 * and guessing.
 *
 * The format is one line per row, aligned, because this is read by a person at a
 * terminal. Precedence is shown by naming the losing layers, not by listing all
 * of them: the question is "why is it this", and the answer is "these were
 * overridden".
 */

import { CONFIG_ROWS } from './table.js'
import type { ResolvedConfig } from './profile.js'

export interface DumpOptions {
  /** Include the effective value of unset rows too. Default true. */
  readonly includeUnset?: boolean
  /** Show the layers a value overrode. Default true. */
  readonly showOverridden?: boolean
}

/**
 * Render the resolved config as text.
 *
 * Values are printed with `JSON.stringify`, not `String`: a token field printed
 * raw is a credential leak into a bug report, and quoting makes an empty string
 * visibly different from a missing one. Secrets are additionally redacted —
 * `--dump-config` output is exactly the thing somebody pastes into an issue.
 */
export function dumpConfig(config: ResolvedConfig, options: DumpOptions = {}): string {
  const { includeUnset = true, showOverridden = true } = options
  const lines: string[] = ['# resolved agent settings', `# ${CONFIG_ROWS.length} rows, later layers win`, '']

  const rows = CONFIG_ROWS.filter((row) => includeUnset || config[String(row.id)])
  const width = Math.max(...rows.map((row) => String(row.id).length))

  for (const row of rows) {
    const id = String(row.id)
    const entry = config[id]
    const label = id.padEnd(width)
    if (!entry) {
      lines.push(`${label}  (unset)`)
      continue
    }
    const value = display(row.id, entry.value)
    const source = entry.source === 'default' ? '' : `  ← ${entry.source}`
    const losers = showOverridden && entry.overridden.length
      ? `  (over ${entry.overridden.map((layer) => layer.layer).join(', ')})`
      : ''
    lines.push(`${label}  ${value}${source}${losers}`)
  }

  lines.push('', '# values not shown above are unset and fall back to the table defaults')
  return lines.join('\n')
}

/** Machine-readable form, for tests and for `--dump-config --json`. */
export function dumpJson(config: ResolvedConfig): string {
  const out: Record<string, { value: unknown; source: string; kind: string; overridden: string[] }> = {}
  for (const row of CONFIG_ROWS) {
    const id = String(row.id)
    const entry = config[id]
    if (!entry) continue
    out[id] = {
      value: display(row.id, entry.value) === REDACTED ? REDACTED : entry.value,
      source: entry.source,
      kind: entry.kind,
      overridden: entry.overridden.map((layer) => layer.layer),
    }
  }
  return JSON.stringify(out, null, 2)
}

const REDACTED = '"[redacted]"'

/**
 * Field names whose value must never be printed.
 *
 * Matched by suffix so `github_token`, `gitlab_token` and any future
 * `*_secret`/`*_key` are covered without a list that goes stale.
 */
function isSecret(id: string): boolean {
  return /(^|_)(token|secret|password|passwd|api_key|apikey)$/i.test(id)
}

function display(id: string, value: unknown): string {
  if (isSecret(id) && value) return REDACTED
  if (value === undefined) return '(unset)'
  return JSON.stringify(value)
}
