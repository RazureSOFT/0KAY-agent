// The cacheable part of a request.
//
// Providers with prefix caching (DeepSeek, Anthropic, OpenAI) bill the first
// N tokens at full price and everything after a byte-identical prefix at a
// large discount. That only pays off if the prefix really is byte-identical
// between turns, and it silently stops paying off when something volatile —
// an iteration counter, a timestamp, a reordered tool list — creeps into the
// system prompt.
//
// `prefixHash` gives one cheap fingerprint of the parts that should be stable,
// so a drift can be observed instead of guessed at.

import { createHash } from 'node:crypto';

/** JSON with object keys sorted at every level, so ordering never changes the hash. */
export function stableStringify(value: unknown): string {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const source = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) out[key] = walk(source[key]);
      return out;
    }
    return node;
  };
  return JSON.stringify(walk(value)) ?? '';
}

/**
 * Fingerprint of the *cacheable* prefix: the system prompt and the tool schemas.
 *
 * The conversation is deliberately not an input. A growing history is exactly what
 * prefix caching is supposed to exploit — each turn re-sends the same head plus a
 * little more — so folding `messages` in here would make the hash change every
 * turn and the drift signal would be permanently red, telling us nothing.
 *
 * What must NOT be here is anything that changes without the prompt changing: an
 * iteration counter, a todo list, a timestamp. That is the failure this guards
 * against, and it is measured against the bytes actually sent (see
 * `requestPrefix` and its caller in `agent.ts`).
 */
export interface PrefixParts {
  system: string;
  tools: unknown;
}

/** Short, stable fingerprint of the cacheable prefix. */
export function prefixHash(parts: PrefixParts): string {
  const payload = stableStringify({ system: String(parts.system ?? ''), tools: parts.tools ?? [] });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * What a request would actually send, broken into the part that can be cached and
 * the part that cannot.
 *
 * This exists because the drift detector used to hash `baseSystem` while the
 * request sent `baseSystem + "Iteration N" + todo + ledger + facts + plugin text`.
 * It reported "the prefix is stable" every turn while the provider's cache broke
 * at the first difference — measured at 14% hit rate against a 30k-token prompt
 * whose cached share never grew past 4096 tokens. A detector that measures a
 * string the request does not contain is worse than none: it says the thing is
 * fine.
 *
 * The volatile blocks therefore belong in the message list, which the provider
 * re-reads anyway, and the system prompt must stay byte-identical across turns.
 */
export interface RequestPrefix {
  /** Hash of the cacheable head. Equal hashes mean the provider can reuse it. */
  hash: string;
  /** The volatile tail, for callers that want to compare it across turns. */
  volatile: string;
}

export function requestPrefix(parts: { system: string; tools: unknown; volatile?: string }): RequestPrefix {
  return { hash: prefixHash({ system: parts.system, tools: parts.tools }), volatile: parts.volatile ?? '' };
}

// --- per-session drift detection ------------------------------------------
//
// Lives here rather than in `agent.ts` so `loop/step.ts` can use it without
// importing the Agent. The state is module-level and keyed by session because a
// prefix is only meaningful relative to the same session's previous request:
// two sessions sharing a hash says nothing about either cache.

const MAX_TRACKED_SESSIONS = 1000;
const sessionPrefix = new Map<string, string>();
const sessionCache = new Map<string, { prompt: number; cached: number }>();

/** Record this session's prefix hash and report whether the provider's cache is gone. */
export function trackSessionPrefix(sessionId: string, hash: string): { hash: string; changed: boolean } {
  if (!sessionId) return { hash, changed: false };
  const previous = sessionPrefix.get(sessionId);
  sessionPrefix.set(sessionId, hash);
  // Bounded: a long-lived process would otherwise keep one string per session it
  // ever ran, and every one of them is a full system prompt.
  if (sessionPrefix.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionPrefix.keys().next().value;
    if (oldest) sessionPrefix.delete(oldest);
  }
  return { hash, changed: previous !== undefined && previous !== hash };
}

/** Running cached/prompt ratio for a session. */
export function trackSessionCache(sessionId: string, prompt: number, cached: number): void {
  if (!sessionId) return;
  const totals = sessionCache.get(sessionId) || { prompt: 0, cached: 0 };
  totals.prompt += prompt;
  totals.cached += cached;
  sessionCache.set(sessionId, totals);
  if (sessionCache.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessionCache.keys().next().value;
    if (oldest) sessionCache.delete(oldest);
  }
}

export function sessionCacheHitRate(sessionId: string): number {
  const totals = sessionCache.get(sessionId);
  if (!totals || totals.prompt <= 0) return 0;
  return totals.cached / totals.prompt;
}

/** The last prefix hash for a session, for `context_usage`'s `prefix_hash`. */
export function sessionPrefixHash(sessionId: string): string {
  return sessionPrefix.get(sessionId) || '';
}

/** Running totals for a session, for `context_usage`'s cache block. */
export function sessionCacheTotals(sessionId: string): { prompt: number; cached: number } {
  return sessionCache.get(sessionId) || { prompt: 0, cached: 0 };
}
