// An audit trail of what the agent tried to do, and rules that decide in advance.
//
// Two things were missing, and they are two halves of one question.
//
// The first is the record. Approvals already ask before a dangerous call, but an
// approval that is granted leaves no trace: "who let the agent run that command,
// and when" has no answer an hour later. Every gated call is now written down —
// allowed or refused, with the reason — so the question has an answer.
//
// The second is the rule. Approval is per-call and needs a human; a rule is
// decided once and applied forever. An operator who has decided that `rm -rf` is
// never acceptable should not have to answer the prompt every time, and an
// operator who knows a path is off limits wants that enforced without them
// watching. Rules are checked before approval, because a rule is a decision
// already made.
//
// Deliberately NOT hard-coded: no list of "dangerous commands" ships in this
// file. A built-in list is a policy nobody can see, disagree with, or update, and
// it is always wrong for somebody. Rules come from settings; the defaults are
// empty.
//
// A rule says allow, block, or ask. The third one exists because the first two
// are not enough once anything is auto-approved: an operator who turned on
// `always_allow_tools` for `bash` had no way to pull one pattern back in front
// of themselves except by blocking it outright, which is a different and much
// stronger statement than "ask me". Rules also carry a priority, because with
// three actions a fixed order cannot express "ask here, even though that
// broader rule would have blocked it".
//
// The audit log is bounded and in memory. It answers "what happened this
// session", which is the question that gets asked; a durable, unbounded log is a
// different feature with different costs, and pretending the two are the same is
// how a log file grows without limit.

/**
 * What a rule says to do with a call.
 *
 * Three actions, not two, because "no" and "not without a person" are different
 * answers and collapsing them loses the useful one. `block` is a decision the
 * operator already made; `ask` is the operator saying "this one still needs me"
 * — which is the only way to keep a prompt in front of a call that would
 * otherwise be auto-approved. Without it an operator who turned on
 * `always_allow_tools` for `bash` had no way to carve `rm -rf` back out except
 * by blocking it outright.
 */
export type GuardAction = 'allow' | 'block' | 'ask';

/**
 * What actually happened to a call, for the audit log.
 *
 * Distinct from `GuardAction` on purpose: an `ask` rule ends in either an allow
 * or a block, and the audit has to record the outcome rather than the question.
 * Keeping the two types apart means a caller cannot write "ask" into a record
 * that is supposed to answer "did this run".
 */
export type GuardVerdict = 'allow' | 'block';

/**
 * The marker every platform refusal starts with.
 *
 * Exported because it is read in a second place: the supervisor classifies a
 * failed call by its output, and "the platform refused this" must not be counted
 * as "the target refused this" — the advice that follows is opposite. One
 * constant, so the two cannot drift apart.
 */
export const PLATFORM_BLOCK_MARKER = '[platform policy, not target defence]';

/**
 * How a refusal is phrased, and why it is phrased that way.
 *
 * A bare "blocked by rule X" or "the user refused" reads exactly like a 403 from
 * the target. An agent's instinct at a 403 is to defeat it — rewrite the
 * command, swap the payload, change the encoding, retry — which is both futile
 * here (the platform refuses the class of action, not one string) and wrong (it
 * is a policy decision, not an obstacle). Naming the source removes the
 * misreading: the model pivots to another approach instead of evading this one.
 *
 * The audit entry keeps the bare reason. Only what the model reads carries the
 * banner, because the banner is about interpretation, not about the record.
 *
 * Not applied to every refusal: "explorer sub-agents run strictly read-only"
 * already names itself as internal, and a banner on every message is a banner
 * the model learns to skip.
 */
export function platformBlock(reason: string): string {
  const why = String(reason || '').trim() || 'no reason was recorded';
  return [
    `${PLATFORM_BLOCK_MARKER} This call was refused by 0KAY itself, before it ran.`,
    `Reason: ${why}.`,
    'The operation is forbidden. Retrying it in another form — rewriting the command, changing the encoding, splitting it up — will be refused the same way.',
    'Change approach, or ask the user what they want instead.',
  ].join(' ');
}

/**
 * What a call did after it was allowed to run.
 *
 * `unknown` is not a synonym for `failed`: a tool can be interrupted, or its
 * final event lost, and recording that as a failure would be inventing an
 * outcome. The distinction is the whole reason this is recorded rather than
 * assumed.
 */
export type AuditOutcome = 'succeeded' | 'failed' | 'unknown';

