// A reasoning loop that edits a state object instead of rewriting prose.
//
// The usual "think harder" pass asks the model to write a better answer, and the
// answer drifts: each round restates, grows, and contradicts the last one, and the
// only thing that accumulates is length. This loop keeps a small structured state
// and asks the model for *edits* to it — a claim to add, a hypothesis to close, a
// path to reject — so every round has a target it can address and a history that
// does not drift.
//
// Two properties make it worth the calls:
//   - The model says how much it believes each edit (`write_strength`). The
//     orchestrator, not the model, decides what that strength is allowed to do:
//     below 0.3 an edit cannot touch a conclusion, above 0.7 it may replace one.
//     A rule the model can satisfy by talking is not a gate.
//   - The loop never writes user-facing text. Rounds edit state; the answer is
//     written once, afterwards, from what the state established. A loop that
//     drafts the reply every round is just the normal loop with extra steps.
//
// Termination is a property of the state, not a round count: empty edits twice,
// no open hypothesis left, or the model twice rating convergence "high". A hard
// cap exists to bound a loop that never settles, not to decide when it has.

import type { LlmCaller } from '../tools/types.js';

export const SIMU_FIELDS = ['constraints', 'established', 'open_hypotheses', 'uncertainties', 'rejected'] as const;
export type SimuField = typeof SIMU_FIELDS[number];

export const HYPOTHESIS_STATUSES = ['unresolved', 'confirmed', 'refuted'] as const;
export type HypothesisStatus = typeof HYPOTHESIS_STATUSES[number];

export const CONVERGENCE_HINTS = ['low', 'medium', 'high'] as const;
export type ConvergenceHint = typeof CONVERGENCE_HINTS[number];

/** The gate: an edit below this may only note things, never conclude them. */
export const WEAK = 0.3;
/** The gate: only an edit at or above this may replace or delete an existing entry. */
export const STRONG = 0.7;

export interface Established {
  claim: string;
  confidence: number;
}

export interface Hypothesis {
  hypothesis: string;
  status: HypothesisStatus;
  priority: 'high' | 'medium' | 'low';
}

export interface SimuState {
  constraints: string[];
  established: Established[];
  open_hypotheses: Hypothesis[];
  uncertainties: string[];
  rejected: string[];
  meta: {
    round: number;
    convergence_hint: ConvergenceHint;
    /** Why the loop stopped, filled in by the last round. Empty while running. */
    stop_reason?: string;
  };
}

export interface SimuEdit {
  op: 'set' | 'add' | 'remove';
  target: SimuField;
  /** The entry this edit addresses: the claim, the hypothesis, the string itself. */
  key: string;
  value?: unknown;
  write_strength: number;
}

export interface ApplyResult {
  state: SimuState;
  applied: number;
  /** Edits the gate refused, with the reason. Kept so the next round can see them. */
  rejected: Array<{ edit: SimuEdit; reason: string }>;
}

const clampStrength = (value: unknown): number => {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return WEAK;
  return Math.max(0, Math.min(1, numeric));
};

const clean = (value: unknown, max: number): string =>
  String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

const sameText = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The seed: constraints stated outright in the request, and nothing else.
 *
 * Only sentences that read as a requirement are taken — an explicit imperative, or
 * a bullet, or a line that names a limit. Everything speculative is left for the
 * first round to propose, because a seed that guesses would be indistinguishable
 * from a conclusion the model reached and the gate would then protect it.
 */
export function seedConstraints(question: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(question || '').split(/\r?\n|(?<=[。；;])\s*/)) {
    const line = rawLine.replace(/^[\s>*\-\d.、,)）]+/, '').trim();
    if (line.length < 4 || line.length > 200) continue;
    const imperative = /(必须|不要|不得|只能|只能|至少|至多|不能|需|要|must|must not|never|always|only|at least|at most|should|shall|required)/i.test(line);
    const bullet = /^[\s]*([-*>\d])/.test(rawLine);
    if (!imperative && !bullet) continue;
    if (seen.has(line.toLowerCase())) continue;
    seen.add(line.toLowerCase());
    out.push(line);
    if (out.length >= 8) break;
  }
  return out;
}

export function emptyState(question: string): SimuState {
  return {
    constraints: seedConstraints(question),
    established: [],
    open_hypotheses: [],
    uncertainties: [],
    rejected: [],
    meta: { round: 0, convergence_hint: 'low' },
  };
}

function asStringList(value: unknown): string[] {
  return (Array.isArray(value) ? value : [value])
    .map((entry) => clean(entry, 400))
    .filter(Boolean);
}

