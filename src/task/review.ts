// What the person approving a call is shown, and what they are not.
//
// An approval prompt is a decision made under time pressure, so the useful
// thing to put in front of the approver is the request they made that led here:
// "clean up the build output" turns `bash: rm -rf build/` from a judgement call
// into an obvious yes, and its absence turns an obvious yes into a guess.
//
// The constraint is where that context may come from. Only the human's own
// message is admissible, and only when the caller binds it explicitly. Two
// other sources are available and both are traps:
//
//   * **The model's narration.** A model that can write into the approval
//     dialog can lobby for its own approval — it only has to phrase the call as
//     the thing the user already wanted. The approver then reads the model's
//     account of the request and believes it is the request.
//
//   * **The transcript.** It is the easiest thing to hand over and it contains
//     the system prompt, the operator's rules and every previous tool result.
//     The approver would be reading the machine's instructions and mistaking
//     them for their own intent.
//
// So a sub-agent's prompt is not background: at depth > 0 it was written by the
// parent model, not by a person. Provenance is a fact about where the text came
// from, and it cannot be recovered by reading the text — which is why it is
// passed in rather than inferred.
//
// The other half of the contract is fidelity. What the approver is shown has to
// be what will run. A rendering that silently drops an argument is an approval
// for a different call, so a value that cannot be rendered faithfully is a
// refusal to ask rather than a prompt with a hole in it.

/** Bumped when the shape changes, so a stale approver can tell. */
export const REVIEW_VERSION = 1;

/** Long enough for a paragraph of intent, short enough to read in a dialog. */
const BACKGROUND_LIMIT = 4000;

/** Where admissible background can come from. Only one value qualifies today. */
export type BackgroundSource = 'user_message';

export interface ReviewBackground {
  source: BackgroundSource;
  text: string;
  /** True when the text was cut to fit; the approver should know it is partial. */
  truncated?: boolean;
}

/** The call, as the approver sees it. History and correlation belong elsewhere. */
export interface ReviewInput {
  version: number;
  working_directory?: string;
  background?: ReviewBackground;
  tool_name: string;
  /** Serialised, because the approver must see the exact text that was checked. */
  arguments_json: string;
}

/**
 * Cut prose to a limit without producing a broken last character.
 *
 * Backs off to the last whitespace when one is close to the limit, so the
 * approver is not left reading half a word, and never leaves a lone high
 * surrogate behind — a truncated emoji renders as a replacement character and
 * makes the dialog look corrupted.
 */
export function clipText(text: string, limit = BACKGROUND_LIMIT): { text: string; truncated: boolean } {
  const source = String(text ?? '');
  if (source.length <= limit) return { text: source, truncated: false };
  let cut = source.slice(0, limit);
  const space = cut.search(/\s\S*$/);
  if (space > limit - 200) cut = cut.slice(0, space);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut.trimEnd(), truncated: true };
}

/**
 * The background for a call, when there is a human behind the prompt.
 *
 * `depth` is the caller's own knowledge of who wrote the prompt: 0 means it
 * arrived from the user, anything deeper means a model wrote it. Returning
 * undefined for the deeper case is the whole point — a generated summary is not
 * a request, however much it reads like one.
 */
export function backgroundFromPrompt(prompt: string, depth: number): ReviewBackground | undefined {
  if (depth > 0) return undefined;
  const text = String(prompt ?? '').trim();
  if (!text) return undefined;
  const clipped = clipText(text);
  return {
    source: 'user_message',
    text: clipped.text,
    ...(clipped.truncated ? { truncated: true } : {}),
  };
}

/**
 * Why these arguments cannot be shown faithfully, or null.
 *
 * `JSON.stringify` drops function and symbol values and turns `undefined` into
 * nothing, so a tool that reads `args.handler` would run with something the
 * approver never saw. That is rare and it is still an approval for a call that
 * was not described, so it is refused rather than hidden.
 */
export function unfaithfulPath(value: unknown, path = 'arguments', seen = new Set<unknown>(), depth = 0): string | null {
  if (depth > 24) return `${path} (nested too deeply to render)`;
  if (value === null) return null;
  const kind = typeof value;
  if (kind === 'function') return `${path} (a function)`;
  if (kind === 'symbol') return `${path} (a symbol)`;
  if (kind === 'bigint') return `${path} (a bigint)`;
  if (kind === 'undefined') return `${path} (undefined)`;
  if (kind !== 'object') return null;
  if (seen.has(value)) return `${path} (circular)`;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const problem = unfaithfulPath(value[i], `${path}[${i}]`, seen, depth + 1);
      if (problem) return problem;
    }
    return null;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const problem = unfaithfulPath(nested, `${path}.${key}`, seen, depth + 1);
    if (problem) return problem;
  }
  return null;
}

/**
 * Build the approver's view of a call.
 *
 * Throws when the arguments cannot be rendered faithfully, because the caller
 * must then refuse rather than ask a question that misdescribes what it is
 * asking about.
 */
export function buildReviewInput(input: {
  tool: string;
  args: Record<string, unknown>;
  cwd?: string;
  background?: ReviewBackground;
}): ReviewInput {
  const problem = unfaithfulPath(input.args ?? {});
  if (problem) {
    throw new Error(`this call cannot be shown to an approver faithfully: ${problem}`);
  }
  const review: ReviewInput = {
    version: REVIEW_VERSION,
    tool_name: String(input.tool || ''),
    arguments_json: JSON.stringify(input.args ?? {}),
  };
  const cwd = String(input.cwd || '').trim();
  if (cwd) review.working_directory = cwd;
  // Re-checked here rather than trusted from the caller: an empty or foreign
  // source would put a blank panel where a request should be, and the approver
  // would read the absence as "the user said nothing about this".
  if (input.background && input.background.source === 'user_message' && input.background.text.trim()) {
    review.background = {
      source: 'user_message',
      text: input.background.text.trim(),
      ...(input.background.truncated ? { truncated: true } : {}),
    };
  }
  return review;
}