export interface AuditEntry {
  /** Assigned by the log when the caller does not supply one. */
  id: string;
  /** Milliseconds since epoch. */
  at: number;
  tool: string;
  /** What the rule decided, when a rule was involved. */
  verdict: GuardVerdict;
  /** Why, in the operator's own terms, or empty when a rule allowed it by default. */
  reason: string;
  /** The rule that spoke, so a surprise can be traced to its source. */
  rule?: string;
  /** A short, redacted description of the call. Never the full argument text. */
  summary: string;
  /**
   * What happened next. Absent while the call is still running, and absent for
   * a refused call, which never ran at all.
   *
   * Recorded because the decision alone answers the wrong question. "Who let
   * that run" is only half of it — the other half is whether it worked, and an
   * audit that stops at the verdict leaves an operator matching tool names and
   * timestamps to find out, which is a guess whenever the same tool ran twice.
   */
  outcome?: AuditOutcome;
}

/**
 * What a caller supplies to `record`.
 *
 * The id is optional here and required on the entry, so a caller that does not
 * care about the outcome does not have to invent one, while a caller that does
 * gets the log's own id back rather than threading a guess through the call.
 */
export type AuditInput = Omit<AuditEntry, 'id'> & { id?: string };

export interface GuardRule {
  /** Label shown in the audit entry. */
  name: string;
  /** Tool name this rule applies to; matched case-insensitively. `*` for any. */
  tool: string;
  /**
   * Match against the call's searchable text (the tool plus its argument values).
   * A substring match, because that is what an operator writes down: a pattern
   * language would be more precise and would be used by nobody.
   */
  contains?: string;
  /** When set, the rule only applies to calls whose path ends with this. */
  pathEndsWith?: string;
  verdict: GuardAction;
  reason: string;
  /**
   * Higher wins. Default 0.
   *
   * Needed once there are three actions: without it the ordering between
   * actions is fixed, so a broad `block` could never be softened to `ask` for
   * one case, and a broad `allow` could never be tightened. At equal priority
   * the tiebreak is block, then ask, then allow — which is the behaviour rule
   * files had before priorities existed, so an untouched file behaves the same.
   */
  priority?: number;
}

export interface GuardDecision {
  verdict: GuardAction;
  reason: string;
  rule?: string;
  /**
   * True when a rule spoke. False is the default allow, and the difference
   * matters downstream: the LLM judge is the fallback for calls no rule
   * covered, so it must be able to tell "no rule matched" from "a rule said
   * yes" — the second is an operator's explicit decision and is not re-opened.
   */
  matched: boolean;
}

/** How much of the argument text a summary may quote. */
const SUMMARY_CHARS = 160;

/**
 * Keys whose value is a container of credentials.
 *
 * Checking only the key's own name is not enough, and this was a real leak: a
 * call with `headers: { Authorization: "Bearer sk-live-…" }` produced an audit
 * entry quoting the whole header object, because `headers` contains none of the
 * words in the credential list. The container has to be named too.
 */
const CONTAINER_KEYS = /^(headers?|cookies?|auth|credentials?|env|environment|secrets?)$/i;
const SECRET_KEYS = /token|secret|password|passwd|api[_-]?key|apikey|authorization|cookie|bearer|session|private[_-]?key|credential/i;

/**
 * A one-line, redacted description of a call.
 *
 * Redaction is not decoration: the arguments of an `http_request` may carry an
 * Authorization header, and an audit log that leaks a token is worse than no
 * audit log. A container of credentials is replaced wholesale — inspecting its
 * members would mean guessing which of them are secret, and a miss writes the
 * secret down.
 */
export function summarizeCall(tool: string, args: Record<string, any> | undefined): string {
  if (!args) return tool;
  const parts: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (value === undefined || value === null) continue;
    if (SECRET_KEYS.test(key) || CONTAINER_KEYS.test(key)) {
      parts.push(`${key}=<redacted>`);
      continue;
    }
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    if (typeof text !== 'string') continue;
    parts.push(`${key}=${text}`);
  }
  const joined = parts.join(' ');
  // With nothing quotable left, the tool name is still more useful than an empty
  // line, which reads as "the log lost this entry".
  if (!joined) return tool;
  return joined.length > SUMMARY_CHARS ? `${joined.slice(0, SUMMARY_CHARS)}…` : joined;
}