function asClaimList(value: unknown): Established[] {
  const rows = Array.isArray(value) ? value : [value];
  const out: Established[] = [];
  for (const row of rows) {
    const claim = typeof row === 'string' ? clean(row, 400) : clean((row as any)?.claim, 400);
    if (!claim) continue;
    const raw = Number((row as any)?.confidence);
    out.push({ claim, confidence: Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5 });
  }
  return out;
}

function asHypothesisList(value: unknown): Hypothesis[] {
  const rows = Array.isArray(value) ? value : [value];
  const out: Hypothesis[] = [];
  for (const row of rows) {
    const hypothesis = typeof row === 'string' ? clean(row, 400) : clean((row as any)?.hypothesis, 400);
    if (!hypothesis) continue;
    const rawStatus = String((row as any)?.status || 'unresolved').toLowerCase();
    const rawPriority = String((row as any)?.priority || 'medium').toLowerCase();
    out.push({
      hypothesis,
      status: (HYPOTHESIS_STATUSES as readonly string[]).includes(rawStatus) ? rawStatus as HypothesisStatus : 'unresolved',
      priority: (['high', 'medium', 'low'] as const).includes(rawPriority as any) ? rawPriority as Hypothesis['priority'] : 'medium',
    });
  }
  return out;
}

/**
 * Apply one round of edits.
 *
 * Pure: the caller keeps the old state, which is what makes a round replayable and
 * a regression in the gate visible in a test rather than in a transcript.
 */
export function applyEdits(state: SimuState, edits: SimuEdit[], options: { round?: number; maxRounds?: number } = {}): ApplyResult {
  const next: SimuState = {
    constraints: [...state.constraints],
    established: state.established.map((row) => ({ ...row })),
    open_hypotheses: state.open_hypotheses.map((row) => ({ ...row })),
    uncertainties: [...state.uncertainties],
    rejected: [...state.rejected],
    meta: { ...state.meta },
  };
  const rejected: ApplyResult['rejected'] = [];
  let applied = 0;

  const note = (text: string) => {
    const value = clean(text, 400);
    if (!value) return;
    if (next.uncertainties.some((entry) => sameText(entry, value))) return;
    next.uncertainties.push(value);
    if (next.uncertainties.length > 24) next.uncertainties.shift();
  };

  for (const raw of Array.isArray(edits) ? edits : []) {
    const edit = raw as SimuEdit;
    const target = edit?.target;
    if (!SIMU_FIELDS.includes(target)) {
      rejected.push({ edit, reason: `unknown target "${String(target)}"` });
      continue;
    }
    const op = edit.op === 'remove' ? 'remove' : edit.op === 'set' ? 'set' : 'add';
    const strength = clampStrength(edit.write_strength);
    const key = clean(edit.key ?? (typeof edit.value === 'string' ? edit.value : ''), 400);
    if (!key) {
      rejected.push({ edit, reason: 'no key: an edit must say which entry it addresses' });
      continue;
    }

    // Below the weak line an edit may only note something. This is what makes a
    // first round useful without letting it commit: it can list what it suspects
    // and cannot yet support, and those lines cost nothing to ignore later.
    if (strength < WEAK) {
      note(op === 'remove' ? `wanted to remove "${key}" (not confident enough)` : `${key} (unverified, strength ${strength.toFixed(2)})`);
      applied += 1;
      continue;
    }

    if (op === 'remove') {
      if (strength < STRONG) {
        rejected.push({ edit, reason: `removing "${key}" needs write_strength >= ${STRONG}` });
        continue;
      }
      let removed = false;
      if (target === 'established') {
        const before = next.established.length;
        next.established = next.established.filter((row) => !sameText(row.claim, key));
        removed = next.established.length !== before;
      } else if (target === 'open_hypotheses') {
        const before = next.open_hypotheses.length;
        next.open_hypotheses = next.open_hypotheses.filter((row) => !sameText(row.hypothesis, key));
        removed = next.open_hypotheses.length !== before;
      } else {
        const list = next[target] as string[];
        const before = list.length;
        const kept = list.filter((entry) => !sameText(entry, key));
        (next[target] as string[]) = kept;
        removed = kept.length !== before;
      }
      if (!removed) rejected.push({ edit, reason: `"${key}" is not in ${target}` });
      else applied += 1;
      continue;
    }

    if (target === 'established') {
      const claims = asClaimList(edit.value ?? key);
      if (!claims.length) {
        rejected.push({ edit, reason: 'established needs a claim' });
        continue;
      }
      for (const incoming of claims) {
        const existing = next.established.find((row) => sameText(row.claim, incoming.claim));
        // Replacing a conclusion on a hunch is the failure this gate exists to
        // prevent: a weak edit that disagrees with a recorded conclusion is kept
        // as an open question instead, so it is visible without being adopted.
        if (existing && strength < STRONG) {
          note(`disagrees with established "${existing.claim}" but write_strength was ${strength.toFixed(2)}`);
          continue;
        }
        // Confidence is capped by the strength that carried it: an edit that says
        // "0.95 confident" at strength 0.5 is asking for more trust than it claimed.
        const confidence = Math.min(Math.max(0, incoming.confidence), strength);
        if (existing) {
          existing.confidence = confidence;
          applied += 1;
          continue;
        }
        next.established.push({ claim: incoming.claim, confidence });
        applied += 1;
      }
      continue;
    }

    if (target === 'open_hypotheses') {
      const rows = asHypothesisList(edit.value ?? key);
      if (!rows.length) {
        rejected.push({ edit, reason: 'open_hypotheses needs a hypothesis' });
        continue;
      }
      for (const incoming of rows) {
        const existing = next.open_hypotheses.find((row) => sameText(row.hypothesis, incoming.hypothesis));
        if (existing) {
          // A hypothesis is allowed to move at any strength above weak: status is
          // exactly the thing the loop is trying to settle, and refusing to record
          // a refutation because the model was unsure would keep a dead path open.
          existing.status = incoming.status;
          existing.priority = incoming.priority;
          applied += 1;
          continue;
        }
        next.open_hypotheses.push({ ...incoming });
        applied += 1;
      }
      continue;
    }

    // constraints / uncertainties / rejected: plain strings. Replacing a
    // constraint is a claim about the user's own words, so it needs the same
    // strength as replacing a conclusion.
    const list = next[target] as string[];
    for (const entry of asStringList(edit.value ?? key)) {
      const index = list.findIndex((existing) => sameText(existing, entry));
      if (index >= 0) {
        if (strength < STRONG) continue;
        list[index] = entry;
        applied += 1;
        continue;
      }
      list.push(entry);
      applied += 1;
    }
    if (target === 'uncertainties' && list.length > 24) list.splice(0, list.length - 24);
  }

  // Highest priority first, so the next round reads the live questions rather
  // than the order they happened to be typed in.
  const rank = { high: 0, medium: 1, low: 2 };
  next.open_hypotheses.sort((a, b) => rank[a.priority] - rank[b.priority]);

  const round = options.round ?? next.meta.round + 1;
  next.meta.round = round;
  if (options.maxRounds && round >= options.maxRounds) next.meta.stop_reason = `round cap (${options.maxRounds}) reached`;
  return { state: next, applied, rejected };
}

