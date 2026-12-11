// What a run actually did, taken from the run instead of from its own account.
//
// A caller that wants a trace of a sub-agent has one honest source and one
// convenient one. The convenient source is the model: ask it to end with a JSON
// list of the tools it called, and it usually will. The honest source is the
// event bus, which already carries every tool call and its result, because the
// loop emits them for the UI.
//
// The difference matters where the trace is load-bearing. A planner deciding
// whether to re-dispatch an intent reads the trace to see what was tried and how
// it went; a trace that depends on the model remembering to write one is empty
// exactly when the model was too busy, or too truncated, or too confused to
// summarise — which is the run most worth reading. So this module builds the
// steps from the events and lets the echo be the fallback rather than the record.
//
// Two details make the output usable as a trace:
//   - a call with no result is still a step. A run that was cancelled mid-probe
//     did probe; dropping the entry would report that nothing happened.
//   - the text is reduced to one line. The trace is a list of steps, and a
//     multi-line body inside it turns the list into a wall.

import { agentEvents, type AgentEvent } from '../events.js';
import type { ObservedStep } from '../../tools/types.js';

interface Entry extends ObservedStep {
  /** False while the call is still in flight, or if the run ended before it returned. */
  settled: boolean;
}

export interface StepObserver {
  /** The steps so far, in the order the run performed them. */
  steps(): ObservedStep[];
  /** Stop listening. Unfinished calls are reported as unfinished, not dropped. */
  stop(): void;
}

/** One line, capped. A newline inside a trace row breaks the list it belongs to. */
function firstLine(value: unknown, max = 200): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Collect the steps of one run.
 *
 * `taskId` is the run's own id, which is what makes this safe with several
 * workers running at once: a sub-agent's id is unique per spawn, so two parallel
 * workers never see each other's steps.
 */
export function observeSteps(taskId: string): StepObserver {
  const entries: Entry[] = [];
  /** callId → index in `entries`, so a result fills its own call rather than appending. */
  const open = new Map<string, number>();

  const take = (event: AgentEvent): void => {
    if (event.taskId !== taskId) return;
    const callId = String(event.data?.callId || '');
    if (event.type === 'tool.called') {
      const index = entries.length;
      entries.push({
        tool: String(event.data?.tool || 'tool'),
        action: firstLine(event.data?.args),
        detail: '',
        ok: true,
        settled: false,
      });
      if (callId) open.set(callId, index);
      return;
    }
    if (event.type === 'tool.result') {
      const detail = firstLine(event.data?.summary);
      const ok = event.data?.ok !== false;
      const index = callId ? open.get(callId) : undefined;
      if (index !== undefined) {
        entries[index] = { ...entries[index], detail, ok, settled: true };
        open.delete(callId);
        return;
      }
      // No matching call: a tool that ran without announcing itself (the direct
      // path dispatches without going through the loop). Its result is still a
      // step, and losing it because the pair is incomplete would be worse.
      entries.push({ tool: String(event.data?.tool || 'tool'), action: firstLine(event.data?.args), detail, ok, settled: true });
    }
  };

  const off = agentEvents.on(take);

  return {
    steps(): ObservedStep[] {
      return entries.map((entry) => ({
        tool: entry.tool,
        action: entry.action,
        // An unfinished call is reported as exactly that. "ok" would be a claim
        // nobody made, and an empty detail would read as a call that returned
        // nothing rather than one that never came back.
        detail: entry.settled ? entry.detail : 'no result: the run ended while this call was in flight',
        ok: entry.settled ? entry.ok : false,
      }));
    },
    stop(): void {
      off();
    },
  };
}
