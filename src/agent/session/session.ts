// The log as an object: append, replay, and the double-write check.
//
// `log.ts` is the pure part — events in, messages out. This file owns the
// mutable state and the one thing that has to be careful: switching the loop
// from "push onto an array" to "append to a log" is a change to every write
// site, and the two have to agree before the switch can be trusted.
//
// That is what `snapshot()` is for. A double-write run keeps both the array and
// the log, and `divergence()` reports the first index where they disagree. The
// plan's own mitigation is this: run both, compare, and only then read from the
// log. Comparing after the switch would be comparing the log to itself.

import type { Message, MessagePart, ToolCall } from '../../provider/mocr.js';
import { deriveMessages, systemHash, type DerivedContext, type SessionEvent } from './log.js';

/** A log that can be snapshotted and compared against a plain message array. */
export class SessionLog {
  private readonly events: SessionEvent[] = [];
  private cached?: DerivedContext;

  /** Injected so tests get a fixed clock instead of wall time. */
  constructor(private readonly now: () => number = () => Date.now()) {}

  get size(): number {
    return this.events.length;
  }

  /** Read-only view, for persistence and for the trace. */
  all(): readonly SessionEvent[] {
    return this.events;
  }

  /** Replace the whole log. Used when a resume takes over the transcript. */
  clear(): void {
    this.events.length = 0;
    this.cached = undefined;
  }

  /**
   * Append an already-built event.
   *
   * Public for the resume path, which replays a file and must not re-stamp its
   * events: the timestamps in the file are the ones that happened.
   */
  append(event: SessionEvent): void {
    this.cached = undefined;
    this.events.push(event);
  }

  // --- one method per event type ------------------------------------------
  // Written as explicit methods rather than a generic `append({type})` so a
  // call site reads as what it records. `history.push({role:'user',...})`
  // became `log.user(text)`, which is the same number of characters and says
  // more.

  turnStart(turn: number): void {
    this.append({ type: 'turn/start', at: this.now(), turn });
  }

  stepStart(turn: number, step: number, model: string): void {
    this.append({ type: 'step/start', at: this.now(), turn, step, model });
  }

  system(content: string): void {
    this.append({ type: 'system/message', at: this.now(), content, hash: systemHash(content) });
  }

  user(content: string, parts?: MessagePart[]): void {
    this.append({ type: 'user/message', at: this.now(), content, ...(parts?.length ? { parts } : {}) });
  }

  assistant(content: string, options: { toolCalls?: ToolCall[]; reasoning?: string } = {}): void {
    this.append({
      type: 'assistant/message',
      at: this.now(),
      content,
      ...(options.toolCalls?.length ? { toolCalls: options.toolCalls } : {}),
      ...(options.reasoning ? { reasoning: options.reasoning } : {}),
    });
  }

  toolCall(id: string, name: string, args: string): void {
    this.append({ type: 'tool/call', at: this.now(), id, name, args });
  }

  toolResult(id: string, ok: boolean, content: string): void {
    this.append({ type: 'tool/result', at: this.now(), id, ok, content });
  }

  compaction(summary: string, replaced: number, keep: { leading?: number; trailing?: number } = {}): void {
    this.append({
      type: 'compaction/summary',
      at: this.now(),
      summary,
      replaced,
      ...(keep.leading ? { keepLeading: keep.leading } : {}),
      ...(keep.trailing ? { keepTrailing: keep.trailing } : {}),
    });
  }

  turnEnd(turn: number, status: 'done' | 'failed' | 'cancelled'): void {
    this.append({ type: 'turn/end', at: this.now(), turn, status });
  }

  /** The messages the model is shown. Recomputed only after a change. */
  derive(): DerivedContext {
    if (!this.cached) this.cached = deriveMessages(this.events);
    return this.cached;
  }

  /** Convenience: the message list alone, which is what most callers want. */
  messages(): Message[] {
    return this.derive().messages;
  }
}

export interface Divergence {
  index: number;
  /** `'array'` when the array has an entry the projection lacks. */
  side: 'array' | 'projection';
  expected: unknown;
  actual: unknown;
}

/**
 * A double-write recorder: records events and compares the projection against
 * the live array, without changing what the loop reads.
 *
 * The plan's mitigation for this step is "run both, compare, then switch". That
 * only works if the comparison is one call at the end rather than an assertion
 * inside the loop, so this class exists to make the recording a no-op on
 * behaviour: every method writes to the log and to nothing else, and the caller
 * keeps its own array exactly as it was.
 *
 * Recording is opt-in (`OKAY_SESSION_LOG=1`) because it costs a JSON serialize
 * per event and because a half-converted tree should not persist logs it will
 * never read. When it is off, every method returns immediately.
 */