/**
 * The text a rule matches against.
 *
 * Lower-cased and joined so one `contains` can catch a command in any argument,
 * whichever field the caller happened to use.
 *
 * Array elements are joined with a space rather than JSON-serialised, because a
 * command passed as `["rm", "-rf", "/"]` has to match a rule written as
 * `rm -rf` — and `JSON.stringify` gives `["rm","-rf","/"]`, in which that
 * substring does not appear. This was a real miss: the rule engine reported no
 * match for the exact command it was written to catch.
 */
export function searchableText(tool: string, args: Record<string, any> | undefined): string {
  const values: string[] = [];
  const flatten = (value: unknown, depth: number): void => {
    if (depth > 6 || value === undefined || value === null) return;
    if (typeof value === 'string') {
      values.push(value);
      return;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      values.push(String(value));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) flatten(item, depth + 1);
      return;
    }
    if (typeof value === 'object') {
      for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
        // The keys carry meaning too — a rule like "no writes to .env" may name a
        // field rather than a value.
        values.push(key);
        flatten(nested, depth + 1);
      }
    }
  };
  flatten(args, 0);
  return [tool, ...values].join(' ').toLowerCase();
}

/** A path-ish argument, for `pathEndsWith`. */
function candidatePath(args: Record<string, any> | undefined): string {
  if (!args) return '';
  for (const key of ['filePath', 'path', 'file', 'target', 'out']) {
    const value = args[key];
    if (typeof value === 'string' && value) return value.replace(/\\/g, '/');
  }
  return '';
}

/**
 * Does a rule apply to this call?
 *
 * An empty rule — no `contains` and no `pathEndsWith` — matches every call with
 * that tool, which is how an operator writes "never let this tool run".
 */
export function ruleMatches(rule: GuardRule, tool: string, args: Record<string, any> | undefined): boolean {
  if (rule.tool && rule.tool !== '*' && rule.tool.toLowerCase() !== tool.toLowerCase()) return false;
  if (rule.contains) {
    if (!searchableText(tool, args).includes(rule.contains.toLowerCase())) return false;
  }
  if (rule.pathEndsWith) {
    const path = candidatePath(args);
    if (!path || !path.toLowerCase().endsWith(rule.pathEndsWith.replace(/\\/g, '/').toLowerCase())) return false;
  }
  return true;
}

/**
 * How the three actions order when two rules share a priority.
 *
 * `block` first is the rule files' pre-existing behaviour, kept as the
 * tiebreak so adding priorities did not silently re-decide anybody's saved
 * rules. The order is only the tiebreak: an explicit `priority` still
 * overrules it, which is the point of having one.
 */
const ACTION_RANK: Record<GuardAction, number> = { block: 0, ask: 1, allow: 2 };

/**
 * Order rules for evaluation: priority descending, then block / ask / allow.
 *
 * `Array.prototype.sort` is stable in every engine this runs on, so rules that
 * tie on both keys keep the operator's own order — which is what makes "the
 * first matching block wins" predictable when several of them match.
 */
export function sortRules(rules: GuardRule[]): GuardRule[] {
  return [...rules].sort((a, b) => {
    const byPriority = (b.priority ?? 0) - (a.priority ?? 0);
    if (byPriority !== 0) return byPriority;
    return ACTION_RANK[a.verdict] - ACTION_RANK[b.verdict];
  });
}

/**
 * The first rule that matches, or a default allow.
 *
 * First match wins, after `sortRules`. That replaced a two-pass "all blocks,
 * then all allows" loop, which could express only one precedence: blocking.
 * With three actions and priorities the operator needs to be able to say
 * "ask here, even though that broader rule would have blocked it", and a fixed
 * pass order cannot represent that.
 *
 * The reported rule name is what makes a surprise traceable: a decision nobody
 * can trace back to a rule is a decision that cannot be fixed.
 */
export function evaluateRules(
  rules: GuardRule[],
  tool: string,
  args: Record<string, any> | undefined,
): GuardDecision {
  for (const rule of sortRules(rules)) {
    if (!ruleMatches(rule, tool, args)) continue;
    const fallback = rule.verdict === 'block'
      ? `blocked by rule "${rule.name}"`
      : rule.verdict === 'ask'
        ? `rule "${rule.name}" requires approval`
        : `allowed by rule "${rule.name}"`;
    return { verdict: rule.verdict, reason: rule.reason || fallback, rule: rule.name, matched: true };
  }
  return { verdict: 'allow', reason: '', matched: false };
}

