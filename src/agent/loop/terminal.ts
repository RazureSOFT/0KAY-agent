// Why a turn stopped, and what to say when it stopped without an answer.
//
// The loop has two ways to end and they used to look identical to the reader: it
// either produced an answer, or it produced an empty string. The second case is
// not rare — a model that calls `finish` with nothing, a turn that spends its
// budget on tool calls and never gets to write prose, a run that is cancelled
// mid-flight — and an empty string tells the user none of it. What is left on
// screen is a blank turn, which reads as "the agent did nothing", and that is
// the one interpretation that is usually wrong.
//
// So a turn that ends without text says why. It must not overstate: the note
// reports counts and refusals and points at the trace, and it never claims the
// work succeeded. A run that was cancelled after twelve tool calls may have
// changed files, and the person reading needs to know to look.

/** How a turn ended. `finished` and `no_answer` are the model's own choice. */
export type StopReason =
  | 'finished'
  | 'no_answer'
  | 'budget'
  | 'ceiling'
  | 'overflow'
  | 'aborted';

/**
 * What the model is told when its step budget runs out.
 *
 * Two jobs, in this order: stop probing, then make the work survive. The order
 * matters — a settlement that opens with "summarise" produces a summary of work
 * that was never recorded, and the summary is the part nobody can act on later.
 *
 * It is backed by a real gate rather than being advice: `authorizeToolCall`
 * refuses anything outside the bookkeeping set while this round runs. A prompt
 * that says "do not run commands" and a loop that still runs them is the kind
 * of contract this codebase treats as a suggestion, and it would be one.
 */
export const SETTLEMENT_DIRECTIVE = `# Step budget spent — settle now

Your step budget for this turn is spent. Do not start new probing. Commands, scans, HTTP requests, browser actions and file edits are refused from here on, and retrying them in another form will be refused the same way.

Spend what is left on making the work survive:

- Write back what you found but have not recorded: \`record_fact\` for conclusions, \`report_finding\` for confirmed vulnerabilities, \`insert_assets\` for discovered assets, \`add_intent\` for work that still needs doing.
- Then reply with ONE plain sentence describing what you did and what you found. That sentence becomes this turn's answer.

If there was nothing worth recording, say exactly that in the one sentence. An honest "no results" is worth more than a summary that implies progress.`;

export interface EmptyAnswerFacts {
  stop: StopReason;
  /** Tool calls the supervisor saw this turn. */
  toolCalls: number;
  /** Calls that changed something on disk. */
  mutations: number;
  /** Refusals, split by who refused — the advice differs, so the count must too. */
  refusals: { platform: number; target: number };
  /** The step budget, when `stop === 'budget'`. */
  budget?: number;
  /** The supervisor's verdict, when it formed one. */
  status?: string;
  /** Why the run was cancelled, when `stop === 'aborted'`. */
  abortReason?: string;
  /** A one-line cause for `ceiling` / `overflow`. */
  detail?: string;
}

function why(facts: EmptyAnswerFacts): string {
  switch (facts.stop) {
    case 'budget':
      return `It reached its step budget of ${facts.budget ?? 0} and the settlement round produced no text either.`;
    case 'ceiling':
      return `It hit the loop's iteration ceiling${facts.detail ? ` (${facts.detail})` : ''}, which is a bug rather than a budget.`;
    case 'overflow':
      return `The context could not be brought under the limit after repeated folds${facts.detail ? ` (${facts.detail})` : ''}.`;
    case 'aborted':
      return `It was cancelled${facts.abortReason ? `: ${facts.abortReason}` : ''}.`;
    case 'no_answer':
      return 'It ended without writing a summary.';
    case 'finished':
    default:
      return 'It ended without writing a summary.';
  }
}

/**
 * The note that replaces an empty answer.
 *
 * Deliberately short and factual. The one thing it insists on is the last
 * sentence: a turn that ran tools and wrote nothing is not a turn that did
 * nothing, and the difference is invisible unless somebody says so.
 */
export function explainEmptyAnswer(facts: EmptyAnswerFacts): string {
  const parts: string[] = [why(facts)];

  if (facts.toolCalls > 0) {
    parts.push(`${facts.toolCalls} tool call${facts.toolCalls === 1 ? '' : 's'} ran${facts.mutations > 0 ? `, ${facts.mutations} of which changed files` : ', none of which changed a file'}.`);
  } else {
    parts.push('No tool call was made.');
  }

  // Split rather than summed: "refused by 0KAY" and "refused by the target" lead
  // to opposite next steps, and a single total hides which one happened.
  if (facts.refusals.platform > 0) {
    parts.push(`${facts.refusals.platform} call${facts.refusals.platform === 1 ? ' was' : 's were'} refused by 0KAY itself — retrying those in another form will be refused the same way.`);
  }
  if (facts.refusals.target > 0) {
    parts.push(`${facts.refusals.target} call${facts.refusals.target === 1 ? ' was' : 's were'} refused by the target, which is a result rather than an obstacle.`);
  }
  if (facts.status) parts.push(`Delivery verdict: ${facts.status}.`);

  return `_(No answer text. ${parts.join(' ')} What actually ran is in the trace above — read it before assuming the turn did nothing.)_`;
}
