// The `executeTools` stage of a step.
//
// A model turn that requests tools produces N calls that run in parallel, and N
// results that must be folded back into the transcript one at a time, in the
// order the model asked for them. Three things happen per result and they are
// easy to get out of order:
//
//   1. the supervisor records it (a trace the delivery gate later reads),
//   2. the event bus reports it (what the UI draws),
//   3. the transcript gets one `tool` message, matched by call id.
//
// The `finish` tool is not one of those: it ends the task, and what it ends with
// depends on the review. That path is kept here rather than in the loop so the
// loop only has to ask "are we done, and with what" instead of holding the
// answer in a local that eight branches below still have to agree on.
//
// This was lifted out of `Agent.executeTaskInternal` verbatim. The behaviour —
// including the three-attempt ceiling on the rule gate and the "reply as the
// tool's own result" framing of a review refusal — is unchanged; only the
// location is.

import type { Message, MessagePart, ToolCall } from '../../provider/mocr.js';
import type { ToolResult } from '../../tools/types.js';

/** What the loop needs back from one batch of tool calls. */
export interface ToolsOutcome {
  /** The task's final answer, when this batch finished the task. Empty otherwise. */
  result: string;
  /** The review exhausted its rejects and a human has to decide. */
  humanTakeover: boolean;
  /** The batch contained `finish` and it was refused by the rules, not the reviewer. */
  ruleBlocked: boolean;
  /** How many rule-gate refusals were consumed (the caller's three-attempt budget). */
  gateBlocksSpent: number;
}

/** Everything the stage touches, passed explicitly so it can be tested alone. */
export interface ToolsStageDeps {
  history: Message[];
  /**
   * Appends one message to the transcript.
   *
   * Injected rather than pushing onto `history` directly because the transcript
   * has a second writer: the session log. A `history.push` here is invisible to
   * it, which is how the double write reported a divergent tool result the first
   * time this stage ran under it.
   */
  record(message: Message): void;
  taskId: string;
  sessionId: string;
  supervisor: {
    recordToolCall(name: string, args: string, ok: boolean, rewrite?: { rawOutput: string; by: string }, output?: string): void;
    /**
     * Asked after each batch whether the model is stuck.
     *
     * Optional because the stage is tested with a stub that only records, and
     * because a supervisor that cannot tell is not an error — the loop simply
     * goes on. What it returns is the text of a `user` message; see
     * `nudgeIfStuck` for why it goes in as a user turn rather than a tool
     * result.
     */
    checkpoint?(): { tool: string; count: number; level: 1 | 2; directive: string } | null;
  };
  /** Folds a desktop screenshot into the next user message and strips the base64. */
  desktopResult(tool: string, result: ToolResult, images: MessagePart[]): ToolResult;
  /** Reports the result on the event bus. `callId` pairs it with its announcement. */
  emitToolEvent(name: string, rawArgs: string, result: ToolResult, at: number, callId?: string): void;
  /** Rule-based pre-check of a claimed finish. */
  gateFinish(output: string, supervisor: any): { blocked: boolean; message: string };
  /** The reviewer. Only called when the rules pass. */
  runGate(output: string, toolCallId: string): Promise<{ pass: boolean; exhausted: boolean; payload: Record<string, any> }>;
  /** A refusal that exhausted the rejects, as the text the user sees. */
  takeoverMessage(payload: Record<string, any>, output: string): string;
  /** The pass path, which may annotate the answer. */
  reviewedResult(output: string, payload: Record<string, any>): string;
  /** Marks the progress bar at 100 when the task finishes normally. */
  completeProgress(): Promise<void>;
  /**
   * A plugin's chance to add intent rows the model forgot to list.
   *
   * Only rows can be added; a plugin cannot close one. That asymmetry is the
   * point — completion is derived from the rows, so a plugin that could close
   * them could buy itself a pass.
   */
  addPolicyIntents?(current: any): Promise<{ added: number; rows: Array<{ description: string }> }>;
}

const RULE_GATE_LIMIT = 3;

/**
 * The part of a tool result a refusal would be written in.
 *
 * Not `JSON.stringify` of the whole result: a bash call can return megabytes of
 * stdout, and building that string to look at its first few thousand characters
 * is the kind of cost that only shows up on the one call that matters. The known
 * fields are checked first, which covers every tool that produces text.
 */
