// Consuming one model turn.
//
// This was the inside of the `for await` in the loop body: eleven statements
// that mixed three unrelated jobs — accumulating the answer, recording usage,
// and deciding whether a `finishReason` is a truncation or a failure. Reading it
// meant tracking which of `fullResponse`, `finalText` and `fullReasoning` was
// authoritative at each line, and the answer differed by branch.
//
// The distinction that actually matters, stated once:
//
//   `chunk.text` is the answer the provider settled on. The accumulated
//   `chunk.chunk` strings are a *stream* of fragments, and the settle-time
//   `text` overwrites them when it arrives. A turn that was truncated mid
//   sentence has no `text`, so the fragments are the answer — which is why a
//   length stop keeps them instead of discarding the reasoning.
//
// The other rule is about where usage is reported. It has to happen at the
// `done` chunk, not after the loop: the provider reports prompt and completion
// counts together with the final chunk, and a stream consumed in several passes
// would otherwise count one turn more than once.

import type { GenerateRequest, GenerateResponse, ToolCall } from '../../provider/mocr.js';

/** What one model turn produced, before anything is written to history. */
export interface StreamedTurn {
  /** `chunk.text` when the provider settled, otherwise the accumulated fragments. */
  text: string;
  /** Reasoning, verbatim. Kept so a later assistant message can carry it. */
  reasoning: string;
  /** Empty when the turn answered in prose. */
  toolCalls: ToolCall[];
  /** `FINISH_REASON_LENGTH` means truncated, not failed. */
  finishReason?: string;
}

/** Token counts for one request, in the shape Core's usage endpoint expects. */
export interface StreamUsage {
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
}

export interface StreamStageDeps {
  /** Already-assembled request. Nothing here decides what to send. */
  request: GenerateRequest;
  /** Positioned so the caller keeps its vision-fallback wrapper, not so this can swap models. */
  generate: (request: GenerateRequest) => AsyncIterable<GenerateResponse>;
  /** Called once, at the `done` chunk. */
  reportUsage: (usage: StreamUsage & { model: string; taskId: string; sessionId: string; requestId: string }) => void;
  model: string;
  taskId: string;
  sessionId: string;
  /** Per-turn id for the usage row. Injected so tests get a fixed value. */
  requestId: () => string;
  /** Observes usage as it arrives, for the caller's running totals. */
  onUsage?: (usage: StreamUsage) => void;
}

/**
 * Drain one model turn.
 *
 * Errors propagate. An `ERROR` or `CONTENT_FILTER` stop is thrown here rather
 * than returned, because neither produces an answer — returning would let the
 * loop treat a refused turn as an empty one and ask again.
 */
export async function streamAssistant(deps: StreamStageDeps): Promise<StreamedTurn> {
  let text = '';
  let reasoning = '';
  let settled = '';
  let finishReason: string | undefined;
  let toolCalls: ToolCall[] = [];
  /** The last non-zero usage the stream reported, carried to the done chunk. */
  let running: StreamUsage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };

  const report = (usage: StreamUsage): void => {
    deps.reportUsage({
      ...usage,
      model: deps.model,
      taskId: deps.taskId,
      sessionId: deps.sessionId,
      requestId: `${deps.taskId || ''}:${deps.requestId()}`,
    });
  };

  try {
    for await (const chunk of deps.generate(deps.request)) {
      if (chunk.chunk) text += chunk.chunk;
      if (chunk.thinkingContent) reasoning += chunk.thinkingContent;
      if (chunk.usage) {
        // A provider that reports zero prompt tokens is not reporting usage at
        // all; treating that as a real count would reset the compaction budget.
        const seen: StreamUsage = {
          promptTokens: Number(chunk.usage.promptTokens) || 0,
          cachedTokens: Number(chunk.usage.cachedTokens || 0),
          completionTokens: Number(chunk.usage.completionTokens || 0),
        };
        if (seen.promptTokens > 0) {
          running = seen;
          deps.onUsage?.(running);
        }
      }
      if (!chunk.done) continue;

      // The turn's usage is complete at this point: the provider reports prompt
      // and completion counts together with the final chunk. The merge below is
      // deliberately not "trust the done chunk": an upstream that reports usage
      // on an earlier chunk and omits it at the end would otherwise be recorded
      // as a zero-token turn, which is a cost that never appears in any chart.
      const usage: StreamUsage = {
        promptTokens: running.promptTokens,
        completionTokens: running.completionTokens || (chunk.usage ? Number(chunk.usage.completionTokens || 0) : 0),
        cachedTokens: chunk.usage ? Number(chunk.usage.cachedTokens || running.cachedTokens) : running.cachedTokens,
      };
      report(usage);

      finishReason = chunk.finishReason;
      // A length stop is a truncated answer, not a failed one. Throwing here
      // ended the task with the reasoning block frozen mid-sentence, which is
      // what "思维链卡住" looks like from the outside.
      if (finishReason === 'FINISH_REASON_ERROR' || finishReason === 'FINISH_REASON_CONTENT_FILTER') {
        throw new Error(`Model generation stopped: ${finishReason}`);
      }
      if (chunk.text) settled = chunk.text;
      toolCalls = chunk.toolCalls || [];
      break;
    }
  } catch (error) {
    // A turn that died mid-stream still spent what the provider already billed:
    // the prompt is charged when the request is accepted, and a partial
    // completion when it was cut off. Reporting nothing leaves the failing turn
    // looking free in the cost chart, which is the one reading that is
    // certainly wrong — and it is the reading a user consults exactly when
    // something went wrong. The last count the stream admitted to is what gets
    // reported; if it never admitted one, there is nothing to report.
    if (running.promptTokens > 0) report(running);
    throw error;
  }

  return { text: settled || text, reasoning, toolCalls, finishReason };
}
