// Choosing the call before it is made: which model, how big a window, and
// whether the history has to be folded first.
//
// Two of these already had homes (`context/window.ts` infers the window,
// `compactPolicy` returns the thresholds) and the loop merely called them in
// sequence. The sequence is the part that was untested, and it has a failure
// mode that is invisible from outside: asking the provider for a window *only*
// when the operator's setting is empty means a fresh install with a stale
// setting never compacts at all, and runs until the upstream returns a 400.
//
// The model choice has a similar shape. `options.model_id === 'MOCR'` is a
// sentinel meaning "ask the router", not a model named MOCR — passing it
// through produced a request for a model that does not exist, and the error
// surfaced as an upstream 400 with no hint about where the name came from.

import { inferContextWindow, compactPolicy, decideCompactTier, type CompactPolicy } from '../../context/window.js';

export interface PrepareCallDeps {
  /** The task's pinned model, if any. `'MOCR'` means "let the router choose". */
  pinnedModel?: string;
  /** The model duet planning settled on, used when nothing was pinned. */
  duetModel?: string;
  settings: { model_id: string; context_window?: number };
  /** Router. Only called when nothing was pinned. */
  chooseModel: (prompt: string, thinking: boolean, difficulty: number, signal: AbortSignal) => Promise<string>;
  /** Provider's own answer for a model's window. Absent on some providers. */
  modelContextLength?: (modelId: string, signal: AbortSignal) => Promise<number>;
  prompt: string;
  requireThinking: boolean;
  difficultyHint: number;
  signal: AbortSignal;
  /**
   * Prompt tokens the history currently occupies. Passed in rather than
   * measured here: the caller has two sources (the provider's last report, and
   * a local estimate) and only it knows which one is fresher.
   */
  usedTokens: number;
}

export interface PreparedCall {
  modelId: string;
  /** Prompt tokens the history occupies, echoed back for the call to report. */
  usedTokens: number;
  window: { tokens: number; source: string };
  thresholds: CompactPolicy;
  tier: string;
  /** True when the caller must fold the history before sending. */
  mustCompact: boolean;
}

/**
 * Decide everything about the call that does not depend on the messages.
 *
 * The returned tier is advisory: the caller resets its own token counter to 0
 * after folding, and that reset has to stay in the caller because the fold is
 * what invalidates the count.
 */
export async function prepareCall(deps: PrepareCallDeps): Promise<PreparedCall> {
  let modelId = deps.pinnedModel === 'MOCR' ? '' : deps.pinnedModel || deps.settings.model_id;
  if (!modelId && deps.duetModel) modelId = deps.duetModel;
  if (!modelId) {
    modelId = await deps.chooseModel(deps.prompt, deps.requireThinking, deps.difficultyHint, deps.signal);
  }

  // Resolve the window from the cheapest source that knows it: the operator's
  // setting, then the provider, then the model name. The provider is asked only
  // when the operator left the setting empty — that ordering is what keeps a
  // stale setting from skipping compaction entirely.
  let providerWindow = 0;
  if (!deps.settings.context_window && deps.modelContextLength) {
    providerWindow = await deps.modelContextLength(modelId, deps.signal).catch(() => 0);
  }
  const window = inferContextWindow(modelId, deps.settings.context_window || 0, providerWindow);
  const thresholds = compactPolicy(modelId);
  const tier = decideCompactTier(deps.usedTokens, window.tokens, thresholds);

  return {
    modelId,
    usedTokens: deps.usedTokens,
    window: { tokens: window.tokens, source: window.source },
    thresholds,
    tier,
    // Everything except 'none' and 'watch' means fold. `reactive` and `ceiling`
    // are the two states that already cost a failed request to discover;
    // folding at either is cheaper than sending the request that proved it.
    mustCompact: tier === 'compact' || tier === 'reactive' || tier === 'ceiling',
  };
}
