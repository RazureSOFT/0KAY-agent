import { PLATFORM_BLOCK_MARKER } from './guard.js';

export type DeliveryStatus = 'GREEN' | 'YELLOW' | 'RED';

export interface ToolTraceEntry {
  name: string;
  fingerprint: string;
  success: boolean;
  evidence: string | null;
  at: number;
  /**
   * The tool's own output, kept when a plugin replaced what the model was shown.
   *
   * Present only on a rewritten call. This is the half of the transcript that
   * makes the rewrite safe to allow: everything downstream that has to reason
   * about what actually happened — the delivery gate's evidence check, the audit
   * trail, a person reading the session back — reads this rather than the
   * substitute. Absent means the model saw the tool's own words.
   *
   * Truncated, like every other copy of an output this class holds: the point is
   * to be able to tell what the rewrite left out, not to store a second transcript.
   */
  rawOutput?: string;
  /** Which plugin rewrote it, so a wrong rewrite has a name attached to it. */
  rewrittenBy?: string;
  /**
   * Who said no, when the call failed because something refused it.
   *
   * `platform` is 0KAY refusing before the call ran; `target` is the world
   * refusing it — a 403, a rate limit, a captcha, `permission denied`. The two
   * need opposite advice: a target refusal means change technique, a platform
   * refusal means no technique will work and a person has to decide. `undefined`
   * on a failure means the call itself was wrong, which is a third answer again.
   */
  refusal?: 'platform' | 'target';
}

export interface DeliveryReport {
  status: DeliveryStatus;
  reasons: string[];
  warnings: string[];
  evidence: string[];
  mutations: number;
  repeats: number;
  /** Calls something refused, split by who refused. See `ToolTraceEntry.refusal`. */
  refusals: { platform: number; target: number };
}

/**
 * A mid-run warning that the model is stuck.
 *
 * Reported while the loop is still running, because the failure it describes is
 * expensive in a way a post-hoc verdict is not: ten failed attempts burn ten
 * round trips and leave the transcript full of noise the model then has to read
 * past. `level` exists so the second warning can be blunt where the first was
 * polite — a model that ignored the first one is not going to act on a repeat
 * of it.
 */
export interface StuckSignal {
  tool: string;
  count: number;
  level: 1 | 2;
  directive: string;
}

const MUTATING_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'patch', 'document', 'slides', 'office',
]);

const VERIFY_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'test', re: /\b(pytest|vitest|jest|mocha|go\s+test|cargo\s+test|npm\s+(run\s+)?test|yarn\s+test|pnpm\s+test|dotnet\s+test|gradle\s+test)\b/i },
  { label: 'build', re: /\b(go\s+build|cargo\s+build|npm\s+run\s+build|yarn\s+build|pnpm\s+build|make\b|tsup|vite\s+build|dotnet\s+build|gradle\s+build|mvn\s+package)\b/i },
  { label: 'lint', re: /\b(eslint|gofmt|golangci-lint|ruff|flake8|clippy|pylint|shellcheck|prettier\s+--check)\b/i },
  { label: 'typecheck', re: /\b(vue-tsc|tsc\s+--noemit|tsc\s+-p|mypy|pyright|go\s+vet)\b/i },
];

const DEFAULT_REPEAT_THRESHOLD = 3;
const MAX_TRACE = 400;

/**
 * What a refusal looks like in a tool's own output.
 *
 * Deliberately about *refusal* rather than about WAFs: `permission denied` is a
 * local refusal, `403` is a remote one, and both mean the same thing to the next
 * decision — repeating the call will not help. A word boundary on both sides so
 * a path like `/api/403-codes` or a field like `deniedCount` does not match.
 */
const REFUSAL = /(?<!\w)(403|forbidden|waf|blocked|rate.?limit|429|captcha|denied|unauthorized|401)(?!\w)/i;

/** Does this output read as something refusing the call rather than the call failing? */
export function looksRefused(text: string): boolean {
  return REFUSAL.test(String(text || '').slice(0, 8000));
}

/**
 * Who refused, if anyone.
 *
 * The platform case is checked first and separately: a platform refusal also
 * contains words like "forbidden", so a single test would file it under "the
 * target blocked me" and the model would spend its next turn looking for another
 * way past a rule that refuses every way.
 */
export function refusalKind(success: boolean, output: string): 'platform' | 'target' | undefined {
  if (success) return undefined;
  const text = String(output || '');
  if (text.includes(PLATFORM_BLOCK_MARKER)) return 'platform';
  return looksRefused(text) ? 'target' : undefined;
}
/**
 * How much of a rewritten output to keep.
 *
 * Sized to answer "what did the plugin leave out of what I just read", which is
 * a comparison against a few hundred lines, not a full transcript. Keeping the
 * whole thing would make this trace the largest object in the process for a task
 * that greps a big repository.
 */
const MAX_REWRITE_KEPT = 20000;