/** Whether this round's edits changed anything worth another round. */
export function isEmptyRound(result: ApplyResult): boolean {
  // An edit the gate refused is not "nothing to say": the model tried, and the
  // next round should be told why the attempt did not land.
  return result.applied === 0 && result.rejected.length === 0;
}

export interface Convergence {
  converged: boolean;
  reason: string;
}

/**
 * Should the loop stop?
 *
 * `emptyStreak` counts consecutive rounds that produced nothing at all, because
 * one silent round is a model that had nothing left and two is a loop that will
 * keep having nothing left. The hypothesis check is the real signal: a state with
 * no unresolved question has no next step to take.
 */
export function checkConvergence(state: SimuState, options: { emptyStreak: number; hintStreak: number; round: number; maxRounds: number }): Convergence {
  if (options.round >= options.maxRounds) return { converged: true, reason: `round cap (${options.maxRounds}) reached` };
  if (options.emptyStreak >= 2) return { converged: true, reason: 'two rounds with no edits' };
  if (options.hintStreak >= 2) return { converged: true, reason: 'convergence_hint was high twice' };
  const open = state.open_hypotheses.filter((row) => row.status === 'unresolved');
  if (state.open_hypotheses.length > 0 && open.length === 0 && state.established.length > 0) {
    return { converged: true, reason: 'every hypothesis is settled' };
  }
  return { converged: false, reason: '' };
}

/** One compact block: what the next round (and the answer) may treat as given. */
export function renderState(state: SimuState): string {
  const lines: string[] = [`round ${state.meta.round}, convergence ${state.meta.convergence_hint}`];
  if (state.constraints.length) lines.push(`constraints: ${state.constraints.join(' | ')}`);
  if (state.established.length) {
    lines.push('established:');
    for (const row of state.established) lines.push(`- (${row.confidence.toFixed(2)}) ${row.claim}`);
  }
  if (state.open_hypotheses.length) {
    lines.push('open hypotheses:');
    for (const row of state.open_hypotheses) lines.push(`- [${row.status}/${row.priority}] ${row.hypothesis}`);
  }
  if (state.uncertainties.length) lines.push(`uncertainties: ${state.uncertainties.join(' | ')}`);
  if (state.rejected.length) lines.push(`rejected: ${state.rejected.join(' | ')}`);
  return lines.join('\n');
}

