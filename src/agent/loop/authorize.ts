// Whether a tool call may run, and what it will actually be called with.
//
// This is the policy chain in `executeToolCall`, and it is the part of that
// method a reader most needs to be able to check, because every step is a
// refusal that has to be *right* rather than merely present:
//
//   1. **Read-only explorers cannot write.** Not a prompt instruction — a
//      sub-agent that edits source is verifying its own fix.
//   2. **A role's tool contract.** A planner that writes is a worker that
//      skipped the plan. Roles were prompt-only before this check, so the
//      contract was a suggestion.
//   3. **The operator's rules, before approval.** A rule is a decision already
//      made; asking a human to re-answer a question they answered in settings
//      wastes the prompt and invites the wrong answer.
//   4. **Plugins, before approval too.** A plugin that refuses should spare the
//      user the prompt, and one that rewrites the arguments should get approval
//      for what will *actually* run — which is why the rewritten args are what
//      the caller continues with.
//   5. **Approval, with four independent exemptions.** A tool is exempt for one
//      reason only: it cannot act on the world. Name-based privilege is not
//      privilege — an MCP server named "mail" is still an arbitrary server.
//   6. **The audit entry, after the gate**, so it describes what will run —
//      including the fact that a human approved it — rather than what was asked
//      for before anyone looked.
//
// The order is the contract. Moving approval above the rules turns a settled
// decision into a prompt; moving the audit above approval records a call that
// was refused.

import type { AuditEntry, GuardDecision, GuardRule } from '../guard.js';
import { evaluateRules, platformBlock, summarizeCall } from '../guard.js';
import { resolveRole, roleAllowsTool } from '../roles.js';

/** Tools that cannot touch the world, so an approval prompt would be noise. */
export const ALWAYS_SAFE_TOOLS = new Set([
  'report_artifacts', 'tools', 'recon_graph', 'vuln_kb', 'assessments', 'session',
  // RECON graph surface: bookkeeping on the session's exploration graph and
  // trace store — no world-touching calls, so approval prompts would be noise.
  'graph_overview', 'list_goals', 'list_facts', 'list_findings', 'node_detail', 'expand_digest',
  'list_assets', 'list_untested_assets', 'add_task_scope', 'add_intent', 'prove_goal', 'goal_met',
  'kill_work', 'steer_work', 'record_fact', 'report_finding', 'insert_assets', 'add_hint',
  'set_goals', 'set_constraints', 'search_all_worker_traces', 'get_worker_trace',
]);

/** The read-only tool set an explorer sub-agent is limited to. */
export const EXPLORE_READ_ONLY_TOOLS = new Set([
  'read', 'glob', 'grep', 'webfetch', 'websearch', 'papersearch', 'apidocsearch',
  'todowrite', 'compress', 'decompress', 'search_context', 'acp_status', 'report_artifacts',
]);

/**
 * Tools whose approval depends on the arguments, not the name.
 *
 * The rule is "a tool is exempt only when it cannot act on the world", and for
 * most tools the name settles that. A few have both a read mode and a write
 * mode, and judging those by name alone gets it wrong in one direction or the
 * other: making the whole tool safe would let its write mode through, and
 * gating the whole tool means the read mode waits for an approval nobody is
 * there to give — which is exactly what a direct call from a UI panel does,
 * since the panel is the thing that would have asked.
 *
 * Each entry names the argument that decides and the values that mean "nothing
 * is touched". Anything else stays gated.
 */
const ARGUMENT_EQUIVALENT_READS: Record<string, { field: string; readOnly: string[] }> = {
  // Derive and report: no file is written, so there is nothing to approve.
  // `draw` and `save` write, and stay gated.
  architecture: { field: 'action', readOnly: ['scan', 'diff'] },
};

export function readOnlyInvocation(tool: string, args: Record<string, any>): boolean {
  const rule = ARGUMENT_EQUIVALENT_READS[tool];
  if (!rule) return false;
  const value = String(args?.[rule.field] ?? '').trim().toLowerCase();
  return rule.readOnly.includes(value);
}