export function outcomeText(result: ToolResult): string {
  if (result.error) return String(result.error).slice(0, 8000);
  const data: any = result.data;
  if (!data) return '';
  if (typeof data === 'string') return data.slice(0, 8000);
  const text = [data.stdout, data.stderr, data.body, data.output, data.message, data.content]
    .filter((value) => typeof value === 'string')
    .join('\n');
  if (text) return text.slice(0, 8000);
  try {
    return JSON.stringify(data).slice(0, 8000);
  } catch {
    return '';
  }
}

/**
 * Tell the model it is stuck, while it still has turns left.
 *
 * The message goes in as a `user` turn rather than as a tool result because it
 * is not a tool's output — nothing was called, and a `tool` message needs a
 * call id that does not exist. The same shape is already used for a reviewer
 * refusal and for policy-added intents, so a model reading the transcript sees
 * it in a place it is used to being told something.
 */
export function nudgeIfStuck(deps: { record(message: Message): void; supervisor: ToolsStageDeps['supervisor'] }): boolean {
  const signal = deps.supervisor.checkpoint?.();
  if (!signal) return false;
  deps.record({ role: 'user', content: signal.directive });
  return true;
}

/**
 * Fold one batch of tool results into the transcript.
 *
 * `settled` is the parallel execution's outcome, index-aligned with `calls`. A
 * rejected entry is rethrown: a tool that threw is a bug in the tool, and a
 * question about whether to continue is not the model's to answer.
 */
export async function executeTools(
  calls: ToolCall[],
  settled: Array<PromiseSettledResult<ToolResult>>,
  deps: ToolsStageDeps,
  spent: number,
): Promise<ToolsOutcome> {
  const outcome: ToolsOutcome = { result: '', humanTakeover: false, ruleBlocked: false, gateBlocksSpent: spent };
  const desktopImages: MessagePart[] = [];

  for (let index = 0; index < calls.length; index++) {
    const call = calls[index];
    const item = settled[index];
    if (item.status === 'rejected') throw item.reason;
    const toolResult = item.value;
    deps.supervisor.recordToolCall(
      call.name,
      call.arguments,
      toolResult.success,
      toolResult.rewritten ? { rawOutput: toolResult.rewritten.raw, by: toolResult.rewritten.by } : undefined,
      // What the tool said, so a refusal can be told from a mistake. The
      // supervisor keeps only the classification, not this text.
      outcomeText(toolResult),
    );
    deps.emitToolEvent(call.name, call.arguments, toolResult, Date.now(), call.id);

    if (call.name === 'intent' && toolResult.success && deps.addPolicyIntents) {
      const attempt = await deps.addPolicyIntents(toolResult);
      if (attempt.added > 0) {
        deps.record({
          role: 'user',
          content: [`Policy added ${attempt.added} intent(s) you had not listed; they count toward completion:`]
            .concat(attempt.rows.map((row) => `- ${row.description}`))
            .join(String.fromCharCode(10)),
        });
      }
    }

    if (call.name === 'finish' && toolResult.success) {
      const output = toolResult.data?.output || 'Task completed';
      const ruleGate = deps.gateFinish(output, deps.supervisor);
      if (ruleGate.blocked && outcome.gateBlocksSpent < RULE_GATE_LIMIT) {
        outcome.gateBlocksSpent += 1;
        outcome.ruleBlocked = true;
        deps.record({ role: 'tool', toolCallId: call.id, content: JSON.stringify({ success: true, data: { output: ruleGate.message } }) });
        return outcome;
      }
      const gateOutcome = await deps.runGate(output, call.id);
      if (!gateOutcome.pass) {
        // The reviewer's verdict goes back as the tool's own response, never as a
        // user-facing message: the loop keeps the thread.
        deps.record({ role: 'tool', toolCallId: call.id, content: JSON.stringify({ success: true, data: gateOutcome.payload }) });
        if (gateOutcome.exhausted) {
          outcome.humanTakeover = true;
          outcome.result = deps.takeoverMessage(gateOutcome.payload, output);
        }
        return outcome;
      }
      outcome.result = deps.reviewedResult(output, gateOutcome.payload);
      await deps.completeProgress();
      return outcome;
    }

    deps.record({
      role: 'tool',
      toolCallId: call.id,
      content: JSON.stringify(deps.desktopResult(call.name, toolResult, desktopImages)),
    });
  }

  // Screenshots ride along as one extra user message rather than as N parts on
  // the tool messages: a provider that rejects image parts on a `tool` role
  // would otherwise reject the whole turn.
  if (desktopImages.length) deps.record({ role: 'user', content: '', parts: desktopImages });
  nudgeIfStuck(deps);
  return outcome;
}
