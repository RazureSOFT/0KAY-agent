/**
 * Profiles: ordered layers of settings.
 *
 * The problem this solves is not "where do defaults live". It is "why is this
 * value what it is". Today the answer requires knowing that the constructor
 * writes one set, the settings poll overwrites some of them, `manifest.json`
 * documents a third set, and a test may set a fourth directly. When a machine
 * behaves oddly there is no way to ask which layer won.
 *
 * A profile is a named, ordered list of layers. Later layers win. Each layer
 * records where it came from, so the resolved value can say "this came from
 * `core.poll`, overriding `default`". That is the whole feature: the precedence
 * already exists, it just is not visible.
 *
 * Nothing here reads the filesystem or the network. Layers are handed in, which
 * keeps this testable and keeps the I/O in one place.
 */

/** Where a value came from. Ordered weak → strong. */
export type LayerKind = 'default' | 'profile' | 'file' | 'env' | 'poll' | 'runtime'

/** Weakest first. A layer earlier in this list loses to one later in it. */
export const LAYER_ORDER: readonly LayerKind[] = ['default', 'profile', 'file', 'env', 'poll', 'runtime']

export interface Layer {
  /** Which kind of source produced this layer. Decides its precedence. */
  readonly kind: LayerKind
  /** A stable label for `--dump-config`: `profile:web`, `file:manifest.json`, `poll`. */
  readonly name: string
  readonly values: Record<string, unknown>
}

export interface Profile {
  readonly name: string
  /** Layers in this profile, unordered — `resolve` sorts by `LAYER_ORDER`. */
  readonly layers: readonly Layer[]
}

/** One resolved value and the layer that supplied it. */
export interface ResolvedValue {
  readonly value: unknown
  /** The winning layer's name. `unset` when no layer had the key. */
  readonly source: string
  readonly kind: LayerKind | 'unset'
  /** Layers that tried to set this key and lost, strongest last. */
  readonly overridden: ReadonlyArray<{ layer: string; value: unknown }>
}

export type ResolvedConfig = Record<string, ResolvedValue>

/**
 * Resolve layers into one value per key, remembering who won.
 *
 * A layer that omits a key does not clear it — "not mentioned" is not "set to
 * nothing", and the settings poll relies on that by only sending what changed.
 * `undefined` *is* a clear, because that is how a caller says "remove this".
 */
export function resolve(config: Profile): ResolvedConfig {
  const ordered = orderLayers(config.layers)
  const out: ResolvedConfig = {}

  for (const layer of ordered) {
    for (const [key, value] of Object.entries(layer.values)) {
      if (value === undefined) {
        delete out[key]
        continue
      }
      const previous = out[key]
      out[key] = {
        value,
        source: layer.name,
        kind: layer.kind,
        overridden: previous
          ? [...previous.overridden, { layer: previous.source, value: previous.value }]
          : [],
      }
    }
  }
  return out
}

/**
 * Sort layers by precedence, stable within a kind.
 *
 * Stable matters: two `poll` layers must keep their submission order, because
 * the later one really is later. `Array.prototype.sort` is stable in current
 * Node, so the index only needs to be implicit — but relying on that implicitly
 * is how this breaks on an older runtime, so it is spelled out.
 */
function orderLayers(layers: readonly Layer[]): Layer[] {
  return layers
    .map((layer, index) => ({ layer, index, rank: LAYER_ORDER.indexOf(layer.kind) }))
    .sort((a, b) => (a.rank === b.rank ? a.index - b.index : a.rank - b.rank))
    .map((entry) => entry.layer)
}

/** The values only, for handing to `applySettings`. */
export function values(config: ResolvedConfig): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(config)) out[key] = entry.value
  return out
}