export const EDITOR_SYSTEM = [
  'You are a state editor, not an answer writer.',
  'Read the current state and output a JSON array of local edits to it. Never restate the whole state; never write the answer.',
  'Each edit: {"op":"add"|"set"|"remove","target":"constraints"|"established"|"open_hypotheses"|"uncertainties"|"rejected","key":"<the exact text of the entry>","value":<new value>,"write_strength":0.0-1.0}.',
  'established value: {"claim":"...","confidence":0.0-1.0}. open_hypotheses value: {"hypothesis":"...","status":"unresolved"|"confirmed"|"refuted","priority":"high"|"medium"|"low"}. constraints/uncertainties/rejected value: a string.',
  'write_strength is how sure you are that this edit is right. Below 0.3 it can only note things; 0.7 or above it may replace or delete an existing entry. Be honest: a low-strength edit that is later confirmed is worth more than a high-strength one that has to be withdrawn.',
  'Reply with the JSON array only, inside a ```json fence. If the state already says everything that matters, reply with [].',
].join('\n');

export const HINT_DIRECTIVE = 'Wrap the array in an object: {"edits":[...],"convergence_hint":"low"|"medium"|"high"}. The hint is your own read of whether the state is settled — high only when nothing further would change it.';

/**
 * The whole reply is a JSON object; be forgiving about fences and leading prose.
 *
 * Models wrap JSON in fences, prefix it with a sentence, or return the array on
 * its own. All three are the same answer, and refusing two of them would look
 * like the loop failing when the model was fine.
 */
export function parseRound(text: string): { edits: SimuEdit[]; convergence_hint?: ConvergenceHint } {
  const source = String(text || '');
  const start = source.indexOf('{');
  const startArray = source.indexOf('[');
  const payload = (() => {
    if (start >= 0 && (startArray < 0 || start < startArray)) {
      const end = source.lastIndexOf('}');
      if (end > start) return source.slice(start, end + 1);
    }
    if (startArray >= 0) {
      const end = source.lastIndexOf(']');
      if (end > startArray) return source.slice(startArray, end + 1);
    }
    return '';
  })();
  if (!payload) return { edits: [] };
  let parsed: any;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return { edits: [] };
  }
  const rawEdits = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.edits) ? parsed.edits : [];
  const edits: SimuEdit[] = [];
  for (const row of rawEdits) {
    if (!row || typeof row !== 'object') continue;
    const target = String(row.target || '').trim();
    if (!SIMU_FIELDS.includes(target as SimuField)) continue;
    const op = (['set', 'add', 'remove'] as const).includes(row.op) ? row.op as SimuEdit['op'] : 'add';
    edits.push({
      op,
      target: target as SimuField,
      key: String(row.key ?? '').trim(),
      value: row.value,
      write_strength: clampStrength(row.write_strength),
    });
  }
  const hintRaw = String((Array.isArray(parsed) ? '' : parsed?.convergence_hint) || '').toLowerCase();
  const convergence_hint = (CONVERGENCE_HINTS as readonly string[]).includes(hintRaw) ? hintRaw as ConvergenceHint : undefined;
  return { edits, convergence_hint };
}

/** One round's worth of transcript, so a run can be audited after the fact. */
export interface SimuRound {
  round: number;
  edits: number;
  applied: number;
  refused: string[];
  hint: ConvergenceHint;
  digest: string;
}

export interface SimuResult {
  state: SimuState;
  rounds: SimuRound[];
  stopped: string;
  /** True when the loop produced anything worth putting in a prompt. */
  used: boolean;
}

export interface SimuOptions {
  maxRounds?: number;
  /** Wall-clock ceiling for the whole loop, not per round. */
  budgetMs?: number;
  onRound?: (round: SimuRound) => void;
  signal?: AbortSignal;
}

const DEFAULT_MAX_ROUNDS = 4;
const HARD_CAP = 8;
const DEFAULT_BUDGET_MS = 120_000;

/**
 * Run the loop.
 *
 * Every failure mode degrades to "no state": a model that returns prose, a call
 * that times out, a caller that aborts. The task then runs exactly as it did
 * before this existed, which is the only acceptable behaviour for an optional
 * reasoning pass.
 */
