// The turn/step event seam.
//
// The bus in `../events.ts` is emit-only: the loop says what happened and a
// listener can draw it. That is enough for a progress meter and not enough for
// policy, because a policy has to be able to say "no" or "not like that"
// *before* the thing happens. Every strategy this loop has — the intent ledger,
// the evidence gate, steering, compaction — is therefore inlined in the body of
// the loop, which is why that function grew to 675 lines: each new policy is a
// new branch inside it.
//
// This file adds the missing half. Handlers are called in registration order and
// each may rewrite the payload or stop the chain:
//
//   - `on(name, fn)`        — notification. Return value ignored. Cannot veto.
//   - `waterfall(name, fn)` — policy. May return a patch (merged) or `{ reject }`.
//   - `onSerial(name, fn)`  — runs to completion before the next handler, in
//                             order. Used where ordering is the contract rather
//                             than an accident of registration.
//
// Three rules keep it from becoming a source of bugs:
//   - a throwing handler is logged and skipped, never allowed to take the task
//     down (the same rule the emit-only bus uses);
//   - a `reject` stops the chain immediately, so a later handler cannot undo an
//     earlier refusal;
//   - `dispose()` is returned by every registration, so a handler installed for
//     one task cannot outlive it.
//
// Deliberately no dependency on a plugin framework: the surface is six names and
// four methods. If that is ever swapped for cordis, the shape already matches.

/** Events the loop raises, in the order one step raises them. */
export type LoopEventName =
  | 'turn/start'
  | 'step/start'
  | 'agent/pre-step'
  | 'agent/request'
  | 'llm/stream'
  | 'tool/call'
  | 'tool/result'
  | 'tools/pre-execute'
  | 'tools/post-execute'
  | 'agent/turn-stopping'
  | 'step/end'
  | 'turn/end';

/**
 * Payloads, by event.
 *
 * `agent/pre-step` and `tools/pre-execute` are the two that can change the
 * outcome: the first may replace the request about to be sent, the second may
 * veto one tool call. Both carry an optional `reject` and both are checked by
 * the caller, so a policy that wants to refuse does not need to throw.
 */
export interface LoopEventMap {
  'turn/start': { taskId: string; sessionId: string; turn: number };
  'step/start': { taskId: string; sessionId: string; turn: number; step: number; model: string };
  'agent/pre-step': {
    taskId: string;
    sessionId: string;
    turn: number;
    step: number;
    /** The request about to be sent. A handler may replace it wholesale. */
    request: unknown;
    reject?: string;
  };
  'agent/request': {
    taskId: string;
    sessionId: string;
    step: number;
    model: string;
    /** Call controls a handler may adjust: temperature, thinking budget. */
    controls: { temperature?: number; maxTokens?: number; thinking?: boolean };
  };
  'llm/stream': { taskId: string; sessionId: string; step: number; model: string };
  'tool/call': { taskId: string; sessionId: string; step: number; id: string; name: string; args: string };
  'tool/result': { taskId: string; sessionId: string; step: number; id: string; name: string; ok: boolean; content: string };
  'tools/pre-execute': {
    taskId: string;
    sessionId: string;
    id: string;
    name: string;
    args: string;
    /** Non-empty means "do not run this". The string is the reason the model sees. */
    veto?: string;
  };
  'tools/post-execute': { taskId: string; sessionId: string; id: string; name: string; ok: boolean; content: string };
  'agent/turn-stopping': { taskId: string; sessionId: string; turn: number };
  'step/end': { taskId: string; sessionId: string; turn: number; step: number; status: StepStatus };
  'turn/end': { taskId: string; sessionId: string; turn: number; status: StepStatus };
}

export type StepStatus = 'continue' | 'finished' | 'failed' | 'cancelled';

/** A handler's return: a patch merged into the payload, or a refusal. */
export type LoopPatch<T> = Partial<T> | void | undefined;

export type LoopHandler<K extends LoopEventName> = (payload: LoopEventMap[K]) => LoopPatch<LoopEventMap[K]>;
export type LoopSerialHandler<K extends LoopEventName> = (payload: LoopEventMap[K]) => Promise<void> | void;

interface Registration {
  /** Registration order, so a re-registered handler keeps its relative place. */
  seq: number;
  run: (payload: any) => any;
  serial: boolean;
}

export class LoopBus {
  private handlers = new Map<LoopEventName, Registration[]>();
  private seq = 0;
  /** Everything raised, per task, for the golden-trace tests and the timeline. */
  private trace = new Map<string, Array<{ name: LoopEventName; payload: any; at: number }>>();
  private static readonly MAX_TRACE = 2000;

