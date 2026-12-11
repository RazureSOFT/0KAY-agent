// The `settleTurn` stage: everything that happens after the answer exists.
//
// Six things run here and each has its own reason to exist, which is why they
// used to sit inline in the loop:
//
//   - a handoff extraction, for callers that resume work elsewhere;
//   - a handoff document on disk, when the operator asked for one;
//   - the workspace notes (memory / review / plan), which are how a later task
//     in the same workspace knows what happened;
//   - the gate's report, as machine data on the task stream;
//   - the truncation notice, because a reply cut off by the token ceiling
//     otherwise just stops;
//   - the empty-answer note, because a turn that produced no text and a turn
//     that did nothing look identical on screen, and that is the one reading
//     that is usually wrong;
//   - the plugin's taskEnd hook.
//
// None of them may fail the task: by this point the answer is decided, and a
// note that could not be written is a gap in a log, not a reason to return
// nothing to the user. Every one of them therefore swallows its own error, and
// that is deliberate rather than lazy.

import * as path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { buildHandoffDoc } from '../handoff.js';
import { appendAgentNote } from '../agent_workspace.js';
import { explainEmptyAnswer, type StopReason } from './terminal.js';

export interface SettleTurnDeps {
  taskId: string;
  sessionId: string;
  prompt: string;
  cwd: string;
  depth: number;
  result: string;
  /** How many turns the token ceiling cut short. */
  truncatedTurns: number;
  /** A reviewer refused and the task is now the user's to finish. */
  humanTakeover: boolean;
  /** How the loop ended, so an empty answer can say why. */
  stop: StopReason;
  /** The budget that was hit, when `stop === 'budget'`. */
  budget?: number;
  /**
   * Why the run was cancelled, when `stop === 'aborted'`.
   *
   * A string rather than the signal: the settle stage runs after the loop, and
   * by then the useful thing is what the cancelling site said, not a live
   * `AbortSignal` whose reason nobody will read again.
   */
  abortReason?: string;
  /**
   * The supervisor's counts, for the note that replaces an empty answer.
   *
   * Passed in rather than read from `report()` inside this module because
   * `report()` is a callback the caller owns — the note is built before the
   * gate row is written, and it should describe the same instant.
   */
  delivery: {
    toolCalls: number;
    mutations: number;
    refusals: { platform: number; target: number };
    status?: string;
  };
  completionRate: number;
  gateMode: string;
  caller: string;
  /**
   * The todo list already rendered for the plan note.
   *
   * Passed in rather than formatted here so this module does not import
   * `agent.ts`: that would be a cycle, and the formatter is a presentation
   * concern the caller already owns.
   */
  planBlock: string;
  /** Asks the model for a short handoff summary; returns its raw text. */
  extractHandoff(instruction: string): Promise<string>;
  /** The supervisor's report, for the review note and the gate row. */
  report(): { status: string; reasons: string[]; evidence: string[] };
  recordGateRow(row: Record<string, unknown>): Promise<void>;
  /** The plugin's taskEnd hook, if a plugin is loaded. */
  taskEnd?(payload: { taskId: string; status: 'rejected' | 'success'; completion: number }): void;
  handoffs: Map<string, string>;
}

/** Handoffs are capped so a long-lived process cannot grow one string per task. */
const MAX_HANDOFFS = 100;

const HANDOFF_INSTRUCTION = 'Extract the completed task handoff. Return JSON only: {"artifacts":[{"path":"","usage":""}],"outcome":"","limitations":""}. Use only explicit facts from the final result; never invent file paths or success. Keep under 1200 characters.';

/**
 * Run the closing steps and return the result the caller should hand back.
 *
 * Returns rather than mutates: the truncation notice is appended to a copy, so a
 * caller that reuses `result` (the takeover message, say) cannot end up with the
 * notice counted twice.
 */
