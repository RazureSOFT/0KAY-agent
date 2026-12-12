// Which tools are worth carrying in every request, and which are worth
// mentioning once.
//
// Measured before this existed: 39 tool schemas, 28k characters, ~8.8k tokens of
// system prompt on every single call — most of it describing tools a given task
// will never touch (scrape alone is 2.2k).
//
// So the prompt carries the core set in full and names everything else in one
// line per group. A tool can still be called by name without loading anything:
// the call path loads its group on the way through. Loading early is an
// optimisation, not a permission.

export interface ToolGroup {
  /** Shown in the prompt index. */
  label: string
  /** One line telling the model when this group is worth loading. */
  hint: string
  tools: string[]
}

export const TOOL_GROUPS: Record<string, ToolGroup> = {
  core: {
    label: 'core',
    hint: 'always loaded',
    tools: ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep', 'bash', 'todowrite', 'progress', 'intent', 'fact', 'write_plan', 'skill', 'question', 'tools'],
  },
  agent: {
    label: 'agent',
    hint: 'delegation, background work, session cosmetics (titles, toasts), artefacts, MCP',
    tools: ['task', 'subagent', 'background_task', 'TaskList', 'TaskOutput', 'TaskStop', 'Monitor', 'sleep', 'ShellSession',
            'report_artifacts', 'session', 'acp_status', 'mcp', 'mcp_serve'],
  },
  web: {
    label: 'web',
    hint: 'fetching pages, search, papers, API docs, GitHub',
    tools: ['webfetch', 'websearch', 'packagesearch', 'papersearch', 'apidocsearch', 'github_search', 'forge', 'forge_repo'],
  },
  docs: {
    label: 'docs',
    hint: 'writing .docx / .md / .pptx',
    tools: ['document', 'slides'],
  },
  /**
   * Static analysis of binaries: the headline capability, and the only part of
   * the old `analysis` group that rides on every request.
   *
   * The group used to hold fifteen tools and 25.8k characters of schema — 56%
   * of everything sent on a call, paid on a turn that says "rename this
   * variable". Most of it was assessment material (pentest, deep_scan,
   * assessments, recon_graph), which is a *feature* of this system rather than
   * its baseline, and the rest was diagrams and screenshot-to-code. All of it
   * stays reachable: the group index names every tool, and calling one by name
   * loads its group on the way through.
   */
  re: {
    label: 'binary analysis',
    hint: 'static analysis of executables: disassembly, control-flow graphs, symbol recovery, pseudo-C',
    tools: ['reverse_engineer', 'binary_analyze'],
  },
  /**
   * Web assessment: the pentest workflow and the tools that support it.
   *
   * Deferred, but not for the reason the other deferred groups are: this one is
   * pre-loaded per task by `looksLikeAssessment`, so an assessment starts with
   * everything visible. What it must not do is charge a coding turn for it.
   */
  assessment: {
    label: 'assessment',
    hint: 'web assessment: pentest workflow, deep scan, background assessment tasks, PoC validation, retests, raw HTTP, vulnerability knowledge, OSINT',
    tools: ['pentest', 'deep_scan', 'assessments', 'validate_finding', 'finding_retest', 'http_request', 'vuln_kb', 'exploit_runtime', 'osint', 'recon_graph'],
  },
  visual: {
    label: 'visual',
    hint: 'diagrams, workspace architecture maps, turning a screenshot into a page',
    tools: ['diagram', 'architecture', 'screenshot_to_code'],
  },
  assessmentRuntime: {
    label: 'assessment runtime',
    hint: 'traffic and evidence ledgers, interception rules, notices, model failover, side questions, asset enrichment and evidence-gated reports — live during a long assessment',
    tools: ['traffic_log', 'traffic_proxy', 'evidence', 'intercept_rule', 'notify', 'llm_pool', 'side_question', 'asset_enrich', 'assessment_report'],
  },
  reconOps: {
    label: 'recon ops',
    hint: 'RECON graph tools: record facts/findings, add intents & assets, prove goals, read the situation — live while an assessment runs',
    tools: ['graph_overview', 'list_goals', 'list_facts', 'list_findings', 'node_detail', 'expand_digest', 'list_assets', 'list_untested_assets', 'list_companies', 'add_task_scope', 'add_company_scope', 'add_intent', 'prove_goal', 'goal_met', 'kill_work', 'steer_work', 'record_fact', 'report_finding', 'insert_assets', 'add_hint', 'set_goals', 'set_constraints', 'search_all_worker_traces', 'get_worker_trace', 'get_worker_output', 'list_worker_traces', 'list_remaining_work'],
  },
  research: {
    label: 'research',
    hint: 'deep multi-step research, scraping, crawling',
    tools: ['research', 'scrape', 'crawl'],
  },
  context: {
    label: 'context',
    hint: 'compressing and searching this conversation',
    tools: ['compress', 'decompress', 'search_context', 'code_search'],
  },
  evolve: {
    label: 'evolve',
    hint: 'changing 0KAY itself in a worktree',
    tools: ['evolve_begin', 'evolve_commit', 'evolve_upstream', 'evolve_finish'],
  },
  desktop: {
    label: 'desktop',
    hint: 'driving the screen and a browser, installing toolchain dependencies',
    tools: ['computeruse', 'browser', 'setup_deps'],
  },
}

