/**
 * Patches: a named change to one row, applied on top of a resolved config.
 *
 * A patch is how a higher layer overrides a lower one without restating the
 * whole layer. `{ id: 'temperature', value: 0.2 }` means "this one row", and
 * anything the patch does not name keeps whatever the layers below decided.
 *
 * Two rules, both learned from the code this replaces:
 *
 * 1. **A patch for a row that is not in the table is reported, not applied.**
 *    Silently accepting `{ id: 'temprature' }` is how a typo becomes a setting
 *    that looks configured and is not.
 * 2. **A patch with no value clears the row.** `undefined` is a clear because
 *    that is the only way to say "unset this" in a patch — a patch that omits
 *    the row entirely is saying "leave it alone", which is a different thing.
 */

import { CONFIG_BY_ID, evaluate, type ConfigRow } from './table.js'
import type { LayerKind, Profile, ResolvedConfig } from './profile.js'

export interface Patch {
  /** The row to change. Matched against `CONFIG_ROWS[].id`. */
  readonly id: string
  /** The new value. `undefined` clears the row. */
  readonly value?: unknown
  /** For `--dump-config`. Defaults to `patch`. */
  readonly layer?: string
  readonly kind?: LayerKind
}

export interface PatchResult {
  readonly applied: Patch[]
  /** Patches naming a row that does not exist, in the order they were given. */
  readonly unknown: Patch[]
  /** Patches whose value the row's `accept` refused. */
  readonly rejected: Array<{ patch: Patch; reason: string }>
}

/**
 * Apply patches in order, and say what happened to each.
 *
 * Not `apply(patches): void`: a caller that pushed a typo needs to find out
 * here, not by watching a setting that never took effect.
 */
export function applyPatches(
  config: ResolvedConfig,
  patches: readonly Patch[],
): PatchResult {
  const applied: Patch[] = []
  const unknown: Patch[] = []
  const rejected: Array<{ patch: Patch; reason: string }> = []

  for (const patch of patches) {
    const row: ConfigRow | undefined = CONFIG_BY_ID.get(patch.id)
    if (!row) {
      unknown.push(patch)
      continue
    }
    if (patch.value === undefined) {
      delete config[patch.id]
      applied.push(patch)
      continue
    }
    const verdict = evaluate(row, patch.value)
    if (!verdict.applies) {
      rejected.push({ patch, reason: `expected ${describeAccept(row)}` })
      continue
    }
    const previous = config[patch.id]
    config[patch.id] = {
      value: verdict.next,
      source: patch.layer ?? 'patch',
      kind: patch.kind ?? 'runtime',
      overridden: previous
        ? [...previous.overridden, { layer: previous.source, value: previous.value }]
        : [],
    }
    applied.push(patch)
  }

  return { applied, unknown, rejected }
}

/**
 * A profile whose single layer is these patches.
 *
 * The point of going through a profile rather than applying straight to the
 * live settings is that a layer can be dumped, diffed and replayed. A patch
 * applied directly is a mutation with no record.
 */
export function patchProfile(name: string, patches: readonly Patch[]): Profile {
  const values: Record<string, unknown> = {}
  for (const patch of patches) values[patch.id] = patch.value
  const layer = patches[0]?.layer ?? name
  return {
    name,
    layers: [{ kind: patches[0]?.kind ?? 'runtime', name: layer, values }],
  }
}

/** What a row will take, in words, for the rejection message. */
function describeAccept(row: ConfigRow): string {
  // The predicates are opaque closures, so this probes rather than introspects.
  // Ordered most-specific first: a numeric predicate accepts 1/0/-1, a boolean
  // one accepts true/false, and only a string predicate accepts ''.
  if (row.accept(1) && row.accept(-1)) return 'a finite number in range'
  if (row.accept(true) && row.accept(false) && !row.accept('')) return 'a boolean'
  if (row.accept('') && !row.accept(1)) return 'a string'
  return 'a value this row accepts'
}