export async function runSimuLoop(question: string, llm: LlmCaller, options: SimuOptions = {}): Promise<SimuResult> {
  const maxRounds = Math.max(2, Math.min(HARD_CAP, Math.floor(options.maxRounds ?? DEFAULT_MAX_ROUNDS)));
  const budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
  const started = Date.now();
  let state = emptyState(question);
  const rounds: SimuRound[] = [];
  let emptyStreak = 0;
  let hintStreak = 0;
  let stopped = '';

  for (let round = 1; round <= maxRounds; round += 1) {
    if (options.signal?.aborted) {
      stopped = 'cancelled';
      break;
    }
    if (Date.now() - started > budgetMs) {
      stopped = `budget (${Math.round(budgetMs / 1000)}s) spent`;
      break;
    }
    let reply: string | null = null;
    try {
      reply = await llm({
        systemPrompt: `${EDITOR_SYSTEM}\n\n${HINT_DIRECTIVE}`,
        messages: [{
          role: 'user',
          content: [
            `Request:\n${question}`,
            '',
            `Current state (round ${round - 1}):`,
            renderState(state),
            '',
            'Output the edits for this round as {"edits":[...],"convergence_hint":"low|medium|high"}.',
          ].join('\n'),
        }],
        maxTokens: 1600,
        temperature: 0.2,
      });
    } catch {
      stopped = 'model call failed';
      break;
    }
    if (!reply) {
      stopped = 'empty reply';
      break;
    }

    const parsed = parseRound(reply);
    const result = applyEdits(state, parsed.edits, { round, maxRounds });
    const hint: ConvergenceHint = parsed.convergence_hint ?? (isEmptyRound(result) ? 'high' : 'medium');
    result.state.meta.convergence_hint = hint;
    state = result.state;

    const digest = renderState(state);
    const record: SimuRound = {
      round,
      edits: parsed.edits.length,
      applied: result.applied,
      refused: result.rejected.map((row) => `${row.edit.target}:${row.reason}`),
      hint,
      digest,
    };
    rounds.push(record);
    options.onRound?.(record);

    // A round the gate refused everything is a round that learned something: the
    // next one is told what did not land, so it is not a silent round.
    if (isEmptyRound(result) && !parsed.edits.length) emptyStreak += 1;
    else emptyStreak = 0;
    hintStreak = hint === 'high' ? hintStreak + 1 : 0;

    const verdict = checkConvergence(state, { emptyStreak, hintStreak, round, maxRounds });
    if (verdict.converged) {
      stopped = verdict.reason;
      break;
    }
  }

  state.meta.stop_reason = stopped || 'loop ended';
  // "Used" means the loop left something a prompt can act on. Two rounds of
  // nothing, or a model that answered in prose, produce an empty state — and an
  // empty block in the system prompt is a real cost for no information.
  const used = state.established.length + state.open_hypotheses.length + state.rejected.length > 0;
  return { state, rounds, stopped: state.meta.stop_reason, used };
}

/**
 * The block the main loop receives.
 *
 * It is deliberately an *established facts* block rather than a draft answer: the
 * loop is not allowed to have written the reply, so what it hands over is what it
 * concluded and what it explicitly did not. Anything outside that is for the
 * decoding pass to work out with its tools.
 */
export function statePromptBlock(result: SimuResult): string {
  if (!result.used) return '';
  const { state } = result;
  const parts: string[] = [
    `Internal state after ${state.meta.round} silent round(s) of state editing (stopped: ${result.stopped}).`,
    'This is a skeleton of conclusions, not a draft answer. Write the answer yourself.',
    'Treat "established" as given unless a tool contradicts it; build on it instead of re-deriving it.',
    'Do not mention this block or the rounds that produced it.',
  ];
  if (state.constraints.length) parts.push(`Constraints the user stated: ${state.constraints.join(' | ')}`);
  if (state.established.length) {
    parts.push('Established:', ...state.established.map((row) => `- (${row.confidence.toFixed(2)}) ${row.claim}`));
  }
  if (state.open_hypotheses.length) {
    const open = state.open_hypotheses.filter((row) => row.status === 'unresolved');
    if (open.length) parts.push('Still unresolved (verify before relying on them):', ...open.map((row) => `- [${row.priority}] ${row.hypothesis}`));
  }
  if (state.rejected.length) parts.push(`Ruled out: ${state.rejected.join(' | ')}`);
  if (state.uncertainties.length) parts.push(`Uncertain: ${state.uncertainties.join(' | ')}`);
  return parts.join('\n');
}