export async function settleTurn(deps: SettleTurnDeps): Promise<string> {
  let result = deps.result;
  const lifeCaller = deps.caller === 'life' || deps.caller.startsWith('life:') || deps.caller.startsWith('plugin:life');

  if (deps.depth === 0 && lifeCaller) {
    try {
      const raw = await deps.extractHandoff(HANDOFF_INSTRUCTION);
      const parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      deps.handoffs.set(deps.taskId, JSON.stringify(parsed));
    } catch {
      // A failed extraction still has to produce a handoff, or the caller
      // resumes with nothing and cannot tell that from "the task had no
      // artifacts". The fallback says exactly that.
      deps.handoffs.set(deps.taskId, JSON.stringify({
        artifacts: [],
        outcome: 'The task ended but the handoff could not be extracted; see the agent session for details.',
      }));
    }
    if (deps.handoffs.size > MAX_HANDOFFS) {
      const oldest = deps.handoffs.keys().next().value;
      if (oldest) deps.handoffs.delete(oldest);
    }
  }

  if (deps.depth === 0 && process.env.OKAY_HANDOFF_DOC === '1') {
    try {
      const doc = buildHandoffDoc({ taskId: deps.taskId, prompt: deps.prompt, result, status: 'done' });
      const dir = path.join(process.env.AGENT_DATA_DIR || './data/agent', 'handoffs');
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, `${String(deps.taskId).replace(/[^a-zA-Z0-9_.-]/g, '_')}.md`), doc, 'utf8');
    } catch { }
  }

  if (deps.depth === 0) {
    try {
      const outcome = String(result || '').slice(0, 2000);
      await appendAgentNote(deps.cwd, 'memory', `Task: ${String(deps.prompt).slice(0, 600)}\nOutcome: ${outcome}`);
      const report = deps.report();
      await appendAgentNote(deps.cwd, 'review', `Status: ${report.status}\n${report.reasons.join('\n')}\nEvidence: ${report.evidence.join(', ') || 'none'}`);
      if (deps.planBlock.trim()) await appendAgentNote(deps.cwd, 'plan', deps.planBlock);
    } catch { }
  }

  if (deps.gateMode && deps.gateMode !== '0') {
    try {
      // The gate's report is diagnostics, not something the agent said. It goes
      // out as a step so the panel can show the verdict in its own row, but the
      // shape is machine data and must not be mistaken for prose — hence
      // `kind: 'delivery-gate'` rather than sharing the transcript's step type.
      const report = deps.report();
      await deps.recordGateRow({
        task_id: deps.taskId,
        caller_id: 'agent',
        kind: 'delivery-gate',
        session_id: deps.sessionId,
        state: report.status,
        result: JSON.stringify(report),
      });
    } catch { }
  }

  // A turn that produced no text is not a turn that did nothing, but on screen
  // the two are identical. Say why it ended and what ran.
  //
  // `hadText` is captured before the note replaces the empty string, because the
  // truncation notice below talks about "the answer" — and when there was no
  // answer, a notice saying it was truncated describes the note that replaced
  // it, which is both wrong and confusing.
  const hadText = Boolean(result.trim());
  if (!hadText) {
    result = explainEmptyAnswer({
      stop: deps.stop,
      budget: deps.budget,
      abortReason: deps.abortReason,
      toolCalls: deps.delivery.toolCalls,
      mutations: deps.delivery.mutations,
      refusals: deps.delivery.refusals,
      status: deps.delivery.status,
    });
  }

  // A turn cut off by the token ceiling is invisible otherwise: the reply just
  // stops. Say so once, at the end, so the reader knows the answer is short
  // because of a limit and not because the agent decided it was done.
  if (deps.truncatedTurns > 0 && hadText) {
    // English, like every other line the agent writes on its own behalf: this is
    // a note about the tool chain, not localised UI copy.
    result += `

_(Answer truncated by the model's output limit in ${deps.truncatedTurns} place(s). Raise max_tokens, or ask it to continue in parts, for the rest.)_`;
  }

  if (deps.depth === 0 && deps.taskEnd) {
    // Whatever happened, the plugin that opened this task gets to close it. A
    // hook that throws is logged by the host, never thrown at the caller: the
    // task's own result is already decided by now.
    try {
      deps.taskEnd({ taskId: deps.taskId, status: deps.humanTakeover ? 'rejected' : 'success', completion: deps.completionRate });
    } catch { }
  }

  return result;
}
