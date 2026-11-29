// How much context a model actually has, and when to start folding.
//
// The old behaviour was: a hand-typed `context_window` setting, and if that was
// empty, ask the provider once per iteration. In practice the setting is usually
// 0, the provider often does not answer, and the loop then never compacts until
// the upstream returns a 400 — which costs a full round trip and a retry.
//
// So: resolve the window from the cheapest source that knows it, and derive the
// compaction thresholds from the window instead of hard-coding 0.85.

export type WindowSource = 'configured' | 'provider' | 'inferred' | 'default'

export interface WindowInfo {
  tokens: number
  source: WindowSource
}

/** Fallback when nothing else knows. Large enough to be safe, small enough to be useful. */
export const DEFAULT_CONTEXT_WINDOW = 128_000

// Ordered most-specific first. These are families, not exact models: an unknown
// suffix on a known family is still better than the global default.
//
// Every entry here was wrong once. The table was written from model knowledge that had gone
// stale, and it under-reported the current generation by 2x to 8x: DeepSeek V4.1 Flash, GLM-5.3,
// Kimi K3, Qwen3.8-Max, GPT-4.1 and Claude Sonnet 4 all ship a 1M window, and the table said
// 128k, 128k, 256k, 131k, 400k and 200k. Under-reporting is not the safe direction it looks
// like: the loop compacts history far earlier than it needs to, throwing away context the model
// could have used, and the reader sees a meter filling up when it is a tenth full.
//
// The figures below are the vendor's published window for the generation currently shipping.
// The catalogue (OpenRouter) is preferred over this table when it knows the model, because it
// is maintained as models ship; this table is the offline fallback.
const FAMILIES: Array<[RegExp, number]> = [
  [/gemini/i, 1_048_576],
  [/gpt-4\.1|gpt-5|gpt-6|o3|o4/i, 1_048_576],
  [/claude/i, 1_000_000],
  [/kimi|moonshot/i, 1_000_000],
  [/qwen|tongyi/i, 1_000_000],
  [/deepseek/i, 1_048_576],
  [/glm|chatglm/i, 1_048_576],
  [/gpt-4o|gpt-4-turbo|gpt-4|o1/i, 128_000],
  [/llama/i, 131_072],
  [/mistral|mixtral|devstral/i, 32_768],
];

// An explicit `-32k` / `_128k` / `-1m` suffix beats the family table: vendors
// ship the same name at several window sizes.
const SUFFIX = /(?:^|[^a-z0-9])(\d{1,3})\s*k(?![a-z])|(?:^|[^a-z0-9])1m(?![a-z])/i;

export function inferContextWindow(modelId: string, configured = 0, providerValue = 0): WindowInfo {
  if (configured > 0) return { tokens: Math.floor(configured), source: 'configured' };
  if (providerValue > 0) return { tokens: Math.floor(providerValue), source: 'provider' };

  const id = String(modelId || '');
  const suffix = SUFFIX.exec(id);
  if (suffix) {
    if (/1m/i.test(suffix[0])) return { tokens: 1_000_000, source: 'inferred' };
    const thousands = Number(suffix[1]);
    if (Number.isFinite(thousands) && thousands >= 4 && thousands <= 2000) {
      return { tokens: thousands * 1024, source: 'inferred' };
    }
  }
  for (const [pattern, tokens] of FAMILIES) {
    if (pattern.test(id)) return { tokens, source: 'inferred' };
  }
  return { tokens: DEFAULT_CONTEXT_WINDOW, source: 'default' };
}

/**
 * How expensive it is to reshape history for this model.
 *
 * `cache-preserving` is for providers with a persistent exact-prefix cache
 * (DeepSeek and friends): compacting rewrites the prefix, so every compaction
 * throws away a cache that was still paying off. Wait longer, but keep the hard
 * ceiling so a runaway turn cannot blow the window.
 */