export class ShadowLog {
  readonly log: SessionLog;
  private enabled: boolean;
  /** First divergence seen, kept rather than thrown so one run reports one thing. */
  private first?: Divergence;
  private comparisons = 0;

  constructor(enabled = process.env.OKAY_SESSION_LOG === '1', now?: () => number) {
    this.enabled = enabled;
    this.log = new SessionLog(now);
  }

  get on(): boolean {
    return this.enabled;
  }

  /** Turn the shadow on or off at runtime; used by tests and by the double-write switch. */
  setEnabled(value: boolean): void {
    this.enabled = value;
  }

  /** Drop everything recorded so far. A resume starts the log over from the file. */
  clear(): void {
    this.log.clear();
    this.first = undefined;
    this.comparisons = 0;
  }

  user(content: string, parts?: MessagePart[]): void {
    if (this.enabled) this.log.user(content, parts);
  }

  assistant(content: string, options: { toolCalls?: ToolCall[]; reasoning?: string } = {}): void {
    if (this.enabled) this.log.assistant(content, options);
  }

  toolResult(id: string, ok: boolean, content: string): void {
    if (this.enabled) this.log.toolResult(id, ok, content);
  }

  system(content: string): void {
    if (this.enabled) this.log.system(content);
  }

  compaction(summary: string, replaced: number, keep: { leading?: number; trailing?: number } = {}): void {
    // The keep counts are not decoration: without them the projection drops the
    // task statement and the verbatim tail, and the double write reports a
    // divergence at every fold. Forwarding them is the whole reason this
    // method has a `keep` parameter.
    if (this.enabled) this.log.compaction(summary, replaced, keep);
  }

  /**
   * Compare the live array against the projection.
   *
   * Called once per step, which is the coarsest granularity that still points at
   * a stage: a divergence between two steps names the step that wrote it.
   */
  check(live: readonly Message[]): Divergence | null {
    if (!this.enabled) return null;
    this.comparisons += 1;
    const found = divergence(live, this.log.messages());
    if (found && !this.first) this.first = found;
    return found;
  }

  /** The first divergence this shadow ever saw, for the end-of-run report. */
  get firstDivergence(): Divergence | null {
    return this.first || null;
  }

  get checks(): number {
    return this.comparisons;
  }
}

/**
 * Compare a double-written array against the projection.
 *
 * Returns the first difference, or `null` when they agree. Comparing the whole
 * list and reporting only "different" is not enough: the first divergent index
 * is what identifies the write site that was not converted.
 */
export function divergence(array: readonly Message[], projection: readonly Message[]): Divergence | null {
  const limit = Math.max(array.length, projection.length);
  for (let index = 0; index < limit; index += 1) {
    if (index >= array.length) {
      return { index, side: 'projection', expected: undefined, actual: projection[index] };
    }
    if (index >= projection.length) {
      return { index, side: 'array', expected: array[index], actual: undefined };
    }
    const left = JSON.stringify(array[index]);
    const right = JSON.stringify(projection[index]);
    if (left !== right) {
      return { index, side: 'array', expected: array[index], actual: projection[index] };
    }
  }
  return null;
}

/**
 * Write one message to the array *and* to the shadow log.
 *
 * The double write exists so the switch can be checked before it is trusted. It
 * is a single function rather than two lines at each call site for the reason
 * that made an earlier refactor lose a branch: eight separate two-line edits have
 * eight chances to be applied to seven of them, and the result still compiles and
 * still passes every test that does not compare the two.
 *
 * With the shadow off this is exactly `history.push(message)`.
 */
export function recordMessage(history: Message[], shadow: ShadowLog, message: Message): void {
  history.push(message);
  if (!shadow.on) return;
  // The projection is one-way — a `Message` cannot be turned back into the event
  // that produced it — so the mapping is restated here. It is the same mapping
  // `log.test.ts` pins, and a divergence is what says the two disagree.
  if (message.role === 'user') shadow.user(String(message.content ?? ''), message.parts);
  else if (message.role === 'assistant') {
    shadow.assistant(String(message.content ?? ''), {
      toolCalls: message.toolCalls,
      reasoning: message.reasoningContent,
    });
  } else if (message.role === 'tool') {
    shadow.toolResult(String(message.toolCallId ?? ''), true, String(message.content ?? ''));
  }
}