  on<K extends LoopEventName>(name: K, fn: (payload: LoopEventMap[K]) => void): () => void {
    return this.register(name, fn, false);
  }

  /**
   * Register a policy handler.
   *
   * `waterfall` returns a patch rather than mutating the payload it was given:
   * a handler that mutated in place could not be reordered safely, and the
   * whole point of a named seam is that order is the contract.
   */
  waterfall<K extends LoopEventName>(name: K, fn: LoopHandler<K>): () => void {
    return this.register(name, fn, false);
  }

  onSerial<K extends LoopEventName>(name: K, fn: LoopSerialHandler<K>): () => void {
    return this.register(name, fn, true);
  }

  private register(name: LoopEventName, fn: (payload: any) => any, serial: boolean): () => void {
    const list = this.handlers.get(name) ?? [];
    const registration: Registration = { seq: this.seq++, run: fn, serial };
    list.push(registration);
    this.handlers.set(name, list);
    return () => {
      const current = this.handlers.get(name);
      if (!current) return;
      const at = current.indexOf(registration);
      if (at >= 0) current.splice(at, 1);
    };
  }

  /** Notification only: the return value is discarded. */
  emit<K extends LoopEventName>(name: K, payload: LoopEventMap[K]): void {
    this.remember(name, payload);
    for (const handler of this.handlers.get(name) ?? []) {
      try { handler.run(payload) } catch (error: any) {
        console.warn(`[Agent] loop handler failed on ${name}: ${error?.message || error}`);
      }
    }
  }

  /**
   * Run every handler, merging patches in order.
   *
   * Returns `rejected` as soon as one handler refuses: a chain that kept going
   * after a refusal would let a later handler contradict an earlier one, and the
   * caller could no longer say who decided.
   */
  async run<K extends LoopEventName>(name: K, payload: LoopEventMap[K]): Promise<{ payload: LoopEventMap[K]; rejected?: string }> {
    this.remember(name, payload);
    let current = { ...payload } as LoopEventMap[K];
    for (const handler of this.handlers.get(name) ?? []) {
      try {
        if (handler.serial) {
          // Serial handlers cannot rewrite: they are for work that must finish
          // before the next one starts (a write that a later one reads), not for
          // policy. Returning a patch from one is a programming error, not data.
          await handler.run(current);
          continue;
        }
        const patch = handler.run(current);
        if (!patch || typeof patch !== 'object') continue;
        // Two names for the same thing, because the two events mean different
        // things by it: `agent/pre-step` refuses *the step about to run*, while
        // `tools/pre-execute` refuses *one tool call*. Sharing `reject` would
        // have made the tool seam read as if it cancelled the step.
        const refused = (patch as any).reject || (patch as any).veto;
        if (typeof refused === 'string' && refused) return { payload: current, rejected: refused };
        current = { ...current, ...(patch as object) } as LoopEventMap[K];
      } catch (error: any) {
        console.warn(`[Agent] loop handler failed on ${name}: ${error?.message || error}`);
      }
    }
    return { payload: current };
  }

  private remember(name: LoopEventName, payload: any): void {
    const taskId = String(payload?.taskId || '');
    if (!taskId) return;
    const log = this.trace.get(taskId) ?? [];
    log.push({ name, payload, at: Date.now() });
    if (log.length > LoopBus.MAX_TRACE) log.splice(0, log.length - LoopBus.MAX_TRACE);
    this.trace.set(taskId, log);
  }

  /** The names raised for one task, oldest first. The golden-trace assertion. */
  events(taskId: string): LoopEventName[] {
    return (this.trace.get(taskId) ?? []).map((entry) => entry.name);
  }

  /** Everything raised for one task, with payloads, for a failing assertion. */
  traceOf(taskId: string): Array<{ name: LoopEventName; payload: any; at: number }> {
    return [...(this.trace.get(taskId) ?? [])];
  }

  forget(taskId: string): void {
    this.trace.delete(taskId);
  }

  clear(): void {
    this.handlers.clear();
    this.trace.clear();
  }
}

/**
 * One bus for the process.
 *
 * Handlers are usually installed per task and disposed in `finally`, so a
 * process-wide instance is a container, not shared state: two tasks running at
 * once each see only their own registrations, because every handler filters on
 * `payload.taskId`.
 */
export const loopBus = new LoopBus();
