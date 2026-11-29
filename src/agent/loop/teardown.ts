// What has to happen when a task ends, whether it succeeded or threw.
//
// This is the `finally` half of `executeTaskInternal`, and it is its own module
// because three of the four things in it are easy to get subtly wrong:
//
//   - **The session log is appended, never rewritten.** It is written while the
//     task runs and the file is what a resume reads, so rewriting it at the end
//     would discard everything a crash left behind.
//   - **A write failure is swallowed.** Losing telemetry is not a reason to fail
//     a task that already produced an answer, so the error is logged and the
//     task's own outcome stands.
//   - **Undelivered steering is reported, not dropped.** Text the user typed
//     while the agent was finishing has nowhere to go — the loop has ended — but
//     the browser has a chip for it that would otherwise sit there forever. Each
//     dropped entry is named on the task stream so the UI can clear it and show
//     the user that their message was seen and not answered.
//
// The two map deletions are the task's lifetime boundaries: `taskGates` holds
// the executor the intent ledger routes `intent_edit` to, and `ungatedTasks` is
// how a later call knows the mode without re-reading settings.

import { appendEvent } from '../session/persist.js';
import type { AgentContext } from '../agent.js';

export interface CloseTaskDeps {
  taskId: string;
  /** The session the log is filed under; falls back to the task id. */
  sessionId: string;
  /** `context.options`, read for the session id the panel was showing. */
  options: Record<string, string>;
  /** The context the task produced, if it got far enough to have one. */
  logged?: AgentContext;
  /** Drops the task's gate and its `ungated` marker. */
  forget(): void;
  /** Closes the interjection queue; returns what was never delivered. */
  closeSteering(): Array<{ text: string }>;
  /** Reports the undelivered text on the task stream. */
  reportDropped(dropped: string[]): void;
  warn(message: string): void;
}

export async function closeTask(deps: CloseTaskDeps): Promise<void> {
  deps.forget();

  if (deps.logged?.log?.on) {
    try {
      for (const event of deps.logged.log.log.all()) await appendEvent(deps.sessionId || deps.taskId, event);
    } catch (error: any) {
      deps.warn(`[Agent] session log write failed for ${deps.taskId}: ${error?.message || error}`);
    }
  }

  const dropped = deps.closeSteering();
  if (dropped.length) deps.reportDropped(dropped.map((entry) => entry.text));
}
