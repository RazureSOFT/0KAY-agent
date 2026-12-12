// The session log: every piece of context the model was shown, recorded as an
// event rather than kept as an array someone mutates.
//
// `context.history` is currently a `Message[]` that the loop pushes onto from
// seven places. That works, and it has one property that turns out to matter:
// the only thing it can answer afterwards is "what is in it now". It cannot say
// what the model was shown at step 3, because a later fold rewrote the array in
// place. It cannot be resumed, because the file it would be resumed from does
// not exist. And it cannot be audited, because compaction is the one operation
// that loses information *and* the one that leaves no trace of having run.
//
// Storing the events and deriving the array fixes all three, and the derivation
// is the part that has to be exactly right — so the rules are stated here, one
// per test in `log.test.ts`:
//
//   1. `system/message` is not part of `messages`. It is returned separately
//      with its hash, because the system prompt is the cacheable head and the
//      hash is what says whether the provider's cache survived.
//   2. `compaction/summary` becomes one assistant placeholder, and every event
//      it `replaced` stops replaying. The summary is the only record that the
//      fold happened; without this rule a resumed session replays the transcript
//      the summary exists to replace.
//   3. `tool/call` and `tool/result` pair by id. A call with no result — the
//      process died mid-tool — becomes a `role: 'tool'` message reporting
//      `interrupted`. Dropping it instead leaves an assistant message that
//      promises a result the model never sees, and it retries the call forever.
//   4. `assistant/message.reasoning` maps to `Message.reasoningContent`. The
//      field name is not up for negotiation: every provider and every test in
//      this repo spells it that way.

import { createHash } from 'node:crypto';
import type { Message, MessagePart, ToolCall } from '../../provider/mocr.js';

/** The marker a compacted history carries; mirrors `Agent.SUMMARY_MARKER`. */
export const SUMMARY_MARKER = '[context summary]';

export type SessionEvent =
  | { type: 'turn/start'; at: number; turn: number }
  | { type: 'step/start'; at: number; turn: number; step: number; model: string }
  | { type: 'system/message'; at: number; content: string; hash: string }
  | { type: 'user/message'; at: number; content: string; parts?: MessagePart[] }
  | { type: 'assistant/message'; at: number; content: string; toolCalls?: ToolCall[]; reasoning?: string }
  | { type: 'tool/call'; at: number; id: string; name: string; args: string }
  | { type: 'tool/result'; at: number; id: string; ok: boolean; content: string }
  | { type: 'compaction/summary'; at: number; summary: string; replaced: number; keepLeading?: number; keepTrailing?: number }
  | { type: 'turn/end'; at: number; turn: number; status: 'done' | 'failed' | 'cancelled' };

/** What the model is shown for one request. */
export interface DerivedContext {
  /** Empty when the log carries no system message. */
  system: string;
  /** Empty string when there is no system message; see `deriveMessages`. */
  hash: string;
  messages: Message[];
}

/** A stable digest of the system prompt, so "did the cache survive" is checkable. */
export function systemHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Rebuild the message list from the log.
 *
 * Pure: same events in, same messages out, no clock and no randomness. That is
 * what makes "the projection equals the old array" a testable claim rather than
 * an assertion about behaviour.
 */
export function deriveMessages(events: readonly SessionEvent[]): DerivedContext {
  let system = '';
  let hash = '';
  let messages: Message[] = [];

  // Tool calls wait for their results. A call is appended as an assistant
  // message immediately — the model said it — and the result is appended when it
  // arrives. Unpaired calls are what `interrupted` is for.
  let pending = new Set<string>();

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];

    // Rule 2. Everything before this point is replaced; the summary answers for
    // it, so the projection restarts from the summary rather than appending to
    // a transcript the summary already describes.
    //
    // `keepLeading` / `keepTrailing` are not optimisations. The fold keeps the
    // first message verbatim because that is the task statement — a summary of
    // "the user asked for X" is not X — and it keeps the last few because the
    // model needs the tool call it was in the middle of. Both are events that
    // were already replayed, so the projection carries them across the boundary
    // instead of rebuilding them.
    if (event.type === 'compaction/summary') {
      const leading = messages.slice(0, Math.max(0, event.keepLeading ?? 0));
      const trailing = event.keepTrailing ? messages.slice(messages.length - event.keepTrailing) : [];
      messages = [...leading, { role: 'assistant', content: `${SUMMARY_MARKER} ${event.summary}` }, ...trailing];
      pending = new Set<string>();
      continue;
    }

    switch (event.type) {
      case 'system/message':
        // Rule 1: not part of `messages`.
        system = event.content;
        hash = event.hash || systemHash(event.content);
        break;
      case 'user/message':
        messages.push(event.parts?.length
          ? { role: 'user', content: event.content, parts: event.parts }
          : { role: 'user', content: event.content });
        break;
      case 'assistant/message':
        messages.push({
          role: 'assistant',
          content: event.content,
          ...(event.toolCalls?.length ? { toolCalls: event.toolCalls } : {}),
          // Rule 4: the field name the rest of the repo uses.
          ...(event.reasoning ? { reasoningContent: event.reasoning } : {}),
        });
        for (const call of event.toolCalls || []) pending.add(call.id);
        break;
      case 'tool/result':
        // Rule 3: pair by id. A result with no call is kept rather than
        // dropped — it is a real tool outcome from a process that lost the
        // call, and hiding it would be worse than an unpaired message.
        pending.delete(event.id);
        messages.push({ role: 'tool', toolCallId: event.id, content: event.content });
        break;
      default:
        // `turn/start`, `step/start`, `tool/call` and `turn/end` carry no
        // message content. They are boundaries, and their readers are the
        // trace and the UI rather than the model.
        break;
    }
  }

  // Rule 3, the other half: a call whose result never arrived. The process died
  // mid-tool. Reporting it keeps the assistant message from promising a result
  // the model never sees, which otherwise makes it retry the call forever.
  for (const id of pending) {
    messages.push({ role: 'tool', toolCallId: id, content: INTERRUPTED_RESULT });
  }

  return { system, hash, messages };
}

/**
 * What an unpaired tool call projects to.
 *
 * Not a failure report. The process ended while the call was running, so nobody
 * observed an outcome — the guard records exactly that (`AuditOutcome` has an
 * `unknown` that is deliberately not a synonym for `failed`), and the model has
 * to be told the same thing, because the model is the one that acts next.
 *
 * A bare `error: interrupted` reads as "it did not run", and the model retries.
 * For a read that is free. For a write, a command with side effects or a request
 * that changes state it is a second execution of something that may have already
 * happened, and the second one is the one that hurts. So the guidance names the
 * order: establish the state first, then decide.
 */
export const INTERRUPTED_RESULT = JSON.stringify({
  success: false,
  error: 'interrupted',
  outcome: 'unknown',
  guidance:
    'The run ended while this call was in flight, so its result was never recorded. It may or may not have taken effect. Check the current state before acting on it — does the file exist, was the commit made, is the row there — rather than assuming it did nothing. Repeating a read is free; repeating a write, a command with side effects, or a state-changing request without checking first can apply it twice.',
});

/**
 * The message list as it would be *after* a fold, without performing one.
 *
 * Used by the double-write check to compare shapes. Kept here rather than in the
 * caller so the summary placeholder has one definition.
 */
export function withSummary(summary: string, tail: readonly Message[]): Message[] {
  return [
    { role: 'assistant', content: `${SUMMARY_MARKER} ${summary.trim()}` },
    ...tail,
  ];
}