/** Parse the rules an operator saved as JSON, dropping anything malformed. */
export function parseRules(raw: string): GuardRule[] {
  const text = String(raw || '').trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const rules: GuardRule[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;
    const value = entry as Record<string, unknown>;
    const verdict = value.verdict === 'block' ? 'block'
      : value.verdict === 'ask' ? 'ask'
        : value.verdict === 'allow' ? 'allow'
          : undefined;
    // A rule with no tool would apply to everything by accident; a rule with no
    // verdict does not say anything.
    if (!verdict) continue;
    const tool = typeof value.tool === 'string' && value.tool.trim() ? value.tool.trim() : '';
    if (!tool) continue;
    rules.push({
      name: typeof value.name === 'string' && value.name.trim() ? value.name.trim() : `${tool}:${verdict}`,
      tool,
      ...(typeof value.contains === 'string' && value.contains ? { contains: value.contains } : {}),
      ...(typeof value.pathEndsWith === 'string' && value.pathEndsWith ? { pathEndsWith: value.pathEndsWith } : {}),
      // A priority that is not a finite number is dropped rather than defaulted
      // to 0 explicitly, so a typo cannot masquerade as a deliberate "same as
      // everything else" — it just leaves the rule at the default.
      ...(typeof value.priority === 'number' && Number.isFinite(value.priority) ? { priority: value.priority } : {}),
      verdict,
      reason: typeof value.reason === 'string' ? value.reason : '',
    });
  }
  return rules;
}

/**
 * The audit log for one agent process.
 *
 * Bounded: the oldest entries are dropped, because a log that grows without
 * limit is a memory leak with a nice name. `dropped` is reported so a reader
 * knows the log is not the whole story instead of assuming it is.
 */
export class AuditLog {
  private entries: AuditEntry[] = [];
  private dropped = 0;
  /**
   * Never reset, not even by `clear()`.
   *
   * An id that can be handed out twice is an id that cannot be used to join a
   * record to a result, and the join is the point of having one.
   */
  private sequence = 0;

  constructor(private readonly limit = 2000) {}

  /** Appends the entry and returns its id, so the caller can report the outcome. */
  record(entry: AuditInput): string {
    this.sequence += 1;
    const id = entry.id || `audit_${this.sequence}`;
    this.entries.push({ ...entry, id });
    if (this.entries.length > this.limit) {
      this.dropped += this.entries.length - this.limit;
      this.entries = this.entries.slice(-this.limit);
    }
    return id;
  }

  /**
   * Records what the call did, by the id `record` returned.
   *
   * Returns false when the entry has already been dropped from the bounded log,
   * which is not an error — the caller has nothing useful to do about it, and
   * the entry's absence already tells a reader that the log is not the whole
   * story.
   *
   * Scanned from the end because the call being completed is almost always the
   * most recent entry: a tool result arrives after the decision that allowed it.
   */
  complete(id: string, outcome: AuditOutcome): boolean {
    for (let i = this.entries.length - 1; i >= 0; i -= 1) {
      if (this.entries[i].id !== id) continue;
      this.entries[i] = { ...this.entries[i], outcome };
      return true;
    }
    return false;
  }

  /** Entries, newest last, optionally filtered. */
  list(filter: { tool?: string; verdict?: GuardVerdict; since?: number; limit?: number } = {}): { entries: AuditEntry[]; dropped: number; total: number } {
    let out = this.entries;
    if (filter.tool) out = out.filter((entry) => entry.tool.toLowerCase() === filter.tool!.toLowerCase());
    if (filter.verdict) out = out.filter((entry) => entry.verdict === filter.verdict);
    if (filter.since) out = out.filter((entry) => entry.at >= filter.since!);
    const limited = filter.limit && filter.limit > 0 ? out.slice(-filter.limit) : out;
    return { entries: [...limited], dropped: this.dropped, total: this.entries.length };
  }

  /** Counts by verdict, for a caller that wants the shape rather than the list. */
  summary(): { allowed: number; blocked: number; dropped: number } {
    let allowed = 0;
    let blocked = 0;
    for (const entry of this.entries) {
      if (entry.verdict === 'block') blocked += 1;
      else allowed += 1;
    }
    return { allowed, blocked, dropped: this.dropped };
  }

  clear(): void {
    this.entries = [];
    this.dropped = 0;
  }
}
