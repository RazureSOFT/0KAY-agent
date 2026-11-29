// Folding the history: the one operation that rewrites the transcript.
//
// Three rules are load-bearing, and each one was a bug before it was a rule:
//
//   1. **The tail is kept verbatim**, capped by *size* as well as by count. A
//      handful of messages can carry a huge tool output, and keeping them would
//      leave the history over the limit the fold was called to fix.
//   2. **Chunks are folded in order, each summarised against the running
//      summary.** A fold has to fit in one request: with a 128k window the tier
//      fired near 110k tokens, which a single call could just about swallow — a
//      1M window moves the trigger to ~900k, and one request carrying that
//      transcript exceeds the model input limit. Compaction then failed exactly
//      when it was needed, and failed again on every retry.
//   3. **The array is spliced, not reassigned.** `history` is captured by the
//      ledger, by every `recordMessage` site and by the request assembler; a
//      reassignment orphans every one of them. The projection is what a resumed
//      session reads, this array is what the current turn reads, and they have
//      to be the same object.
//
// The summary recorded in the log is the one *without* the todo block suffix.
// The todo list changes every step, and a summary that embeds it would make
// `existingSummary` — which parses the marker back out — return the list as part
// of the summary on the next fold.

import type { Message } from '../../provider/mocr.js'

/** Tokens of transcript one fold call may carry. */
export const COMPACT_CHUNK_TOKENS = 60_000

/**
 * The summarisation contract.
 *
 * The sections are fixed and every one is kept even when empty: a summary that
 * drops a section silently drops the facts in it, and the next turn has no way
 * to know they existed.
 */
export const COMPACTION_SCHEMA_PROMPT =
  'Compress this execution transcript into a faithful, structured working summary so the run can continue after the raw history is dropped. Use EXACTLY these Markdown sections, in this order, and keep every section:\n' +
  '## Objective\n## Important Details\n## Work State\n## Next Move\n## Relevant Files\n' +
  'Objective: the current goal and what done means. Important Details: durable facts, decisions, constraints, file paths, IDs, tool results and errors, user answers, acceptance criteria, and questions already answered (never secrets). Work State: grouped as Completed / Active / Blocked, reporting only observed results and never inventing success. Next Move: the concrete immediate next step(s). Relevant Files: file_path:line references needed to continue. If a section has nothing, write none. Carry prior facts forward. Start directly with ## Objective; no preamble or restated instructions. Be terse and factual, no process narration. Do not execute tools. Keep under 4000 words.'

/** The marker a summary carries, so the next fold can find and merge into it. */
export const SUMMARY_MARKER = '[context summary]'

/**
 * The summary a previous fold left in the transcript, or empty.
 *
 * Merging into it is what keeps a long session's early decisions: re-summarising
 * from scratch loses them, because the messages that stated them are gone.
 */
export function existingSummary(history: Message[]): string {
  for (const message of history) {
    // Only an assistant message can carry a summary, and only the first one
    // does: a later fold's summary already contains the earlier one, merged in.
    if (message.role !== 'assistant' || typeof message.content !== 'string') continue
    if (message.content.startsWith(SUMMARY_MARKER)) {
      return message.content.slice(SUMMARY_MARKER.length).trim()
    }
  }
  return ''
}

export interface CompactPlan {
  /** Message index the verbatim tail starts at. */
  cut: number
  /** Messages about to be folded away. */
  folded: Message[]
  /** Verbatim tail, kept so the model still sees the call it was in the middle of. */
  tail: Message[]
}

/**
 * Decide what this fold keeps, or `null` when there is nothing worth folding.
 *
 * Split from the summarisation so the boundary is testable without a provider:
 * an off-by-one here is invisible from the outside and produces a summary about
 * the wrong messages.
 */
export function planFold(history: Message[], estimate: (messages: Message[]) => number): CompactPlan | null {
  if (history.length <= 3) return null
  // The tail is capped by message count *and* by size. Count alone assumes
  // messages are comparable, and a handful of tool results are not: keeping six
  // of them can leave the history over the limit the fold was called to fix.
  const maxTailMessages = Math.max(2, Math.min(6, Math.round(history.length * 0.2)))
  const tailBudget = Math.floor(COMPACT_CHUNK_TOKENS / 4)
  let keepTail = 0
  let tailTokens = 0
  while (keepTail < maxTailMessages && keepTail < history.length - 1) {
    const tokens = estimate([history[history.length - 1 - keepTail]])
    if (keepTail >= 2 && tailTokens + tokens > tailBudget) break
    tailTokens += tokens
    keepTail += 1
  }
  keepTail = Math.max(2, keepTail)
  const cut = Math.max(1, history.length - keepTail)
  const folded = history.slice(1, cut)
  if (folded.length === 0) return null
  return { cut, folded, tail: history.slice(cut) }
}

/**
 * Render a chunk of the transcript and split it into fold-sized pieces.
 *
 * One tool result can be larger than the whole budget (a big file read, a long
 * command output). Sending it as-is is the overflow this split exists to avoid,
 * so its text is clipped: the file path and the shape of the output survive,
 * which is what the summary has to record.
 */
export function prepareChunks(
  folded: Message[],
  estimate: (messages: Message[]) => number,
  plan: (tokens: number[], budget: number) => number[][],
): Message[][] {
  const messageTokens = folded.map((message) => estimate([message]))
  const clipChars = Math.max(200, Math.floor(COMPACT_CHUNK_TOKENS * 3.2))
  const prepared = folded.map((message, index) => {
    if (messageTokens[index] > COMPACT_CHUNK_TOKENS && typeof message.content === 'string') {
      const omitted = messageTokens[index] - COMPACT_CHUNK_TOKENS
      return {
        ...message,
        content: `${message.content.slice(0, clipChars)}\n...[truncated for compaction: ~${omitted} tokens omitted]`,
      }
    }
    return message
  })
  const preparedTokens = prepared.map((_, index) => Math.min(messageTokens[index], COMPACT_CHUNK_TOKENS))
  return plan(preparedTokens, COMPACT_CHUNK_TOKENS).map((indexes) => indexes.map((index) => prepared[index]))
}

/** One chunk's prompt, merging into the running summary when there is one. */
export function chunkPrompt(transcript: string, summary: string): string {
  if (!summary) return `${COMPACTION_SCHEMA_PROMPT}\n\nMESSAGES:\n${transcript}`
  return `${COMPACTION_SCHEMA_PROMPT}

An earlier summary of this session already exists. Preserve every fact it states (decisions, file paths, commands, errors, open todos) and merge the new messages into it. Do not drop detail to make room.

EARLIER SUMMARY:
${summary}

NEW MESSAGES:
${transcript}`
}

/** A chunk as a request. Images are counted, not carried: base64 in a summary is waste. */
export function renderChunk(messages: Message[]): string {
  return JSON.stringify(messages.map(({ parts, ...rest }) => parts?.length
    ? { ...rest, content: `${rest.content}\n[${parts.filter((part) => part.type === 'image').length} image attachment(s) omitted]` }
    : rest))
}