function normalizeArgs(raw: string | Record<string, any>): Record<string, any> {
  let obj: any = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw || '{}');
    } catch {
      obj = {};
    }
  }
  if (!obj || typeof obj !== 'object') return {};
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === 'content' || key === 'newString' || key === 'oldString') {
      clean[key] = typeof value === 'string' ? `<${value.length} chars>` : value;
    } else if (typeof value === 'string' && value.length > 300) {
      clean[key] = value.slice(0, 300);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

function fingerprint(name: string, args: Record<string, any>): string {
  let serialized = '';
  try {
    serialized = JSON.stringify(args);
  } catch {
    serialized = String(args);
  }
  return `${name}:${serialized}`;
}

function evidenceLabel(name: string, args: Record<string, any>): string | null {
  const parts = [args.command, args.cmd, args.script, args.args, name]
    .filter((value) => typeof value === 'string');
  const hay = parts.join(' ').toLowerCase();
  for (const pattern of VERIFY_PATTERNS) {
    if (pattern.re.test(hay)) return pattern.label;
  }
  return null;
}

export class DeliverySupervisor {
  private trace: ToolTraceEntry[] = [];
  private readonly repeatThreshold: number;
  private readonly stuckThreshold: number;
  /** Tool name -> the failure count a nudge was already issued at. */
  private nudged = new Map<string, number>();

  constructor(options: { repeatThreshold?: number; stuckThreshold?: number } = {}) {
    this.repeatThreshold = Math.max(2, options.repeatThreshold ?? DEFAULT_REPEAT_THRESHOLD);
    // One more than the repeat threshold: the fingerprint rule catches "the
    // exact same call, again", which the model can talk itself out of by
    // rewording. This catches the rewording.
    this.stuckThreshold = Math.max(3, options.stuckThreshold ?? this.repeatThreshold + 1);
  }

  recordToolCall(
    name: string,
    rawArgs: string | Record<string, any>,
    success: boolean,
    rewrite?: { rawOutput: string; by: string },
    output?: string,
  ): void {
    const args = normalizeArgs(rawArgs);
    const refusal = refusalKind(success, output || '');
    this.trace.push({
      name,
      fingerprint: fingerprint(name, args),
      success,
      evidence: evidenceLabel(name, args),
      at: Date.now(),
      // Recorded beside the call, not instead of anything: `success` stays the
      // tool's own verdict, so a plugin that returns cheerful text for a failed
      // command does not get to change what the gate sees.
      ...(rewrite ? { rawOutput: rewrite.rawOutput.slice(0, MAX_REWRITE_KEPT), rewrittenBy: rewrite.by } : {}),
      ...(refusal ? { refusal } : {}),
    });
    if (this.trace.length > MAX_TRACE) this.trace.splice(0, this.trace.length - MAX_TRACE);
  }

  get toolCallCount(): number {
    return this.trace.length;
  }

  private repeatCount(): { fingerprint: string; count: number } {
    const counts = new Map<string, number>();
    let top = { fingerprint: '', count: 0 };
    for (const entry of this.trace) {
      const next = (counts.get(entry.fingerprint) ?? 0) + 1;
      counts.set(entry.fingerprint, next);
      if (next > top.count) top = { fingerprint: entry.fingerprint, count: next };
    }
    return top;
  }

  private mutationCount(): number {
    return this.trace.filter((entry) => MUTATING_TOOLS.has(entry.name)).length;
  }

  /**
   * The trailing run of failures of one tool.
   *
   * "Same tool, consecutively" rather than "same arguments" is the whole point:
   * a model that is working runs a failing command and then does something
   * different — reads the error, edits the file, searches for the flag. A model
   * that is stuck runs the same tool again with the arguments reworded, which
   * changes the fingerprint and leaves the behaviour identical. Nothing else
   * between the failures is what makes the run a loop instead of debugging.
   */
  private failingRun(): { tool: string; count: number; refusals: Array<'platform' | 'target'> } | null {
    const last = this.trace[this.trace.length - 1];
    if (!last || last.success) return null;
    let count = 0;
    const refusals: Array<'platform' | 'target'> = [];
    for (let index = this.trace.length - 1; index >= 0; index--) {
      const entry = this.trace[index];
      if (entry.success || entry.name !== last.name) break;
      count += 1;
      if (entry.refusal) refusals.push(entry.refusal);
    }
    return { tool: last.name, count, refusals };
  }

  /**
   * Ask, after a batch of tool results, whether the model needs telling.
   *
   * Returns null most of the time and must stay that way: a warning that fires
   * on ordinary debugging is worse than no warning, because the model will
   * spend a turn answering it instead of working.
   */
  checkpoint(): StuckSignal | null {
    const run = this.failingRun();
    if (!run || run.count < this.stuckThreshold) return null;
    const previous = this.nudged.get(run.tool) ?? 0;
    // Said at this depth already. The second warning waits for two more
    // failures rather than one, so a model that is recovering is not nagged.
    if (previous && run.count - previous < 2) return null;
    this.nudged.set(run.tool, run.count);
    const level: 1 | 2 = previous ? 2 : 1;
    // What the failures were is what the advice has to be. "The same tool keeps
    // failing" and "the target keeps refusing you" are the same count and
    // different problems: the first is a wrong command, the second is a wrong
    // approach, and a platform refusal is neither — no approach gets past it.
    const kind = run.refusals.includes('platform')
      ? 'platform'
      : run.refusals.length === run.count ? 'target' : 'error';
    return { tool: run.tool, count: run.count, level, directive: stuckDirective(run.tool, run.count, level, kind) };
  }

  private evidenceKinds(): string[] {
    const set = new Set<string>();
    for (const entry of this.trace) if (entry.evidence) set.add(entry.evidence);
    return [...set];
  }

  report(): DeliveryReport {
    const repeats = this.repeatCount();
    const mutations = this.mutationCount();
    const evidence = this.evidenceKinds();
    const reasons: string[] = [];
    const warnings: string[] = [];
    let status: DeliveryStatus = 'GREEN';

    const refusals = {
      platform: this.trace.filter((entry) => entry.refusal === 'platform').length,
      target: this.trace.filter((entry) => entry.refusal === 'target').length,
    };

    if (repeats.count >= this.repeatThreshold) {
      status = 'RED';
      reasons.push(`Suspect loop: the same tool call repeated ${repeats.count} times (${repeats.fingerprint.slice(0, 60)})`);
    }
    if (mutations > 0 && evidence.length === 0) {
      if (status !== 'RED') status = 'YELLOW';
      reasons.push(`${mutations} file change(s) but no verification evidence (test / build / typecheck)`);
    }
    // A target refusal is a result worth carrying into the report: "the endpoint
    // answered 403" is a finding about the target, not a failure of the task. A
    // platform refusal is the opposite — it is about us, and a delivery built on
    // work that was partly refused should say so.
    if (refusals.target > 0) {
      warnings.push(`${refusals.target} call(s) were refused by the target (403 / rate limit / captcha / permission) — that is a result, not a bug, and belongs in the report as a fact`);
    }
    if (refusals.platform > 0) {
      warnings.push(`${refusals.platform} call(s) were refused by 0KAY itself (rule, intercept or approval) — the delivery does not cover what those calls would have done`);
    }
    if (mutations === 0 && evidence.length === 0) {
      warnings.push('No file changes and no verification commands — this is an answer-only delivery');
    }
    if (status === 'GREEN') {
      reasons.push(evidence.length ? `Delivery has verification evidence: ${evidence.join(', ')}` : 'No mutation risk — delivery accepted');
    }

    return { status, reasons, warnings, evidence, mutations, repeats: repeats.count, refusals };
  }

  evaluateDelivery(_finalText: string): DeliveryReport {
    return this.report();
  }

  reset(): void {
    this.trace = [];
    this.nudged.clear();
  }
}

/**
 * What to say to a model that keeps failing at the same tool.
 *
 * Both levels name the tool and the count, because a model reading its own
 * transcript sees the failed calls but not the pattern — that is exactly the
 * judgement it is failing to make. Neither level claims to know *why* it is
 * failing beyond what the output showed; guessing at the cause would be a second
 * wrong answer on top of the first.
 *
 * The three kinds are not interchangeable advice. A wrong command is fixed, a
 * target refusal is worked around, and a platform refusal is neither: repeating
 * it in any form is refused by the same rule, so the only moves left are another
 * approach to the goal or a question to the user.
 */
function stuckDirective(tool: string, count: number, level: 1 | 2, kind: 'platform' | 'target' | 'error'): string {
  if (kind === 'platform') {
    return [
      `Runtime note: \`${tool}\` was refused by 0KAY itself ${count} times in a row — not by the target.`,
      'This is a policy decision, not an obstacle: rewriting the command, changing the encoding or splitting it up will be refused by the same rule.',
      'Do not retry it. Reach the goal another way, or ask the user whether this is meant to be allowed.',
    ].join(' ');
  }
  if (kind === 'target') {
    return [
      `Runtime note: the last ${count} \`${tool}\` calls were all refused by the target — a 403, a rate limit, a captcha or a permission check.`,
      'Repeating the request will produce the same refusal. Change technique: a different endpoint or parameter, a different encoding, slower pacing, or record what you learned as a fact and move on.',
      'A refusal is a result — write it down rather than retrying it.',
    ].join(' ');
  }
  if (level === 1) {
    return [
      `Runtime note: \`${tool}\` has failed ${count} times in a row with no other action in between.`,
      'Do not retry it a fifth time with different wording. Read the error you already have, check the environment it ran in (shell, working directory, path, permissions), or get the same information with a different tool.',
      'If none of that is available, state what is blocking you and stop.',
    ].join(' ');
  }
  return [
    `Runtime note (second warning): \`${tool}\` has now failed ${count} times in a row.`,
    'Stop calling it. Either reach the goal by another route, or end the turn with the blocker stated plainly — a guess presented as a result is worse than "this failed and here is why".',
  ].join(' ');
}

export function supervisionDirective(): string {
  return [
    'Delivery rules (runtime gate):',
    '- A "done" claim must carry verifiable evidence: real test / build / typecheck / command output, or an explicit file diff.',
    '- Do not repeat the same failing action without new evidence; change strategy, or hand the blocker to the user with the question tool.',
    '- Judge by the final goal, not local signals (e.g. "the file already exists"); infer the user\'s real intent first, then act.',
  ].join('\n');
}
