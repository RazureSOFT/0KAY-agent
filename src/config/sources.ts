/**
 * The layer stack a process actually resolves on start.
 *
 * Kept separate from `profile.ts` (which is pure) and from `agent.ts` (which
 * owns the live settings) because this is the only place that knows the order
 * the sources are read in.
 *
 * The list is short on purpose. Every entry corresponds to something that can
 * really change a setting in this process today:
 *
 *  - `default`   the constructor's literals;
 *  - `profile`   an operator-supplied layered profile, if one is ever added;
 *  - `env`       `OKAY_*` overrides, which is how a test or a one-off run can
 *                change something without editing a file;
 *  - `poll`      Core's `UpdateAgentSettings`, which arrives on a timer;
 *  - `runtime`   direct calls such as the extensions panel.
 *
 * A source that is not read here does not get a layer. Inventing a `file` layer
 * with nothing behind it would make the dump look more authoritative than it is.
 */

import type { Layer, Profile } from './profile.js'

/**
 * Environment overrides.
 *
 * Only a small, explicit set. A generic `OKAY_SETTING_<NAME>` mapping was
 * rejected: it would let any environment variable reach any setting including
 * the token fields, and an env var is the easiest thing there is to set by
 * accident in a shell profile.
 */
const ENV_OVERRIDES: Array<{ setting: string; env: string; parse: (raw: string) => unknown }> = [
  { setting: 'model_id', env: 'OKAY_AGENT_MODEL', parse: (raw) => raw },
  { setting: 'context_window', env: 'OKAY_AGENT_CONTEXT_WINDOW', parse: (raw) => Number(raw) },
  { setting: 'max_iterations', env: 'OKAY_AGENT_MAX_ITERATIONS', parse: (raw) => Number(raw) },
  { setting: 'sandbox_mode', env: 'OKAY_AGENT_SANDBOX', parse: (raw) => raw },
  { setting: 'plugins_dir', env: 'OKAY_AGENT_PLUGINS_DIR', parse: (raw) => raw },
]

export interface BuildOptions {
  /** The constructor's literals. */
  readonly defaults: Record<string, unknown>
  /** Core's last known settings, if any have arrived. */
  readonly poll?: Record<string, unknown>
  /** Read at call time so a test can set one without restarting. */
  readonly env?: Record<string, string | undefined>
}

export function buildProfile(options: BuildOptions): Profile {
  const env = options.env ?? process.env
  const values: Record<string, unknown> = {}
  for (const { setting, env: name, parse } of ENV_OVERRIDES) {
    const raw = env[name]
    // A malformed number is dropped rather than stored as NaN: the row's own
    // `accept` would refuse NaN anyway, but leaving it out of the layer is
    // clearer than relying on that.
    if (raw === undefined || raw === '') continue
    const parsed = parse(raw)
    if (typeof parsed === 'number' && !Number.isFinite(parsed)) continue
    values[setting] = parsed
  }

  const layers: Layer[] = [
    { kind: 'default', name: 'default', values: options.defaults },
  ]
  if (Object.keys(values).length) layers.push({ kind: 'env', name: 'env', values })
  if (options.poll) layers.push({ kind: 'poll', name: 'poll', values: options.poll })
  return { name: 'agent', layers }
}
