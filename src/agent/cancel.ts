// Who stopped this run.
//
// Every cancellation reaches the loop the same way: an abort, which surfaces as
// an error whose only content is "aborted". A crash, a timeout, an operator
// pressing stop and a task being deleted are then indistinguishable — and the
// note a reader gets after an empty turn says "it was cancelled" and stops
// there, which answers nothing.
//
// The reason is already known at the site that cancels: that is the one place
// that knows why. So the cause is attached there, carried on the signal, and
// read back where the explanation is written.
//
// Two rules, both learned from what the alternative costs:
//   - a cause is an Error. Several call sites fall back to `new Error('aborted')`
//     when `signal.reason` is not an Error, so a plain object would replace a
//     useful message with a generic one.
//   - a missing cause is reported as missing, not guessed. "Cancelled with no
//     reason attached" is a fact about the code, and naming a plausible cause
//     would hide the site that forgot to say.

export type CancelCode =
  | 'task_cancelled'
  | 'task_paused'
  | 'task_deleted'
  | 'subagent_cancelled'
  | 'goal_met'
  | 'shutdown'
  | 'unknown'

export interface CancelInfo {
  code: CancelCode
  /** One clause, for a sentence that already says "cancelled". */
  short: string
  /** A sentence that can stand on its own, for the trace and the empty-answer note. */
  text: string
}

const CAUSES: Record<CancelCode, Omit<CancelInfo, 'code'>> = {
  task_cancelled: {
    short: 'the task was cancelled',
    text: 'The task was cancelled. Work already recorded is kept; nothing already done was undone.',
  },
  task_paused: {
    short: 'the task was paused',
    text: 'The task was paused. The direction returns to the frontier and runs again from its start when the task resumes.',
  },
  task_deleted: {
    short: 'the task was deleted',
    text: 'The task was deleted, so this run and its result are no longer used.',
  },
  subagent_cancelled: {
    short: 'the parent cancelled this run',
    text: 'The parent agent cancelled this sub-agent. Its partial output is discarded; the parent decides what to do next.',
  },
  goal_met: {
    short: 'the goal was met',
    text: 'The goal was proved and the workers still running were stopped. They are recorded as stopped, not as failures.',
  },
  shutdown: {
    short: 'the process is shutting down',
    text: 'The agent process is restarting or closing. Running work was cancelled; resume the task to continue.',
  },
  unknown: {
    short: 'the run was cancelled',
    text: 'The run was cancelled, and the site that cancelled it attached no reason.',
  },
}

/** A cancellation that says why. Thrown and carried as the abort reason. */
export class CancelCause extends Error {
  readonly code: CancelCode
  readonly short: string
  constructor(code: CancelCode) {
    super(CAUSES[code].text)
    this.name = 'CancelCause'
    this.code = code
    this.short = CAUSES[code].short
  }
}

/** The cause to attach at a cancellation site. */
export function cancelCause(code: CancelCode): CancelCause {
  return new CancelCause(code)
}

/**
 * Why this signal was aborted, or `undefined` if it was not.
 *
 * Accepts an error as well, because the settle stage usually holds the error the
 * abort produced rather than the signal itself.
 */
export function describeCancel(source: AbortSignal | unknown): CancelInfo | undefined {
  if (source && typeof source === 'object' && 'aborted' in source) {
    const signal = source as AbortSignal
    if (!signal.aborted) return undefined
    return fromReason(signal.reason)
  }
  if (source instanceof Error) return fromReason(source)
  return undefined
}

function fromReason(reason: unknown): CancelInfo {
  if (reason instanceof CancelCause) {
    return { code: reason.code, short: reason.short, text: reason.message }
  }
  // `AbortController.abort()` with no argument produces a DOMException whose
  // message is the runtime's own ("This operation was aborted"). That is not a
  // statement about this cancellation, and repeating it would read as if the
  // site had said something — so a bare abort is reported as unnamed.
  if (reason instanceof Error && reason.message && reason.name !== 'AbortError') {
    // A cancellation that named no code is still a cancellation with a message.
    // Reporting the message keeps whatever the site did say, and the `unknown`
    // code is what tells the reader the site has not adopted a named cause yet.
    return { code: 'unknown', short: CAUSES.unknown.short, text: reason.message }
  }
  return { code: 'unknown', short: CAUSES.unknown.short, text: CAUSES.unknown.text }
}