/** Groups that ride along on every request. */
/**
 * Groups every task starts with.
 *
 * `re` is here because binary analysis is this system's headline capability:
 * leaving it behind an opt-in load meant the tools existed, the model was told
 * about the group, and nobody could find them. The cost is prompt length, and it
 * is the right trade for the two tools that do the work.
 *
 * The pentest and diagram tools used to ride along in the same group. They do
 * not, and the distinction is the same one: a capability worth naming in the
 * index is not the same as a capability worth paying for on every call.
 */
export const ALWAYS_LOADED = ['core', 'agent', 're']

const BY_TOOL = new Map<string, string>()
for (const [group, definition] of Object.entries(TOOL_GROUPS)) {
  for (const tool of definition.tools) BY_TOOL.set(tool, group)
}

export function groupOf(tool: string): string | undefined {
  return BY_TOOL.get(tool)
}

export function groupsFor(tools: string[]): string[] {
  const out = new Set<string>()
  for (const tool of tools) {
    const group = BY_TOOL.get(tool)
    if (group) out.add(group)
  }
  return [...out]
}

/** Every tool name the index knows about, in group order. */
export function knownTools(): string[] {
  return Object.values(TOOL_GROUPS).flatMap((group) => group.tools)
}

/**
 * Tools with no group are treated as always loaded rather than hidden — a tool
 * someone adds without touching this file should not silently disappear from
 * the prompt.
 */
export function isAlwaysLoaded(tool: string): boolean {
  const group = BY_TOOL.get(tool)
  return !group || ALWAYS_LOADED.includes(group)
}

/**
 * The groups an assessment needs from its first step.
 *
 * Not in `ALWAYS_LOADED`: the recon toolset costs about 2.8k tokens of schema on
 * every request, which is most of the core set again. Paying that on a task that
 * says "rename this variable" is the wrong trade, so these are loaded per task
 * by `looksLikeAssessment` instead. A model that needs them on a task the test
 * missed can still call any of them by name — the call path loads the group on
 * the way through — so a false negative costs a round trip, not the capability.
 *
 * `assessment` belongs here for the same reason and with the same failure mode:
 * the pentest tools are what an assessment starts from, and they are the largest
 * block of schema this system owns.
 */
export const ASSESSMENT_GROUPS = ['assessment', 'reconOps', 'assessmentRuntime']

/**
 * Does this request look like a security assessment?
 *
 * A keyword test, not a classifier. The two errors are not symmetrical and
 * neither is fatal: a false positive spends tokens on one task, a false negative
 * means the graph workflow does not start until the model loads the group itself.
 * The test therefore only has to be right about the obvious cases, and it is
 * deliberately generous about the words people actually type.
 */
export function looksLikeAssessment(text: string): boolean {
  const value = String(text || '').toLowerCase().trim()
  if (!value) return false
  if (/(渗透|漏洞|资产|子域|信息收集|攻击面|授权测试|扫描目标|打点|提权)/.test(value)) return true
  return /\b(pentest|penetration|recon|reconnaissance|vulnerab|exploit|subdomain|attack surface|osint|cve-\d+|xss|sqli|ssrf|rce)\b/.test(value)
}