/** Everything the chain reads, passed explicitly so each rule is testable alone. */
export interface AuthorizeDeps {
  tool: string;
  args: Record<string, any>;
  /** The task's working directory, handed to plugins unmodified. */
  cwd: string;
  /** `context.options` — `read_only_tools` and `agent_role` both live here. */
  options: Record<string, string>;
  guardRules: GuardRule[];
  audit: { record(entry: AuditEntry): void };
  /** Plugins, before approval. May refuse or rewrite the arguments. */
  extensions?: {
    beforeToolCall(input: { tool: string; args: Record<string, any>; cwd: string }): Promise<{ block?: string; args?: Record<string, any> }>;
  };
  /** True when the task is running with full access, so every approval is moot. */
  fullAccessGranted(): boolean;
  /** The saved `always_allow_tools` list, for this tool. */
  autoApproved(tool: string): boolean;
  /**
   * Reveals the tool's group before approval is asked.
   *
   * A deferred tool is still callable by name; loading its group here is what
   * makes progressive disclosure safe rather than a guessing game. It sits
   * before approval because the group has to be live for the call that follows,
   * and a refusal is not a reason to leave it unloaded.
   */
  revealGroup(tool: string): void;
  /** A screenshot or window listing is a read even though `computeruse` can write. */
  readOnlyComputerUse(tool: string, args: Record<string, any>): boolean;
  /** Asks the user. Rejects with the reason to report. */
  approve(args: Record<string, any>): Promise<void>;
}

/** Either a refusal with the reason the model sees, or the arguments to run. */
export type Authorization =
  | { allow: false; error: string }
  | { allow: true; args: Record<string, any> };

export async function authorizeToolCall(deps: AuthorizeDeps): Promise<Authorization> {
  const { tool } = deps;
  let args = deps.args;

  // 1. An explorer runs strictly read-only. `finish` and `question` are
  //    answered by the caller before this point, so they are not listed.
  if (deps.options.read_only_tools === '1' && !EXPLORE_READ_ONLY_TOOLS.has(tool)) {
    return { allow: false, error: `${tool} is disabled: explorer sub-agents run strictly read-only` };
  }

  // 2. The role's tool contract.
  const role = resolveRole(deps.options.agent_role);
  if (!roleAllowsTool(role, tool)) {
    return {
      allow: false,
      error: `${tool} is disabled: the ${role?.name || 'current'} role may not call it${role ? `. ${role.summary}` : ''}`,
    };
  }

  // 3. The operator's rules. Every call that reaches this point is recorded,
  //    allowed or refused, so "who let that run" has an answer later.
  const decision: GuardDecision = evaluateRules(deps.guardRules, tool, args);
  if (decision.verdict === 'block') {
    deps.audit.record({
      at: Date.now(), tool, verdict: 'block',
      reason: decision.reason, rule: decision.rule,
      summary: summarizeCall(tool, args),
    });
    // The audit keeps the bare reason; the model gets the framing, or it reads
    // this as a 403 from the target and starts trying to get around it.
    return { allow: false, error: platformBlock(`${tool}: ${decision.reason}`) };
  }

  // 4. Plugins. A rewrite changes what gets approved, so it lands before the
  //    approval rather than after it.
  deps.revealGroup(tool);
  if (deps.extensions) {
    const verdict = await deps.extensions.beforeToolCall({ tool, args, cwd: deps.cwd });
    if (verdict.block) return { allow: false, error: verdict.block };
    if (verdict.args) args = verdict.args;
  }

  // 5. Approval, with the four exemptions that are not name-based privilege.
  if (!deps.fullAccessGranted() && !deps.autoApproved(tool) && !deps.readOnlyComputerUse(tool, args)
    && !ALWAYS_SAFE_TOOLS.has(tool) && !readOnlyInvocation(tool, args)) {
    try {
      await deps.approve(args);
    } catch (error: any) {
      // A refusal and a timeout are the same thing to the model: nothing ran.
      // Framed like a rule block because "denied" is equally easy to mistake for
      // the target refusing, and the remedy is the same — stop, ask a person.
      return { allow: false, error: platformBlock(`the user did not approve it (${error.message})`) };
    }
  }

  // 6. The audit entry, after the gate: it describes what will run, including
  //    the fact that a human approved it.
  deps.audit.record({
    at: Date.now(), tool, verdict: 'allow',
    reason: decision.reason, rule: decision.rule,
    summary: summarizeCall(tool, args),
  });

  return { allow: true, args };
}
