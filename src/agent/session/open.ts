// The session log: open it, record the statement, and resume if asked.
//
// This was the top of a 624-line method, and it is the part with the most
// ordering constraints and the fewest type annotations to protect it:
//
//   - the log must exist before anything is recorded, but the first user message
//     was built before the log did (the log needs the context, the context needs
//     the message). Recording it afterwards is what keeps the log from starting
//     one message late — the first divergence the double write ever reported.
//   - a resume must clear the log, replay the file, *then* re-record this task's
//     statement. Reversing those two duplicates the statement.
//   - the array is spliced, never reassigned: `ContextLedger`, every
//     `recordMessage` call site and `assembleRequest` all hold that reference.
//
// Kept as its own function so the three rules above are stated once, next to the
// code that depends on them.

import type { AgentContext } from '../agent.js'
import type { Message } from '../../provider/mocr.js'
import { ShadowLog, recordMessage } from '../session/session.js'
import { replaySession } from '../session/persist.js'

export interface SessionOpenDeps {
  context: AgentContext
  /** Used for the session file name when the session id is empty. */
  taskId: string
  /** Read at call time so a test can toggle it without a restart. */
  env?: NodeJS.ProcessEnv
  warn?: (message: string) => void
}

/**
 * Attach a log to the context and, if resuming, replace its history.
 *
 * Off by default: a resume changes what the model is shown, which is not a
 * change to make silently on every task. `OKAY_SESSION_RESUME=1` opts in, and a
 * missing file is a first run that leaves the array alone.
 */
export async function openSession(deps: SessionOpenDeps): Promise<ShadowLog> {
  const { context, taskId } = deps
  const env = deps.env ?? process.env
  const warn = deps.warn ?? ((message: string) => console.warn(message))

  const log = new ShadowLog()
  context.log = log

  // The statement this task was given, before a resume can replace the array.
  // Captured by value here because the splice below rewrites `history` in place.
  for (const message of context.history) {
    if (message.role === 'user') log.user(String(message.content ?? ''), message.parts)
  }

  const key = context.sessionId || taskId
  if (env.OKAY_SESSION_RESUME !== '1' || !key) return log

  try {
    const replayed = await replaySession(key)
    // The reader counts unreadable lines so a resume can tell "a short session"
    // from "half the transcript was dropped" — and then nothing read the count.
    // A resume that quietly loses context is the failure this log exists to make
    // visible: the model redoes work it already did, and the side effects of that
    // work happen twice.
    //
    // A warning rather than a refusal, for the same reason the catch below does
    // not refuse: the common case is one truncated final line from a crash, and
    // refusing to start over it costs more than it saves. The count is reported
    // so a human can tell which case they are in.
    if (replayed.skipped > 0) {
      warn(`[Agent] session ${key}: ${replayed.skipped} recorded line(s) could not be read and were dropped; the resumed context is shorter than the session that was written.`);
    }
    if (!replayed.events.length) return log
    // The statement recorded above was written before the log knew about the
    // file. Start over from the recorded events and re-record the statement, so
    // the log holds each message exactly once, in the order the model sees them.
    const statement: Message[] = [...context.history]
    log.clear()
    for (const event of replayed.events) log.log.append(event)
    for (const message of statement) recordMessage(context.history, log, message)
    const resumed = log.log.messages()
    // Replace in place: every reference taken earlier still points at the array
    // the loop reads.
    context.history.splice(0, context.history.length, ...resumed)
  } catch (error: any) {
    // A session that cannot be resumed is a session that starts over. Losing
    // context is bad; refusing to run is worse.
    warn(`[Agent] session resume failed for ${key}: ${error?.message || error}`)
  }
  return log
}