/** One model's resolved window, as the settings list shows it. */
export interface ModelWindow {
  model: string;
  window: number;
  source: WindowSource;
}

/**
 * Resolve many models at once.
 *
 * The meter resolves one model per call because it probes the provider first. A settings
 * page lists every model of a provider — two hundred of them on one endpoint here — and a
 * probe per model is two hundred requests to learn something the catalogue already holds.
 * So the caller supplies a single lookup (the cached catalogue) and this walks the list.
 *
 * `lookup` returning 0 means "nobody knows", which is not the same as "small window": it
 * falls through to the suffix and family table and finally to the global default, exactly
 * as the single-model path does. The source travels with the number because a 128k fallback
 * and a 128k measurement look identical otherwise.
 */
export function resolveWindows(
  models: string[],
  configured: number,
  lookup: (modelId: string) => number = () => 0,
): ModelWindow[] {
  const seen = new Set<string>();
  const out: ModelWindow[] = [];
  for (const raw of models) {
    const model = String(raw || '').trim();
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const info = inferContextWindow(model, configured, Number(lookup(model)) || 0);
    out.push({ model, window: info.tokens, source: info.source });
  }
  return out;
}

export type CacheProfile = 'cache-preserving' | 'balanced' | 'aggressive';

export function cacheProfileFor(modelId: string): CacheProfile {
  const id = String(modelId || '').toLowerCase();
  if (/deepseek|moonshot|kimi/.test(id)) return 'cache-preserving';
  if (/local|ollama|lmstudio|llama\.cpp/.test(id)) return 'aggressive';
  return 'balanced';
}

export interface CompactPolicy {
  /** Warn in the context meter. */
  watch: number;
  /** Fold history before the next request. */
  compact: number;
  /** Fold mid-turn, even between tool calls. */
  reactive: number;
  /** Never let a single request exceed this share of the window. */
  ceiling: number;
}

const RATIOS: Record<CacheProfile, CompactPolicy> = {
  'cache-preserving': { watch: 0.72, compact: 0.86, reactive: 0.92, ceiling: 0.95 },
  balanced: { watch: 0.6, compact: 0.78, reactive: 0.88, ceiling: 0.95 },
  aggressive: { watch: 0.5, compact: 0.68, reactive: 0.8, ceiling: 0.92 },
};

export function compactPolicy(modelId: string, profile?: CacheProfile): CompactPolicy {
  return { ...RATIOS[profile || cacheProfileFor(modelId)] };
}

export type CompactTier = 'none' | 'watch' | 'compact' | 'reactive' | 'ceiling';

/** Which tier a token count falls into. `ratio` is used/limit. */
/**
 * Group token counts into folds that each fit in one compaction request.
 *
 * The fold used to be a single call over the whole history. With a 128k window the trigger sat
 * near 110k tokens and that call could just about be served; with a 1M window the trigger moved
 * to ~900k and the request could never be served, so compaction failed exactly when it mattered.
 */
export function planCompactionChunks(sizes: number[], budget: number): number[][] {
  if (budget <= 0) return sizes.length ? [sizes.map((_, i) => i)] : [];
  const chunks: number[][] = [];
  let current: number[] = [];
  let used = 0;
  for (let i = 0; i < sizes.length; i += 1) {
    const size = Math.max(0, sizes[i] || 0);
    // An entry larger than the whole budget gets a chunk to itself; the caller clips its text.
    const effective = Math.min(size, budget);
    if (current.length && used + effective > budget) {
      chunks.push(current);
      current = [];
      used = 0;
    }
    current.push(i);
    used += effective;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export function decideCompactTier(used: number, window: number, policy: CompactPolicy): CompactTier {
  if (window <= 0) return 'none';
  const ratio = used / window;
  if (ratio >= policy.ceiling) return 'ceiling';
  if (ratio >= policy.reactive) return 'reactive';
  if (ratio >= policy.compact) return 'compact';
  if (ratio >= policy.watch) return 'watch';
  return 'none';
}
