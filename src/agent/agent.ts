import { MocrProvider, Message, MessagePart, GenerateRequest, GenerateResponse, ToolCall } from '../provider/mocr.js';
import { ToolRegistry, createDefaultRegistry, PluginTool, type ToolSchema } from '../tools/tools.js';
import { planPluginTools } from '../tools/plugin-tools.js';
import { SkillRegistry, getSkillRegistry } from '../skills/skills.js';
import { TaskManager, Task } from '../task/task.js';
import { McpManager, McpServerConfig } from '@0kay/mcp';
import { randomUUID } from 'crypto';
import { SubAgentRegistry } from './subagents.js';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { stat, readdir, mkdir, readFile, writeFile, mkdtemp, rm } from 'fs/promises';
import { ApprovalManager } from '../task/approvals.js';
import { backgroundFromPrompt } from '../task/review.js';
import { SessionDirectives } from '../task/directives.js';
import { ContextLedger } from '../context/ledger.js';
import { inferContextWindow, compactPolicy, cacheProfileFor, decideCompactTier, planCompactionChunks, resolveWindows, type CompactPolicy } from '../context/window.js';
import { sessionCacheHitRate, sessionCacheTotals, sessionPrefixHash, trackSessionCache } from '../context/prefix.js';
import { streamAssistant } from './loop/stream.js';
import { prepareCall } from './loop/call.js';
import { composeStep } from './loop/step.js';
import { iterateStep, type IterateDeps } from './loop/iterate.js';
import { observeSteps } from './loop/observe.js';
import { describeCancel } from './cancel.js';
import { runLoop } from './loop/run.js';
import type { StopReason } from './loop/terminal.js';
import { COMPACTION_SCHEMA_PROMPT, SUMMARY_MARKER, chunkPrompt, existingSummary, planFold, prepareChunks, renderChunk } from './loop/compact.js';
import { ShadowLog, recordMessage } from './session/session.js';
import { appendEvent } from './session/persist.js';
import { openSession } from './session/open.js';
import { openGate, resolveGateModeSetting } from './loop/gate.js';
import { closeTask } from './loop/teardown.js';
import { prepareTurnInputs, type TurnPrepResult } from './loop/turn.js';
import { loopBus } from './loop/events.js';
import { claimInput } from './loop/claim.js';
import { authorizeToolCall } from './loop/authorize.js';
import { settleTurn } from './loop/settle.js';
import { workspaceRoute } from './direct/workspace.js';
import { taskRoute } from './direct/task.js';
import { systemRoute } from './direct/system.js';
import { extensionsRoute } from './direct/extensions.js';
import { workspaceAdmin } from './direct/workspace_admin.js';
import { baseSystemPrompt, EVOLVE_BLOCK, RECON_BLOCK } from './system_prompt.js';
import { extractPptText, findSoffice, getOemLabel, runSofficeSerialized, runTerminalCommand } from './direct/terminal.js';
import { envCount, formatTodoList, jsonObjectCandidates, reportUsage, serializeFileMutation, serializeToolArgs } from './helpers.js';
export { formatTodoList };
import { ALWAYS_SAFE_TOOLS, readOnlyInvocation } from './loop/authorize.js';
import { prepareTask } from './loop/prepare.js';
import { preroll } from './loop/preroll.js';
import { libraryBlock as libraryBlockFor } from './loop/library.js';
import { QuestionManager } from '../task/questions.js';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
import { taskRecorder } from '../task/records.js';
import { touchAgentActivity } from '../evolve_idle_runtime.js'
import { coreFetch, coreHeaders, coreHttpBase, listPluginTools, executorIdentity } from '../connection.js';

import { browserController } from '../tools/browser.js';
import { WorkspaceRegistry, type Workspace } from '../workspace/registry.js';
import { allowTaskRoot, allowedWorkspaceRoots, isPathAllowed } from '../workspace/paths.js';
import { assertReadable, filterListing } from '../workspace/secrets.js';
import { SandboxPolicy, parseSandboxMode } from '../sandbox/policy.js';
import { TOOL_GROUPS, ALWAYS_LOADED, ASSESSMENT_GROUPS, looksLikeAssessment, groupOf, isAlwaysLoaded } from '../tools/groups.js';
import { ReconGraph, FileGraphStore } from '../analysis/recon/graph.js';
import { AssessmentManager } from '../analysis/recon/tasks.js';
import { shellChoice } from '../tools/shell_choice.js';
import { DeliverySupervisor, supervisionDirective, type ToolTraceEntry } from './supervision.js';
import { completeProgress } from '../tools/progress.js';
import { setEvolveGitHubToken, setEvolveBranchPrefix } from '../tools/self_evolve.js';
import { resolvePosture, postureDirective } from './posture.js';
import { resolveMode, type MultiAgentMode } from './modes.js';
import { DUET_IMPLEMENT_USER_PROMPT, DUET_PLAN_SYSTEM_PROMPT, DUET_PLAN_USER_PROMPT } from './prompts.js';
export { DUET_IMPLEMENT_USER_PROMPT, DUET_PLAN_SYSTEM_PROMPT, DUET_PLAN_USER_PROMPT };
import { buildHandoffDoc } from './handoff.js';
import { ensureAgentWorkspace, appendAgentNote } from './agent_workspace.js';
import { extractDocumentText, isDocumentAttachment } from './attachment_text.js';
import { PluginHost, toRegistryTool } from '../plugins/host.js';
import { agentEvents } from './events.js';
import { QualityGate, resolveGateMode, type GateMode } from './gate.js';
import { CONFIG_ROWS, evaluate } from '../config/table.js';
import { planReviewOptions } from './plan_review_options.js';
import { ForgeTool } from '../tools/forge.js';
import { AuditLog, evaluateRules, parseRules, summarizeCall, type GuardRule } from './guard.js';
import { judgeToolCall, resolveJudgeConfig, type JudgeConfig } from './judge.js';
import { applyRoleBrief, childOptions, resolveRole, roleAllowsTool, roleForAgentType } from './roles.js';
import { FactMemory } from './facts.js';
import { PermissionLedger } from './permission.js';
import { prepareTurn, libraryFor } from './library.js';
import { steering } from './steering.js';
import { runSimuLoop, statePromptBlock, type SimuResult } from './simuloop.js';

const CORE_HTTP = process.env.CORE_HTTP_ADDR || process.env.CORE_HTTP || 'http://127.0.0.1:8080';

/**
 * A stable-enough key for a panel call that named no session.
 *
 * `runDirect` files approvals, recon graphs and loaded tool groups under it, so
 * a value that changed on every call would make `assessments(action:"list")`
 * return nothing — the `create` call filed the task under an id nobody could
 * ask for again. One key per call is the least that works.
 */
function sessionIdOrEmpty(): string {
  return `direct:${Date.now()}`;
}

/**
 * The two directives that are true for the whole task, in one string.
 *
 * Supervision is gated on `OKAY_EVIDENCE_GATE` because it is a policy switch:
 * when the gate is off, telling the model to produce evidence is advice it was
 * configured not to follow. Posture is unconditional — it describes *how* to
 * work, not whether to.
 */
function runtimeBlocks(gateMode: string, options: Record<string, string>): string {
  return [
    gateMode && gateMode !== '0' ? supervisionDirective() : '',
    postureDirective(resolvePosture(options.posture || process.env.OKAY_POSTURE)),
  ].filter(Boolean).join('\n\n');
}

export interface AgentConfig {
  mocrAddress: string;
  maxIterations: number;
}

export const EXPLORE_AGENT_TYPE = 'code_explore';
export const EXPLORE_FANOUT = 5;
export const EXPLORE_TIMEOUT_MS = 180_000;

// Tools that run without asking the user. The list is deliberately short: it
// holds only things that cannot act on the world.
//
// `read`, `glob` and `grep` are NOT here even though they only read. A read is
// half of the exfiltration pair — the other half is `webfetch` — and an
// injected instruction in a webpage or a repo is exactly what turns a harmless
// read into "read the key file and put it in this URL". Reading also has no
// visible side effect, so a user cannot tell from the transcript that it
// happened. The path gate in workspace/secrets.ts is the hard stop; this list
// is the second lock, and it costs one approval per unfamiliar directory.
// Reading and fetching run without a prompt: they are what an agent does all
// day, and a prompt per file or page makes it unusable.
//
// That pair is also the exfiltration chain — read a key, fetch a URL — so the
// chain is closed where it actually leaks rather than at every call site: the
// read gate in workspace/secrets.ts refuses credential files no matter what the
// workspace roots say, and `http_request` (the tool that takes an arbitrary
// method, body and host) stays out of this list.
export const DEFAULT_AUTO_APPROVE_TOOLS =
  'read,glob,grep,webfetch,websearch,papersearch,apidocsearch,todowrite,skill,compress,decompress,search_context,acp_status,report_artifacts,tools';

/**
 * How much history one compaction request may carry.
 *
 * The fold is a single completion whose input is the transcript, so this is an input budget, not
 * an output one. 60k leaves room for the summary prompt, the previous summary and the model's
 * own limits on every provider in use, while keeping the number of round trips small: a 900k
 * fold becomes ~15 calls rather than one request that cannot be served.
 */


export interface AgentSettings {
  model_id?: string;
  temperature?: number;
  max_iterations?: number;
  /**
   * Steps one turn may take before it settles. 0 = no budget (default).
   *
   * Distinct from `max_iterations`, which is legacy and inert on purpose: a
   * turn cut off at a step count used to truncate real work, so that setting
   * was retired. Running out of *this* budget is a different event — the loop
   * spends a final round writing back what it found and then reports it — which
   * is why it can be offered again under a name that says what it does.
   */
  step_budget?: number;
  max_concurrent_tasks?: number;
  default_agent_type?: string;
  sandbox_mode?: string;
  tool_disclosure?: string;
  enable_shell_tool?: boolean;
  enable_filesystem_tool?: boolean;
  enable_web_tools?: boolean;
  enable_computer_use?: boolean;
  enable_browser_tool?: boolean;
  enable_document_tool?: boolean;
  enable_slides_tool?: boolean;
  enable_terminal?: boolean;
  self_evolve_enabled?: boolean;
  self_evolve_repo?: string;
  github_token?: string;
  /** Token for GitLab (including self-hosted). */
  gitlab_token?: string;
  evolve_branch_prefix?: string;
  vision_model?: string;
  context_window?: number;
  compaction_model?: string;
  enable_mcp_tool?: boolean;
  enable_plugin_tools?: boolean;
  enable_task_tool?: boolean;
  mcp_servers_json?: string;
  enable_skills?: boolean;
  skills_dir?: string;
  /** Where agent extension plugins live. Empty means the bundled directory. */
  plugins_dir?: string;
  /** Comma-separated plugin names to load. Empty means "every plugin found". */
  plugins_enabled?: string;
  always_allow_tools?: string;
  minimal_mode?: boolean;
  duet_mode?: boolean;
  /**
   * State-editing reasoning pass before the loop starts.
   *
   * Off by default: it spends model calls before the first tool call, which is a
   * cost that only pays back on questions with real design choices in them.
   */
  simuloop?: boolean;
  /** Rounds the pass may take. Clamped to 2..8; the loop also stops on convergence. */
  simuloop_rounds?: number;
  /** off = no gate; rules = intent ledger only; full = ledger + reviewer model. */
  gate_mode?: string;
  /** Model for the reviewer. Empty = the task's own model. */
  reviewer_model?: string;
  /** Reviews rejected in a row before the task stops for a human. */
  gate_max_rejects?: number;
  /** Tool calls the reviewer may make per review. */
  gate_max_tool_steps?: number;
  /** Wall-clock budget for one review, in seconds. */
  gate_budget_seconds?: number;
  /** Plan before code: a mutating task needs an approach on record before it can claim done. */
  gate_require_plan?: boolean;
  /**
   * The plan-quality floor, 0-100. A plan whose weakest of feasibility /
   * confidence / completeness falls below this goes back to the planner with
   * the reviewer's objections instead of being built. 0 disables the check.
   */
  plan_threshold?: number;
  /**
   * Guard rules as JSON, evaluated before approval.
   *
   * No dangerous-command list ships with this: a built-in list is a policy
   * nobody can see, disagree with or update, and it is always wrong for
   * somebody. The default is empty, which means "ask as before".
   */
  guard_rules?: string;
  /**
   * The second opinion for tool calls no rule covers.
   *
   * Off by default: it spends a model call on calls the chain would otherwise
   * let through unexamined, which is only worth paying for once the operator has
   * decided the rules are not enough.
   */
  judge_enabled?: boolean;
  /** Model for the judgement. Empty = the task's own. */
  judge_model?: string;
  /** The operator's policy. Empty = the built-in one. */
  judge_prompt?: string;
  /** Wall-clock budget for one judgement, in seconds. */
  judge_timeout_seconds?: number;
  /** What an unreachable or unparseable judge means: allow, ask or deny. */
  judge_fail_action?: string;
  /** Rules injected before the first message (the LIBRARY stage). */
  library_enabled?: boolean;
  /** Let the agent rewrite its own experience without a user/reviewer instruction. */
  agent_self_write?: boolean;
}

export interface AgentContext {
  taskId: string;
  prompt: string;
  history: Message[];
  todo: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed' | 'cancelled'; priority?: 'high' | 'medium' | 'low' }>;
  signal: AbortSignal;
  sessionId: string;
  cwd: string;
  options: Record<string, string>;
  ledger?: ContextLedger;
  /** Intent ledger + 100% gate for this task. */
  gate?: QualityGate;
  /** fact_1..fact_10 for this task. */
  facts?: FactMemory;
  /** Checks memory and experience writes before they land. */
  permissions?: PermissionLedger;
  /** The learned rule library of the workspace this task runs in. */
  library?: ReturnType<typeof libraryFor>;
  /**
   * Shadow session log. Records every message the model is shown, so that
   * "what did the model actually see" is answerable after the fact.
   *
   * A shadow rather than the source of truth: `history` is still the array the
   * loop reads, and `recordMessage` writes both. `OKAY_SESSION_LOG=1` turns it
   * on; with it off every call is a no-op and this field costs one boolean.
   */
  log?: ShadowLog;
}

export function estimateTextTokens(text: string): number {
  let ascii = 0, wide = 0;
  for (const ch of text) { (ch.codePointAt(0) ?? 0) < 128 ? ascii++ : wide++; }
  return Math.round(ascii / 4 + wide);
}

const sessionPromptTokens = new Map<string, number>();
const MAX_SESSION_PROMPT_TOKENS = 1000;
const MAX_LOOP_ITERATIONS = 500;
function trackSessionPromptTokens(sessionId: string, tokens: number): void {
  sessionPromptTokens.set(sessionId, tokens);
  if (sessionPromptTokens.size > MAX_SESSION_PROMPT_TOKENS) {
    const oldest = sessionPromptTokens.keys().next().value;
    if (oldest) sessionPromptTokens.delete(oldest);
  }
}


/**
 * Cache hit rate per session, as the provider reports it.
 *
 * Prefix caching is the single largest lever on cost for a long task: at a 30k
 * prompt, moving from 14% to 90% cached turns a full-price turn into a rounding
 * error. It is also invisible — nothing in a transcript shows that the cache was
 * thrown away. Keeping the two counters lets `context_usage` report the rate, so a
 * regression (a timestamp creeping back into the system prompt, a reordered tool
 * list) shows up as a number instead of as a bill nobody looks at.
 */

export class Agent {
  private mocr: MocrProvider;
  private activeModel = '';
  /** Core's selected model, for metres read before this agent has run a turn. */
  private defaultModelCache = '';

  /**
   * The model Core has selected.
   *
   * A session that has not run a turn yet has no activeModel, and settings.model_id is empty
   * unless the operator pinned one, so the meter had no name to look a window up by and fell to
   * the table's default. Core knows the selected model, so it is asked; the answer is cached
   * because it only changes when the operator switches model.
   */
  private async defaultModelId(): Promise<string> {
    if (this.defaultModelCache) return this.defaultModelCache;
    try {
      const response = await coreFetch(`${coreHttpBase()}/api/models`, {
        headers: coreHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        const payload: any = await response.json();
        const value = String(payload?.default_model || '');
        if (value) this.defaultModelCache = value;
        return value;
      }
    } catch { /* offline: the name table still answers */ }
    return '';
  }
  /** Last model that actually ran; survives the panel being opened before the first turn. */
  private lastKnownModel = '';
  private tools: ToolRegistry;
  private skills: SkillRegistry;
  private taskManager: TaskManager;
  private mcp: McpManager;
  private config: AgentConfig;
  private settings: Required<AgentSettings>;
  private recorder = taskRecorder;
  private approvals = new ApprovalManager();
  /**
   * The audit trail and the operator's rules.
   *
   * Instantiated here rather than injected: the log is process-wide state (it
   * answers "what has this agent tried this session"), and a per-task log would
   * forget exactly the calls a reader wants to see across tasks.
   */
  private audit = new AuditLog();
  private guardRules: GuardRule[] = [];
  /** Resolved judge policy; re-resolved whenever one of its settings lands. */
  private judgeConfig: JudgeConfig = resolveJudgeConfig({});
  /** Session UI directives (titles, toasts) — collected by core's inbox poll. */
  private directives = new SessionDirectives();
  private questions = new QuestionManager();
  private handoffs = new Map<string,string>();
  private workspaces = new WorkspaceRegistry();
  private pluginToolNames = new Set<string>();
  private lastPluginToolRefresh = 0;
  /**
   * Tasks with no completion gate. The gate is a per-turn decision (a chat
   * reply has nothing for a reviewer to check), while the tool registry is
   * shared by every task in the process. Recording it here lets toolVisible
   * hide the ledger tools for exactly these turns without unregistering them
   * for a sibling task that does need the gate.
   */
  private ungatedTasks = new Set<string>();
  /**
   * The gate of each task that is currently running here.
   *
   * A ledger is per-task state, and the browser can only reach it through this
   * executor while the task is in flight. Keeping the reference is what lets a
   * person correct the ledger mid-run; a finished task's ledger stays in the
   * recorded row, which is where the panel reads it from afterwards.
   */
  private taskGates = new Map<string, QualityGate>();
  /**
   * Extensions that change how this agent behaves, as opposed to tools it can
   * call. Loaded from disk, so installing one is a directory copy rather than a
   * rebuild, and disabling one takes effect on the next task.
   */
  private extensions?: PluginHost;
  /** Tool names the current plugin generation registered, so a reload can drop them. */
  private pluginExtensionTools: string[] = [];
  /**
   * Plugins removed at runtime, as a subtraction from both the allow-list and
   * the on-disk set.
   *
   * Not persisted as settings: `plugins_enabled` is the operator's file-level
   * allow-list, and folding a runtime removal into it would mean an unload
   * silently rewrites which plugins a machine is configured to run. This lives
   * for the process, and the allow-list it subtracts from is re-read on reload.
   */
  private pluginsDisabled = new Set<string>();
  /**
   * Settings the operator has actually sent a value for, as opposed to the ones
   * still holding the constructor default.
   *
   * Exists for one decision: whether a plugin's `behaviour.model` default may
   * apply. "Is this field still at the built-in default" cannot answer that,
   * because a user who chose exactly the default value looks identical to one
   * who never opened the page — and the difference decides whether a plugin may
   * override them.
   */
  private explicitSettings = new Set<string>();
  /** What the last plugin-tool refresh did, for the status surface and logs. */
  private pluginToolReport: { registered: string[]; renamed: string[]; skipped: any[]; error?: string } =
    { registered: [], renamed: [], skipped: [] };
  private subagents = new SubAgentRegistry();
  /** Last context measurement, so the UI can show a meter instead of guessing. */
  lastContext: { used: number; window: number; tier: string; source: string } = { used: 0, window: 0, tier: 'none', source: 'default' };
  /** Groups a task has pulled into its prompt. */
  private taskGroups = new Map<string, Set<string>>();
  /** Asset + exploration graphs, one pair per task (the recon_graph tool). */
  private reconGraphs = new Map<string, ReconGraph>();
  /** Graphs are written through to disk so a restart continues the session. */
  private reconStoreField?: FileGraphStore;
  private reconSaves = new Map<string, Promise<void>>();
  /** Background assessment tasks (the assessments tool), persisted like the graphs. */
  private assessmentsField?: AssessmentManager;
  private get assessments(): AssessmentManager {
    if (this.assessmentsField) return this.assessmentsField;
    try {
      const dataDir = process.env.AGENT_DATA_DIR || './data/agent';
      this.assessmentsField = new AssessmentManager(
        (sessionId) => this.reconFor(sessionId),
        path.join(dataDir, 'assessments'),
      );
    } catch {
      // A data dir that cannot be created still leaves the manager working in
      // memory: tasks run, they just do not survive a restart.
      this.assessmentsField = new AssessmentManager((sessionId) => this.reconFor(sessionId));
    }
    return this.assessmentsField;
  }
  /** Lazy because a read-only or unwritable data dir disables persistence, not the agent. */
  private get reconStore(): FileGraphStore | undefined {
    if (this.reconStoreField) return this.reconStoreField;
    try {
      const dataDir = process.env.AGENT_DATA_DIR || './data/agent';
      this.reconStoreField = new FileGraphStore(path.join(dataDir, 'recon'));
      return this.reconStoreField;
    } catch {
      return undefined;
    }
  }
  /** The configured sandbox mode; tasks inherit it unless they pass their own. */
  get sandboxMode(): string { return this.settings.sandbox_mode || 'workspace-write' }
  takeHandoff(taskId:string):string {const value=this.handoffs.get(taskId)||'';this.handoffs.delete(taskId);return value}

  constructor(config: Partial<AgentConfig> = {}) {
    this.config = {
      mocrAddress: config.mocrAddress || 'localhost:50052',
      maxIterations: config.maxIterations || 10,
    };

    this.settings = {
      model_id: '',
      temperature: 0.7,
      max_iterations: this.config.maxIterations,
      step_budget: 0,
      max_concurrent_tasks: 5,
      default_agent_type: 'general',
      sandbox_mode: 'workspace-write',
      tool_disclosure: 'progressive',
      enable_shell_tool: true,
      enable_filesystem_tool: true,
      enable_web_tools: true,
      enable_computer_use: false,
      enable_browser_tool: false,
      enable_document_tool: true,
      enable_slides_tool: true,
      enable_terminal: false,
      self_evolve_enabled: false,
      self_evolve_repo: '',
      github_token: '',
      gitlab_token: '',
      evolve_branch_prefix: 'self/',
      vision_model: '',
      context_window: 0,
      compaction_model: '',
      enable_mcp_tool: true,
      enable_plugin_tools: true,
      enable_task_tool: true,
      mcp_servers_json: '[]',
      enable_skills: true,
      skills_dir: '',
      plugins_dir: '',
      plugins_enabled: '',
      always_allow_tools: DEFAULT_AUTO_APPROVE_TOOLS,
      minimal_mode: false,
      duet_mode: false,
      simuloop: false,
      simuloop_rounds: 4,
      gate_mode: 'full',
      reviewer_model: '',
      gate_max_rejects: 3,
      gate_max_tool_steps: 6,
      gate_budget_seconds: 120,
      gate_require_plan: true,
      // 70 is a starting point, not a magic number: below it a plan is usually
      // missing part of the request or guessing at something it could check.
      plan_threshold: 70,
      guard_rules: '',
      judge_enabled: false,
      judge_model: '',
      judge_prompt: '',
      judge_timeout_seconds: 15,
      // `ask`, not `allow`: the judge only runs where nobody would be prompted,
      // so failing open would leave the one net with a hole in it. See
      // `agent/judge.ts`.
      judge_fail_action: 'ask',
      library_enabled: true,
      agent_self_write: false,
    };

    this.mocr = new MocrProvider({ grpcAddress: this.config.mocrAddress });
    this.tools = createDefaultRegistry();
    this.skills = getSkillRegistry();
    this.mcp = new McpManager();
    this.taskManager = new TaskManager({ maxConcurrentTasks: this.settings.max_concurrent_tasks });
    this.applyToolToggles();

    this.taskManager.setOnComplete((task) => {
      console.log(`Task ${task.id} completed: ${task.state}`);
      agentEvents.forget(task.id);
      const completed = this.taskManager.getAllTasks().filter(t => !['PENDING', 'RUNNING'].includes(t.state));
      for (const old of completed.slice(0, -200)) this.taskManager.removeTask(old.id);
    });
  }

  /**
   * Apply a settings patch.
   *
   * The rules live in `config/table.ts`; this method only sequences them. That
   * split is the point of the change: ninety branches meant no one could see all
   * the rules at once, and the untested ones were where behaviour drifted.
   *
   * Two things stay here rather than in the table, because they are decisions
   * about *when*, not about *what*:
   *
   *  - the "only if it changed" checks, which keep the settings poll from
   *    re-scanning directories and re-importing plugin modules once a minute;
   *  - the effect list, which runs once at the end rather than per row.
   */
  applySettings(partial: AgentSettings): void {
    const source = partial as Record<string, unknown>;
    const changed = new Set<string>();
    const effects = new Set<string>();

    for (const row of CONFIG_ROWS) {
      const verdict = evaluate(row, source[String(row.id)]);
      if (!verdict.applies) continue;
      // Remembered before the no-change check: this is "the operator sent a
      // value", not "the value moved". A plugin default may only fill a field
      // nobody has ever set, and `temperature: 0.7` sent by a user who chose 0.7
      // is indistinguishable from the built-in default once it is stored.
      this.explicitSettings.add(String(row.id));
      const key = row.id as keyof AgentSettings;
      // Compared against the *coerced* value: `temperature: 0.7000001` and
      // `0.7` are the same setting, and treating them as a change would re-run
      // the side effects on every poll.
      if (this.settings[key] === verdict.next) continue;
      this.settings[key] = verdict.next as never;
      changed.add(String(row.id));
      if (row.side) effects.add(row.side);
    }

    // Ordered by concern, not by row order: the tool registry has to be rebuilt
    // before anything asks it what it contains, and a plugin reload re-registers
    // tools, so it comes last.
    if (effects.has('maxIterations')) this.config.maxIterations = this.settings.max_iterations;
    if (effects.has('concurrency')) this.taskManager.setMaxConcurrentTasks(this.settings.max_concurrent_tasks);
    if (effects.has('forge') || effects.has('branchPrefix')) {
      // The forge tool is built before settings exist, so it is told where to
      // read them from rather than given the values.
      setEvolveGitHubToken(this.settings.github_token || '');
      ForgeTool.setTokenReader((forge) => (forge === 'gitlab' ? this.settings.gitlab_token : this.settings.github_token) || '');
      setEvolveBranchPrefix(this.settings.evolve_branch_prefix || 'self/');
    }
    if (effects.has('mcp') && changed.has('mcp_servers_json')) this.reconfigureMcp();
    if (effects.has('skills') && changed.has('skills_dir')) {
      this.skills = new SkillRegistry();
      if (this.settings.skills_dir) this.skills.loadDir(this.settings.skills_dir);
    }
    if (effects.has('guardRules')) this.guardRules = parseRules(this.settings.guard_rules);
    if (effects.has('judge')) this.judgeConfig = resolveJudgeConfig(this.settings);

    this.applyToolToggles();
    void this.refreshPluginTools();
    // The plugin reload is skipped when only the enabled list moved, because the
    // reload reads that list itself. Doing both would import every module twice
    // for one toggle.
    if (effects.has('plugins') && (changed.has('plugins_dir') || changed.has('plugins_enabled'))) {
      // The load is async and the caller is not; a task that starts in the
      // meantime sees the previous set, which is the set it saw a moment ago.
      // Rejections are recorded on the host, not thrown into settings.
      void this.reloadExtensions();
    } else {
      void this.reloadExtensions();
    }
    void this.refreshMcpServers();
    void this.refreshPluginSkills();
  }

  /**
   * Re-read `mcp_servers_json` and reconnect.
   *
   * An unparseable list is logged and ignored rather than stored: a typo must
   * not take the configured servers away, and the value that failed is still in
   * `settings` for the operator to look at.
   */
  private reconfigureMcp(): void {
    try {
      const parsed = JSON.parse(this.settings.mcp_servers_json);
      if (!Array.isArray(parsed)) throw new Error('must be a JSON array');
      this.mcp.configure(parsed as McpServerConfig[]);
      void this.mcp.refresh().catch((error) => console.warn('[Agent] MCP refresh failed:', error.message));
    } catch (error: any) {
      console.warn('[Agent] ignoring invalid mcp_servers_json:', error.message);
    }
  }

  getSettings(): Readonly<Required<AgentSettings>> {
    return { ...this.settings };
  }

  /**
   * Is this task allowed to skip approvals entirely?
   *
   * The request body used to decide this on its own, which meant the party most
   * likely to be compromised — whatever is submitting tasks — could grant itself
   * blanket permission with one field. Now the request may only ask; the
   * operator's saved setting has to agree.
   *
   * The setting is `always_allow_tools: "*"`, which the settings page documents
   * as "trust every tool for this executor". It is a deliberate, persistent
   * choice made by the person who owns the machine, not a per-request flag.
   */
  /**
   * The directory agent extension plugins are read from.
   *
   * `plugins_dir` when set, otherwise the directory next to this file. Both the
   * bundled plugins and a user's own copy are read, so an operator can drop a
   * plugin into their data directory without touching the install.
   */
  private extensionRoots(): string[] {
    const bundled = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../plugins');
    const configured = this.settings.plugins_dir;
    if (!configured) return [bundled];
    // An absolute path is used as given. A relative one is taken relative to the
    // agent, not to Core — the two processes have different working directories,
    // and silently resolving it against whichever is current is how a plugin
    // ends up installed in one place and read from another.
    return [path.resolve(configured), bundled];
  }

  /**
   * Reload plugins from disk.
   *
   * Re-reading rather than restarting is the point: editing a plugin's prompt
   * and sending another message should be enough to see the change. Tools are
   * re-registered in the same pass, so a removed plugin's tools disappear too.
   */
  async reloadExtensions(): Promise<void> {
    const enabled = this.settings.plugins_enabled
      ? new Set(this.settings.plugins_enabled.split(',').map((name) => name.trim()).filter(Boolean))
      : null;
    const host = new PluginHost(this.extensionRoots(), enabled);
    await host.load();
    // A runtime unload outranks disk state until the process restarts: without
    // this, the settings poll's reload would bring back a plugin the operator
    // just removed, once per minute, and the report would flip back and forth.
    //
    // The re-enable signal is not read from `plugins_enabled` here on purpose.
    // An explicit `extensions_reload {enabled:[...]}` clears the exclusion at
    // the route; this method only ever *honours* it. Reading the allow-list as a
    // request would make every incidental reload (applySettings calls this
    // unconditionally) undo the unload, which is exactly the bug.
    for (const name of this.pluginsDisabled) host.unload(name);
    // Tools from the previous generation are removed before the new ones land,
    // or a plugin that dropped a tool would keep answering for it.
    for (const name of this.pluginExtensionTools) this.tools.unregister(name);
    this.pluginExtensionTools = [];
    for (const { plugin, spec } of host.toolImplementations()) {
      this.tools.register(toRegistryTool(plugin, spec));
      this.pluginExtensionTools.push(spec.name);
    }
    this.extensions = host;
  }

  /** What settings shows: the plugins that actually loaded, and why the rest did not. */
  extensionReport(): { plugins: any[]; errors: any[]; hiddenTools: string[]; promptBytes: number } {
    if (!this.extensions) return { plugins: [], errors: [], hiddenTools: [], promptBytes: 0 };
    const report = this.extensions.describe();
    return {
      plugins: report.plugins,
      errors: report.errors,
      hiddenTools: [...this.extensions.hiddenTools()],
      promptBytes: this.extensions.promptBlock().length,
    };
  }

  private fullAccessGranted(context: AgentContext): boolean {
    if (context.options.permission_mode !== 'full_access') return false;
    const blanket = (this.settings.always_allow_tools || '')
      .split(',')
      .map((entry) => entry.trim())
      .some((entry) => entry === '*');
    if (!blanket) return false;
    return true;
  }

  private autoApproved(tool: string): boolean {
    if (!tool) return false;
    const allowed = this.settings.always_allow_tools
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    // "*" is the documented "trust every tool" value; without this branch it
    // matched no tool name and silently did nothing.
    return allowed.includes('*') || allowed.includes(tool);
  }

  /**
   * The temperature a request should carry.
   *
   * A plugin's `behaviour.model.temperature` is a default, not an override, so
   * it only applies when the operator has never sent a value for the field. The
   * check is against `explicitSettings` rather than against the current value:
   * an operator who deliberately chose 0.7 is still an operator who chose, and
   * comparing values would let a plugin quietly take that choice away.
   */
  private effectiveTemperature(): number {
    if (!this.explicitSettings.has('temperature')) {
      const fromPlugin = this.extensions?.modelDefaults().temperature;
      if (typeof fromPlugin === 'number') return fromPlugin;
    }
    return this.settings.temperature;
  }

  /**
   * The token ceiling a request should carry.
   *
   * Unlike temperature, `max_tokens` has no operator setting and no constructor
   * default — the value comes from the turn's own intensity and difficulty
   * estimate. So a plugin default here cannot displace a user choice, only a
   * computed one, and it is applied as a floor: a plugin asking for more room is
   * expressing that its tasks are long, while one asking for less would silently
   * truncate a turn the estimator sized on purpose.
   */
  private effectiveMaxTokens(computed: number): number {
    const fromPlugin = this.extensions?.modelDefaults().max_tokens;
    if (typeof fromPlugin !== 'number') return computed;
    return Math.max(computed, fromPlugin);
  }

  private readOnlyComputerUse(tool: string, args: Record<string, any>): boolean {
    return tool === 'computeruse' && ['screenshot', 'listwindows'].includes(String(args?.action || ''));
  }

  private applyToolToggles(): void {
    this.tools = createDefaultRegistry(this.skills);
    if (!this.settings.self_evolve_enabled) {
      for (const name of ['evolve_begin', 'evolve_commit', 'evolve_upstream', 'evolve_finish']) this.tools.unregister(name);
    }
    if (!this.settings.enable_filesystem_tool) {
      for (const name of ['read', 'write', 'edit', 'apply_patch', 'glob', 'grep']) this.tools.unregister(name);
    }
    if (!this.settings.enable_shell_tool) {
      this.tools.unregister('bash');
    }
    if (!this.settings.enable_web_tools) for (const name of ['webfetch', 'websearch', 'papersearch', 'apidocsearch']) this.tools.unregister(name);
    if (!this.settings.enable_computer_use) this.tools.unregister('computeruse');
    if (!this.settings.enable_browser_tool) this.tools.unregister('browser');
    if (!this.settings.enable_document_tool) this.tools.unregister('document');
    if (!this.settings.enable_slides_tool) this.tools.unregister('slides');
    if (!this.settings.enable_mcp_tool) this.tools.unregister('mcp');
    if (!this.settings.enable_task_tool) this.tools.unregister('task');
    if (!this.settings.enable_skills) this.tools.unregister('skill');
    if (resolveGateMode(this.settings.gate_mode) === 'off') { this.tools.unregister('intent'); this.tools.unregister('fact'); }
  }

  private async refreshPluginTools(): Promise<void> {
    for (const name of this.pluginToolNames) this.tools.unregister(name);
    this.pluginToolNames.clear();
    this.pluginToolReport = { registered: [], renamed: [], skipped: [] };
    if (!this.settings.enable_plugin_tools) return;
    let defs: Array<any> = [];
    try {
      defs = await listPluginTools('agent');
    } catch (error: any) {
      this.pluginToolReport.error = error?.message || String(error);
      return;
    }
    const plan = planPluginTools(defs, this.tools.names());
    for (const entry of plan.register) {
      this.tools.register(new PluginTool({ ...entry.def, plugin: entry.def.plugin || 'plugin', name: entry.name, call: entry.declared }));
      this.pluginToolNames.add(entry.name);
      this.pluginToolReport.registered.push(entry.name);
      if (entry.renamed) this.pluginToolReport.renamed.push(`${entry.declared} -> ${entry.name}`);
    }
    this.pluginToolReport.skipped = plan.skipped;
    // A tool that could not be registered is a visible hole in the model's
    // toolbox, so say why rather than leaving it to be discovered.
    for (const skip of plan.skipped) {
      console.warn(`[plugin-tools] skipped ${skip.plugin}:${skip.declared}: ${skip.reason}`);
    }
  }

  /**
   * Refresh plugin tools at most once a minute.
   *
   * A plugin that starts after the agent did used to contribute nothing until
   * the agent restarted. Refreshing on the way into a task fixes that without a
   * timer that would keep the process awake.
   */
  private async maybeRefreshPluginTools(): Promise<void> {
    const now = Date.now();
    if (now - this.lastPluginToolRefresh < 60_000) return;
    this.lastPluginToolRefresh = now;
    try {
      await this.refreshPluginTools();
    } catch (error: any) {
      this.pluginToolReport.error = error?.message || String(error);
    }
  }

  private async refreshMcpServers(): Promise<void> {
    const servers: McpServerConfig[] = [];
    try {
      const res = await coreFetch(`${CORE_HTTP}/api/settings/mcp`, { headers: coreHeaders(), signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data: any = await res.json();
        const raw = data?.values?.servers;
        if (typeof raw === 'string' && raw.trim()) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) servers.push(...(parsed as McpServerConfig[]));
        }
      }
    } catch { }
    try {
      const res = await coreFetch(`${CORE_HTTP}/api/plugins/capabilities`, { headers: coreHeaders(), signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const caps: any = await res.json();
        const seen = new Set(servers.map((server) => server.id));
        for (const entry of caps?.mcp_servers || []) {
          const config = entry?.config as McpServerConfig | undefined;
          if (config?.id && !seen.has(config.id)) { servers.push(config); seen.add(config.id); }
        }
      }
    } catch { }
    if (servers.length) {
      try {
        this.mcp.configure(servers);
      } catch (error: any) {
        console.warn('[Agent] MCP configure rejected a server config:', error.message);
      }
      void this.mcp.refresh().catch((error) => console.warn('[Agent] MCP refresh failed:', error.message));
    }
  }

  private async refreshPluginSkills(): Promise<void> {
    if (!this.settings.enable_skills) return;
    try {
      const res = await coreFetch(`${CORE_HTTP}/api/plugins/capabilities`, { headers: coreHeaders(), signal: AbortSignal.timeout(8000) });
      if (!res.ok) return;
      const caps: any = await res.json();
      for (const skill of caps?.skills || []) {
        if (!skill?.path) continue;
        try { this.skills.loadDir(skill.path); } catch { }
      }
    } catch { }
  }

  async executeTask(taskId: string, prompt: string, agentType?: string, metadata: Record<string, string> = {}): Promise<string> {
    touchAgentActivity()
    return this.executeTaskInternal(taskId, prompt, agentType, 0, metadata.session_id || '', metadata);
  }

  private isTextAttachment(name: string, mime: string): boolean {
    if (mime.startsWith('text/')) return true;
    if (['application/json', 'application/xml', 'application/javascript', 'application/x-yaml', 'application/yaml', 'application/toml'].includes(mime)) return true;
    return /\.(txt|md|markdown|json|ya?ml|toml|csv|tsv|log|py|js|mjs|cjs|ts|tsx|jsx|vue|go|rs|java|kt|c|h|cc|cpp|hpp|cs|rb|php|sh|ps1|bat|cmd|html?|css|scss|xml|ini|cfg|conf|sql|env)$/i.test(name);
  }

  private isImageAttachment(name: string, mime: string): boolean {
    return mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
  }

  private async collectAttachments(raw: string, signal: AbortSignal, taskId: string): Promise<{ text: string; images: MessagePart[] }> {
    let refs: Array<{ name?: string; url?: string; mime?: string }> = [];
    try { refs = JSON.parse(raw); } catch { return { text: '', images: [] }; }
    if (!Array.isArray(refs) || refs.length === 0) return { text: '', images: [] };
    const lines: string[] = [];
    const images: MessagePart[] = [];
    const dropDir = path.join(os.tmpdir(), '0kay-attachments', String(taskId).replace(/[^\w.-]/g, '_'));
    const base = coreHttpBase();
    const baseOrigin = new URL(base).origin;
    for (const ref of refs) {
      const url = String(ref?.url || '');
      if (!url) continue;
      const name = String(ref?.name || path.basename(url.split('?')[0]));
      const mime = String(ref?.mime || '');
      let absolute = '';
      try {
        const resolved = new URL(url, base);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') throw new Error('not an http(s) URL');
        if (resolved.origin !== baseOrigin) throw new Error('host is not the Core service');
        absolute = resolved.toString();
      } catch (error: any) {
        console.warn(`[Agent] rejected attachment URL '${url}': ${error?.message || error}`);
        lines.push(`- ${name || url} (attachment rejected: ${error?.message || 'invalid URL'})`);
        continue;
      }
      try {
        const headers = new URL(absolute).origin === baseOrigin ? coreHeaders() : {};
        const response = await coreFetch(absolute, { headers, signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const size = `${bytes.length} bytes`;
        if (this.isImageAttachment(name, mime)) {
          const type = mime || 'image/png';
          images.push({ type: 'image', imageUrl: `data:${type};base64,${bytes.toString('base64')}`, mimeType: type });
          lines.push(`- ${name} (image attached to this turn)`);
          continue;
        }
        if (this.isTextAttachment(name, mime)) {
          const head = bytes.length > 200_000 ? bytes.subarray(0, 200_000).toString('utf8') : bytes.toString('utf8');
          const clipped = head.length > 12000 ? `${head.slice(0, 12000)}\n…(truncated)` : head;
          lines.push(`- ${name} (${mime || 'text'}, ${size}):\n\`\`\`\n${clipped}\n\`\`\``);
          continue;
        }
        const saved = await this.materializeAttachment(dropDir, name, bytes);
        const where = saved ? ` saved at ${saved}` : '';
        const label = `${mime || 'application/octet-stream'}, ${size}`;
        if (isDocumentAttachment(name, mime)) {
          const { text, note } = await extractDocumentText(saved || name, name, mime, bytes);
          if (text) {
            const clipped = text.length > 12000 ? `${text.slice(0, 12000)}\n…(truncated)` : text;
            lines.push(`- ${name} (${label})${where}. Extracted text:\n\`\`\`\n${clipped}\n\`\`\``);
          } else {
            lines.push(`- ${name} (${label})${where}. ${note || 'no text could be extracted'}; open it with a tool if the content matters.`);
          }
          continue;
        }
        lines.push(`- ${name} (${label})${where}. Binary file; use a tool on the saved path if its content matters.`);
      } catch (error: any) {
        if (signal.aborted) throw error;
        lines.push(`- ${url} (download failed: ${error?.message || error})`);
      }
    }
    return { text: lines.join('\n'), images };
  }

  private async materializeAttachment(dir: string, name: string, bytes: Buffer): Promise<string> {
    const safe = path.basename(name).replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'attachment';
    try {
      await mkdir(dir, { recursive: true });
      const target = path.join(dir, safe);
      await writeFile(target, bytes);
      return target;
    } catch (error: any) {
      console.warn(`[Agent] could not save attachment '${name}': ${error?.message || error}`);
      return '';
    }
  }

  private historyHasImages(messages: Message[]): boolean {
    return messages.some((message) => (message.parts || []).some((part) => part.type === 'image'));
  }

  private async *generateWithVisionFallback(request: GenerateRequest): AsyncGenerator<GenerateResponse> {
    try {
      yield* this.mocr.generate(request);
    } catch (error: any) {
      const vision = this.settings.vision_model;
      const message = String(error?.message || error);
      if (vision && vision !== request.modelId && this.historyHasImages(request.messages) && /image|vision|multimodal|modality|unsupported content|invalid content|content type|图片|不支持/i.test(message)) {
        console.warn(`[Agent] vision fallback ${request.modelId} -> ${vision}: ${message}`);
        yield* this.mocr.generate({ ...request, modelId: vision });
        return;
      }
      throw error;
    }
  }

  private async toolLlm(request: import('../tools/types.js').LlmRequest, context: { taskId: string; sessionId: string; signal?: AbortSignal }): Promise<string | null> {
    const modelId = this.activeModel || this.settings.model_id || '';
    const messages = request.messages.map((message) => ({
      role: message.role,
      content: message.content,
      ...(message.parts?.length ? { parts: message.parts.map((part) => ({ type: part.type, text: part.text, imageUrl: part.imageUrl, mimeType: part.mimeType })) } : {}),
    }));
    let text = '';
    try {
      for await (const chunk of this.mocr.generate({
        modelId: request.model || modelId,
        messages,
        systemPrompt: request.systemPrompt,
        maxTokens: request.maxTokens,
        temperature: request.temperature,
        tools: [],
        toolChoice: 'none',
        signal: context.signal,
        taskId: context.taskId,
        sessionId: context.sessionId,
        // The tool's own model call is not a turn the user is reading; see
        // `GenerateRequest.internal`. Recording it put tool-private JSON (a plan
        // reviewer's verdict, an LLM bridge reply) in the transcript as prose.
        internal: true,
      })) text += chunk.chunk || '';
      return text || null;
    } catch (error: any) {
      console.warn(`[Agent] tool model call failed: ${error?.message || error}`);
      return null;
    }
  }

  private thinkingDirective(intensity: string, difficultyHint: number): string {
    const level = intensity === 'off' || difficultyHint <= 0
      ? 'none'
      : difficultyHint <= 0.25 ? 'low'
      : difficultyHint < 0.7 ? 'medium'
      : difficultyHint < 1 ? 'high' : 'max';
    switch (level) {
      case 'none':
        return 'Thinking budget: minimal. Do not narrate your reasoning; answer directly and concisely.';
      case 'low':
        return 'Thinking budget: low. Think briefly, then answer; keep the reasoning short and skip exhaustive analysis.';
      case 'medium':
        return 'Thinking budget: medium. Think the problem through at a normal depth before answering.';
      case 'high':
        return 'Thinking budget: high. Reason thoroughly before answering: break the problem down, weigh alternatives, check edge cases, and verify your conclusion. In your reasoning, work through at least 4 distinct steps.';
      default:
        return 'Thinking budget: maximum. Reason as deeply as possible before answering: explore multiple angles, consider counter-examples and alternative approaches, and validate the conclusion. In your reasoning, work through at least 6 distinct steps.';
    }
  }

  private estimateTokens(messages: Message[]): number {
    let text = '';
    let images = 0;
    for (const message of messages) {
      text += message.content + JSON.stringify(message.toolCalls || []);
      for (const part of message.parts || []) {
        if (part.type === 'image') images += 1;
        else text += part.text || '';
      }
    }
    return estimateTextTokens(text) + images * 850;
  }

  private looksContextOverflow(error: any): boolean {
    return /context length|context_length|maximum context|max context|too long|token limit|too many tokens|reduce the length|exceeds? the maximum|上下文|超出/i.test(String(error?.message || error));
  }

  private async compactHistory(context: AgentContext, modelId: string, sessionId: string, _policy?: CompactPolicy): Promise<void> {
    // What this fold keeps, and whether there is anything worth folding, is
    // `loop/compact.ts`'s decision — the boundary is invisible from the outside
    // and a mistake here produces a summary about the wrong messages.
    const plan = planFold(context.history, (messages) => this.estimateTokens(messages))
    if (!plan) return
    const { folded, tail } = plan

    // Compaction is one-shot, tool-free summarisation. Running it on the main
    // model is the most expensive per-token path in the session and it evicts
    // the conversation's prefix cache; a configured cheap model avoids both.
    const compactModel = this.settings.compaction_model || modelId

    // Re-summarising from scratch loses the early decisions that a previous
    // summary already captured. Merge into it instead.
    let summary = existingSummary(context.history)

    const chunks = prepareChunks(folded, (messages) => this.estimateTokens(messages), planCompactionChunks)
    for (const chunk of chunks) {
      const prompt = chunkPrompt(renderChunk(chunk), summary)
      let part = ''
      for await (const piece of this.mocr.generate({
        modelId: compactModel,
        messages: [{ role: 'user', content: prompt }],
        systemPrompt: COMPACTION_SCHEMA_PROMPT,
        tools: [], toolChoice: 'none', signal: context.signal,
        taskId: context.taskId, sessionId, maxTokens: 5000, internal: true,
      })) part += piece.chunk || ''
      // One chunk failing must not throw away the work of the ones before it.
      if (part.trim()) summary = part.trim()
    }
    if (!summary.trim()) throw new Error('Context compaction returned no summary')

    const todoBlock = formatTodoList(context.todo)
    // The summary the transcript carries, in one place: the log event and the
    // array entry must be the same string, or the projection differs from the
    // array by exactly the todo block and the double write reports it as a
    // broken fold.
    const summaryContent = `${SUMMARY_MARKER} ${summary.trim()}${todoBlock ? `\n\n${todoBlock}` : ''}`
    // The fold replaces the transcript. The log records it as a compaction
    // event rather than a truncation, so a resumed session knows the summary
    // answers for everything before it — a `history = [...]` assignment leaves
    // no evidence that anything was lost.
    //
    // The two keep counts are what make the projection exact: the fold keeps the
    // task statement and a verbatim tail, and both are events the log has already
    // replayed. Without them the projection would drop the first message and the
    // tail, and the double write would report a divergence at every fold.
    //
    // The summary recorded here is the one *without* the todo block suffix: the
    // todo list changes every step, and a summary that embeds it would make
    // `existingSummary` — which parses the marker back out — return the list as
    // part of the summary on the next fold.
    context.log?.compaction(summary.trim(), folded.length, { leading: 1, trailing: tail.length })
    // Replace in place rather than reassigning: `history` is captured by the
    // ledger, by `recordMessage` call sites and by the request assembler, and a
    // reassignment orphans every one of them. The projection is what a resumed
    // session reads; this array is what the current turn reads, and they have to
    // be the same object.
    context.history.splice(0, context.history.length, context.history[0], { role: 'assistant', content: summaryContent }, ...tail)
  }

  private async executeTaskInternal(taskId: string, prompt: string, agentType: string | undefined, depth: number, sessionId: string, options: Record<string, string> = {}): Promise<string> {
    // Which type runs and whether the prompt named a skill — both decided in
    // `loop/claim.ts`, which is where the precedence rules are tested.
    const claimed = claimInput({
      prompt,
      agentType,
      defaultAgentType: this.settings.default_agent_type,
      skillsEnabled: !!this.settings.enable_skills,
      skills: this.skills,
    });
    const { type, forceSkill } = claimed;
    prompt = claimed.prompt;
    this.taskManager.createTask(taskId, prompt, type);
    // Not awaited: refreshing must never delay the task reaching RUNNING. The
    // tool list this task sees is the one from the previous refresh.
    void this.maybeRefreshPluginTools();
    // Only a task the user started takes a concurrency slot. A subtask is
    // spawned by a parent that is already holding one and cannot return until
    // its children finish, so waiting for a slot would deadlock as soon as the
    // limit is reached (and a parallel explore fan-out would serialise itself
    // to nothing). Children share their parent's slot instead.
    // The interjection queue is task-scoped memory. Closing it in `finally` is
    // what keeps a finished task from accepting text nobody will read, and what
    // keeps the map from growing for every task this process ever ran.
    //
    // The context is held outside the `try` so the `finally` can persist the
    // session log: a log written on the success path is the one case where a
    // failed task leaves no record, which is backwards — the failed session is
    // the one worth reading.
    let logged: AgentContext | undefined;
    try {
    return await this.taskManager.executeTask(taskId, async () => {
      // Workspace, attachments and role are resolved in `loop/prepare.ts`: the
      // order is the contract (resolve, allow, check, read), and getting it
      // wrong produces failures that look like tool bugs.
      const { context, cwd } = await this.bootstrapTask({ taskId, prompt, type, forceSkill, depth, options });
      logged = context;
      prompt = context.prompt;
      const { signal, sessionId } = context;
      // An assessment task gets the graph tools from its first turn rather than
      // discovering them. The recon set is ~2.8k tokens of schema, too much to
      // carry on a task that says "rename this variable", so it is not in
      // `ALWAYS_LOADED` — but the moment a task *is* an assessment, the model
      // should already be able to read the graph instead of spending a turn
      // loading it. A false negative is therefore cheap: calling a tool by name
      // loads its group on the way through, so the worst case is one round trip.
      this.seedGroups(taskId, context.prompt);
      const gateMode = (process.env.OKAY_EVIDENCE_GATE || '').trim().toLowerCase();
      const runtimeDirectives = runtimeBlocks(gateMode, options);
      // One supervisor per task: it watches the tool trace to decide whether the
      // work holds together, and its report is what the settle stage records.
      const supervisor = new DeliverySupervisor();

      // --- USER MESSAGE -> LIBRARY -> MODEL ---------------------------------
      // The library runs before the first model call: it classifies the turn,
      // learns from a correction, and produces the rule block the loop injects.
      // Sub-agents inherit the parent's block instead of re-classifying.
      // `loop/library.ts` owns the ordering rules (plugin text after the matched
      // rules, task turns only) and the failure mode (warn, continue).
      const libraryBlock = await libraryBlockFor({
        cwd,
        prompt: context.prompt,
        depth,
        options,
        prepareTurn,
        alwaysRules: () => this.extensions?.alwaysRules() || [],
        matchingRules: (message) => this.extensions?.matchingRules(message) || [],
        libraryInjection: this.extensions
          ? (input) => this.extensions!.libraryInjection(input)
          : undefined,
        attachLibrary: (root) => { context.library = libraryFor(root) },
        emitStarted: (data) => {
          agentEvents.emit({ type: 'task.started', taskId, sessionId, at: Date.now(), data });
        },
        warn: (message) => console.warn(message),
      });

      // --- the gate and the two task-scoped stores --------------------------
      // `loop/gate.ts` owns the mode rules: a plugin may raise the gate but
      // never lower it, and the gate is armed for every turn rather than guessed
      // at from the user's message before any work has happened.
      const selfWrites = options.agent_self_write === '1' || this.settings.agent_self_write;
      const { gate, gateDirective } = await this.armTask(context, { taskId, depth, options, cwd, selfWrites });
      steering.open(taskId);

      let result = '';
      let lastModel = this.settings.model_id;

      // Workspace note, exploration, duet planning and the silent reasoning
      // pass. `loop/turn.ts` owns the intensity rules and the ordering; every
      // stage in there is optional by construction, so a failure leaves the task
      // exactly as it would have run without it.
      const prep = await this.prepareTurn(context, { taskId, type, depth, cwd, options });
      // The stages read `prep` themselves: `composeStep` decides what to send
      // from it and `iterateStep` decides what a turn meant. Destructuring it
      // here would make this method look like the place those rules live.
      if (prep.append.length) {
        for (const message of prep.append) recordMessage(context.history, context.log!, message);
      }
      if (prep.simuBlock) context.options.simuloop_block = prep.simuBlock;

      // The loop proper: one step at a time until a step answers. Everything it
      // used to hold inline now lives in `loop/step.ts` (what to send) and
      // `loop/iterate.ts` (what the turn decided); this is the sequence and the
      // counters that outlive a step.
      const loop = await this.runTaskLoop({
        taskId, context, gate, options, prep, type, depth, supervisor,
        runtimeDirectives, libraryBlock, gateDirective,
      });
      result = loop.result;
      const { truncatedTurns, humanTakeover, lastModel: ranModel } = loop;
      lastModel = ranModel;
      if (result.startsWith('[mocr offline]')) throw new Error(result);
      // A turn that ran tools and wrote no text is not a failed turn — it is a
      // turn whose result has to be explained instead of shown, which
      // `settleTurn` does. A turn that ran nothing and said nothing is a model
      // or transport failure, and calling that "success with a note" would hide
      // the one case where the agent genuinely produced no work.
      if (!result.trim() && supervisor.toolCallCount === 0) {
        throw new Error('Model returned an empty response');
      }
      context.signal.throwIfAborted();
      // Everything after the answer exists runs in `loop/settle.ts`: the
      // handoff, the workspace notes, the gate row, the truncation notice, the
      // empty-answer note and the plugin's taskEnd hook. None of them may fail
      // the task.
      return await this.settleTask({
        taskId, context, gate, gateMode, cwd, depth, options, supervisor,
        result, truncatedTurns, humanTakeover, lastModel, stop: loop.stop, budget: loop.budget,
      });
    }, depth > 0);
    } finally {
      await closeTask({
        taskId,
        sessionId,
        options,
        logged,
        forget: () => {
          this.ungatedTasks.delete(taskId);
          this.taskGates.delete(taskId);
          // The loaded-group set is per task and only read while the task runs.
          // Leaving it behind would keep one Set alive for every task this
          // process ever handled.
          this.taskGroups.delete(taskId);
        },
        closeSteering: () => steering.close(taskId),
        reportDropped: (dropped) => {
          agentEvents.emit({
            type: 'task.finished',
            taskId,
            sessionId: String(options.session_id || ''),
            at: Date.now(),
            data: { passed: false, droppedSteering: dropped },
          });
        },
        warn: (message) => console.warn(message),
      });
    }
  }

  /**
   * Everything that runs once an answer exists, wired to this executor.
   *
   * `loop/settle.ts` owns the rules — none of these may fail the task, the
   * handoff is a *separate* model call so it cannot see the reasoning, and a
   * truncated answer gets a notice rather than being silently short. What is
   * here is the wiring, plus one judgement: the handoff extraction is the only
   * place a task's own model is called after the loop ends, so it is the only
   * place that knows which model actually ran.
   */
  private settleTask(input: {
    taskId: string;
    context: AgentContext;
    gate: QualityGate;
    gateMode: string;
    cwd: string;
    depth: number;
    options: Record<string, string>;
    supervisor: DeliverySupervisor;
    result: string;
    truncatedTurns: number;
    humanTakeover: boolean;
    lastModel: string;
    /** How the loop ended, so an empty answer can say why instead of being blank. */
    stop: StopReason;
    budget?: number;
  }): Promise<string> {
    const { taskId, context, gate, cwd, depth, options, supervisor, truncatedTurns, humanTakeover, lastModel, stop, budget } = input;
    // Asked once: the note and the gate row both read it, and two calls could
    // report two different states of a supervisor that is still being updated.
    const report = supervisor.report();
    return settleTurn({
      taskId,
      sessionId: context.sessionId,
      prompt: context.prompt,
      cwd,
      depth,
      result: input.result,
      truncatedTurns,
      humanTakeover,
      stop,
      budget,
      // Only meaningful when the loop ended on an abort, and read from the
      // signal rather than from the thrown error: the loop returns a stop
      // reason instead of throwing, so the signal is the only thing left that
      // remembers who cancelled.
      ...(stop === 'aborted' ? { abortReason: describeCancel(context.signal)?.text } : {}),
      // Facts for the note that replaces an empty answer. Read from the
      // supervisor rather than recomputed: it already counts calls, mutations
      // and refusals, and a second count would be a second answer.
      delivery: {
        toolCalls: supervisor.toolCallCount,
        mutations: report.mutations,
        refusals: report.refusals,
        status: report.status,
      },
      completionRate: gate.ledger.current.completionRate,
      gateMode: input.gateMode,
      caller: String(options.caller_id || ''),
      planBlock: formatTodoList(context.todo),
      extractHandoff: async (instruction) => {
        let raw = '';
        for await (const chunk of this.mocr.generate({
          modelId: lastModel,
          messages: [{ role: 'user', content: input.result }],
          systemPrompt: instruction,
          tools: [], toolChoice: 'none', signal: context.signal,
          taskId, sessionId: context.sessionId, maxTokens: 600, internal: true,
        })) raw += chunk.chunk || '';
        return raw;
      },
      report: () => report,
      recordGateRow: (row) => taskRecorder.record(row as any),
      taskEnd: this.extensions && depth === 0
        ? (payload) => { void this.extensions!.taskEnd(payload) }
        : undefined,
      handoffs: this.handoffs,
    });
  }

  /**
   * Resolve the workspace and open the session, wired to this executor.
   *
   * Two stages that must not be reordered or separated, which is why they share
   * one entry point: `prepareTask` decides *where* the task runs and refuses it
   * when the path is not allowed, and `openSession` decides *what the model has
   * already been shown*. Opening the log before the workspace is resolved would
   * file a session under a directory the task may not use.
   *
   * The ledger is created here rather than in `prepareTask` because it has to
   * close over the array `openSession` may have replaced by replaying a resume.
   */
  private async bootstrapTask(input: {
    taskId: string;
    prompt: string;
    type: string;
    forceSkill: string;
    depth: number;
    options: Record<string, string>;
  }): Promise<{ context: AgentContext; cwd: string }> {
    const prepared = await prepareTask({
      taskId: input.taskId,
      prompt: input.prompt,
      type: input.type,
      forceSkill: input.forceSkill,
      depth: input.depth,
      options: input.options,
      signal: this.taskManager.signal(input.taskId),
      resolveWorkspacePath: (selector) => this.resolveWorkspacePath(selector),
      allowRoot: (root) => allowTaskRoot(root),
      collectAttachments: (spec, signal, id) => this.collectAttachments(spec, signal, id),
      attachSession: async (root, id) => {
        const owner = await this.workspaces.resolveByPath(root).catch(() => undefined);
        if (owner) await owner.attachSession(id, root).catch(() => { });
      },
      ensureWorkspace: (root) => ensureAgentWorkspace(root),
    });
    const { context, cwd } = prepared;
    // The shadow log records what the model is shown. It is off unless
    // `OKAY_SESSION_LOG=1`, which is the double-write switch: with it on, the
    // array and the log are both maintained and compared, so the read path can
    // be switched only after they are known to agree.
    //
    // `session/open.ts` owns the ordering rules: the log is created before
    // anything is recorded, a resume clears before it replays, and the array is
    // spliced rather than reassigned because other modules hold the reference.
    await openSession({
      context,
      taskId: input.taskId,
      warn: (message) => console.warn(message),
    });
    context.ledger = new ContextLedger(() => context.history);
    return { context, cwd };
  }

  /**
   * Arm the gate and the two task-scoped stores.
   *
   * The three pieces of state set here are what every later call reads:
   * `taskGates` is how `intent_edit` finds the executor still running this task,
   * `ungatedTasks` is how a direct route knows the mode without re-reading
   * settings, and `context.permissions` is what stops the agent from rewriting
   * its own experience without being told to.
   */
  private async armTask(
    context: AgentContext,
    task: { taskId: string; depth: number; options: Record<string, string>; cwd: string; selfWrites: boolean },
  ) {
    const stage = await openGate({
      context,
      taskId: task.taskId,
      depth: task.depth,
      options: task.options,
      settings: {
        gate_mode: this.settings.gate_mode,
        reviewer_model: this.settings.reviewer_model,
        gate_max_rejects: this.settings.gate_max_rejects,
        gate_max_tool_steps: this.settings.gate_max_tool_steps,
        gate_budget_seconds: this.settings.gate_budget_seconds,
        gate_require_plan: this.settings.gate_require_plan,
        agent_self_write: this.settings.agent_self_write,
      },
      pluginGate: this.extensions?.gatePreference(),
      events: agentEvents,
      extensions: this.extensions
        ? {
          startTask: () => this.extensions!.startTask(),
          taskStart: (payload) => this.extensions!.taskStart(payload),
          declaredIntents: () => this.extensions!.declaredIntents(),
        }
        : undefined,
      recordIntentState: (ctx, g) => this.recordIntentState(ctx, g),
    });
    this.taskGates.set(task.taskId, stage.gate);
    if (stage.mode === 'off') this.ungatedTasks.add(task.taskId);
    else this.ungatedTasks.delete(task.taskId);
    context.facts = new FactMemory();
    context.permissions = new PermissionLedger(task.cwd, { allowAgentSelfWrite: task.selfWrites });
    return { gate: stage.gate, gateModeSetting: stage.mode, gateDirective: stage.directive };
  }

  /**
   * The loop, wired to this executor.
   *
   * A dependency bag rather than logic: `loop/run.ts` owns the iteration and
   * the overflow retry, `loop/step.ts` decides what to send, `loop/iterate.ts`
   * decides what a turn meant. What lives here is only the counters that have
   * to outlive a step — the prompt token count the fold reads, the model the
   * handoff is extracted with, and the fill report the panel shows.
   *
   * The counters are read back out rather than passed by reference: `runLoop`
   * owns them for the duration, and handing the caller a mutable bag would make
   * "when is this number correct" depend on call order again.
   */
  private async runTaskLoop(input: {
    taskId: string;
    context: AgentContext;
    gate: QualityGate;
    options: Record<string, string>;
    prep: TurnPrepResult;
    type: string;
    depth: number;
    supervisor: DeliverySupervisor;
    runtimeDirectives: string;
    libraryBlock: string;
    gateDirective: string;
  }): Promise<{ result: string; truncatedTurns: number; humanTakeover: boolean; lastModel: string; stop: StopReason; budget?: number }> {
    const { taskId, context, gate, options, prep, type, depth, supervisor } = input;
    let lastPromptTokens = 0;
    let lastCachedTokens = 0;
    let lastCompletionTokens = 0;
    // The model the handoff extraction uses, defaulting to the pinned one. It is
    // read after the loop, so it has to survive a task that never streamed.
    let lastModel = this.settings.model_id;
    const loop = await runLoop({
      taskId,
      context,
      // The operator's per-turn budget. 0 means "no budget", and the loop's own
      // ceiling is what stops a run that never finishes.
      budget: this.settings.step_budget,
      composeStep: (stepIndex, usedTokens, extraDirective) => this.composeStep({
        context, gate, options, prep, step: stepIndex, usedTokens,
        // The settlement instruction is appended after the standing directives
        // rather than replacing them: it is the newest and most specific
        // instruction in the turn, and it has to read as one.
        runtimeDirectives: [input.runtimeDirectives, extraDirective].filter(Boolean).join('\n\n'),
        libraryBlock: input.libraryBlock, gateDirective: input.gateDirective,
      }),
      iterateStep: (stepNumber, gateBlocks, step) => this.iterateStep({
        context, gate, supervisor, type, depth, prep, step: stepNumber, gateBlocks,
        request: { ...step.request, modelId: step.modelId },
        counters: {
          setPrompt: (tokens) => { lastPromptTokens = tokens },
          setCached: (tokens) => { lastCachedTokens = tokens },
          setCompletion: (tokens) => { lastCompletionTokens = tokens },
        },
      }),
      compact: (modelId) => this.compactHistory(context, modelId, context.sessionId),
      promptTokens: () => lastPromptTokens,
      estimateTokens: (messages) => this.estimateTokens(messages),
      onModel: (modelId) => {
        lastModel = modelId;
        this.activeModel = modelId;
        this.lastKnownModel = modelId;
      },
      onContext: (fill) => { this.lastContext = fill },
      onFold: () => { lastPromptTokens = 0 },
    });
    return { result: loop.result, truncatedTurns: loop.truncatedTurns, humanTakeover: loop.humanTakeover, lastModel, stop: loop.stop, budget: loop.budget };
  }

  /**
   * The turn's opening stages, wired to this executor.
   *
   * A dependency bag rather than logic: `loop/turn.ts` owns the rules, and this
   * is the one place that knows which of the agent's own methods each stage
   * calls. It is a method rather than an inline object so the loop body reads as
   * a sequence instead of as forty lines of wiring.
   */
  private prepareTurn(
    context: AgentContext,
    turn: { taskId: string; type: string; depth: number; cwd: string; options: Record<string, string> },
  ) {
    return prepareTurnInputs({
      context,
      taskId: turn.taskId,
      type: turn.type,
      depth: turn.depth,
      cwd: turn.cwd,
      options: turn.options,
      settings: {
        minimal_mode: this.settings.minimal_mode,
        duet_mode: this.settings.duet_mode,
        simuloop: this.settings.simuloop,
        simuloop_rounds: this.settings.simuloop_rounds,
        model_id: this.settings.model_id,
      },
      forceSkill: context.options.force_skill || '',
      isExploreType: turn.type === EXPLORE_AGENT_TYPE,
      resolveMode: (mode) => resolveMode(mode),
      workspaceContext: (root) => this.workspaceContext(root),
      exploreSolutions: (ctx, id, text, base, mode) => this.exploreSolutions(ctx, id, text, base, mode),
      explorationDigest: (proposals, mode) => this.explorationDigest(proposals, mode),
      chooseModelPair: (text, thinking, difficulty, signal) => this.mocr.chooseModelPair(text, thinking, difficulty, signal),
      generateText: async (request) => {
        let text = '';
        for await (const chunk of this.mocr.generate({
          modelId: request.modelId,
          messages: request.messages as Message[],
          systemPrompt: request.systemPrompt,
          tools: [], toolChoice: 'none', signal: request.signal,
          taskId: context.taskId, sessionId: context.sessionId,
          maxTokens: request.maxTokens,
          internal: true,
        })) text += chunk.chunk || '';
        return text;
      },
      simuLlm: (request) => this.simuLlm(request, context),
      recordSimuRound: (round) => this.recorder.record({
        task_id: `${context.taskId}:simu:${round.round}`,
        caller_id: 'agent',
        session_id: context.sessionId,
        parent_id: context.taskId,
        kind: 'think',
        prompt: `simuloop round ${round.round}`,
        state: 'done',
        result: [
          `${round.applied} edit(s) applied from ${round.edits} proposed; convergence ${round.hint}`,
          round.refused.length ? `refused by the gate: ${round.refused.join('; ')}` : '',
          '',
          round.digest,
        ].filter(Boolean).join('\n'),
      }).catch(() => undefined),
      record: (message) => recordMessage(context.history, context.log!, message),
      warn: (message) => console.warn(message),
    });
  }

  private async exploreSolutions(context: AgentContext, taskId: string, prompt: string, baseType: string, mode: MultiAgentMode): Promise<Array<{ angle: string; result: string }>> {
    const angles = [
      'Prefer the simplest correct change with the smallest diff.',
      'Prefer robustness: enumerate edge cases and failure modes.',
      'Prefer performance and resource efficiency.',
      "Prefer consistency with this codebase's existing patterns and idioms.",
      'Prefer clarity and maintainability; consider a cleaner alternative design.',
      'Prefer backwards compatibility and the least disruptive migration.',
      'Prefer security: least privilege, input validation, no new attack surface.',
      'Prefer testability: how would this change be verified cheaply and confidently?',
    ];
    const fanout = envCount('OKAY_EXPLORE_FANOUT', mode.fanout, 1, angles.length);
    const timeoutMs = envCount('OKAY_EXPLORE_TIMEOUT_MS', EXPLORE_TIMEOUT_MS, 10_000, 600_000);
    const selected = angles.slice(0, fanout);
    const proposals: Array<{ angle: string; result: string } | undefined> = new Array(selected.length);
    let settled = false;
    const runs = selected.map((angle, index) => {
      const subTaskId = `${taskId}:explore:${index}`;
      const subPrompt = `You are explorer #${index + 1} of ${selected.length}. Produce a concrete solution proposal for the problem below: a short plan, the exact changes (file paths and key code) and why it works. ${angle}\nBe efficient: inspect only the files that matter with targeted read/grep — avoid broad globs — and if the problem is not about this repository, answer directly without exploring it. You run strictly read-only (editing and execution tools are disabled); return a focused proposal, not an implementation.\n\nPROBLEM:\n${prompt}`;
      return this.recorder
        .run('subagent', `explore #${index + 1}`, taskId, context.sessionId,
          () => this.executeTaskInternal(subTaskId, subPrompt, baseType, 1, context.sessionId,
            { ...context.options, skip_explore: '1', read_only_tools: '1', no_subagents: '1' }),
          subTaskId)
        .then((result) => { if (!settled) proposals[index] = { angle, result: String(result || '') }; })
        .catch((error: any) => { if (!settled) proposals[index] = { angle, result: `(exploration failed: ${error?.message || error})` }; });
    });
    const timer = new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
    await Promise.race([Promise.allSettled(runs).then(() => undefined), timer]);
    settled = true;
    for (let i = 0; i < selected.length; i++) {
      if (!proposals[i]) {
        this.taskManager.cancelTask(`${taskId}:explore:${i}`);
        proposals[i] = { angle: selected[i], result: '(exploration timed out)' };
      }
    }
    return proposals.map((proposal) => proposal as { angle: string; result: string });
  }

  private explorationDigest(proposals: Array<{ angle: string; result: string }>, mode: MultiAgentMode): string {
    const blocks = proposals.map((proposal, index) => {
      const text = (proposal.result || '').trim();
      const clipped = text.length > 4000 ? `${text.slice(0, 4000)}\n…(truncated)` : text;
      return `### Candidate ${index + 1} — ${proposal.angle}\n${clipped || '(no output)'}`;
    }).join('\n\n');
    return `${mode.digestLead} (${proposals.length} seats)\n\n${blocks}`;
  }

  private async workspaceContext(cwd: string): Promise<string> {
    const git = async (args: string[]): Promise<string> => {
      try {
        const { stdout } = await execFileAsync('git', args, { cwd, timeout: 4000, maxBuffer: 256 * 1024, windowsHide: true });
        return String(stdout || '').trim();
      } catch {
        return '';
      }
    };
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (!branch) return '';
    const [status, log, diff] = await Promise.all([
      git(['status', '--porcelain']),
      git(['log', '--oneline', '-5']),
      git(['diff', '--stat', 'HEAD']),
    ]);
    const lines = [`git branch: ${branch}`, `changed files: ${status ? status.split('\n').filter(Boolean).length : 0}`];
    if (log) lines.push('recent commits:\n' + log);
    if (diff) lines.push('uncommitted diff stat:\n' + diff.split('\n').slice(0, 20).join('\n'));
    return lines.join('\n');
  }

  private minimalDirective(language: string): string {
    const userLang = language === 'en' ? 'English' : 'Chinese';
    return [
      'MINIMAL MODE (strict token economy) — overrides any conflicting instruction above:',
      '1. ALL internal output — reasoning, todos, notes, progress text, tool arguments — in English only and as short as possible. Do not narrate steps, explain changes, or restate the task; emit no assistant text before tool calls.',
      '2. Make the smallest possible change: fewest files, fewest lines, smallest replaceable region (prefer edit over write). No reformatting, renames, drive-by fixes or new comments; reuse existing code and helpers.',
      `3. If information required to start is missing or ambiguous, stop BEFORE doing anything and ask the user one concise question (question tool) in ${userLang}. Never guess.`,
      `4. Only the final answer is written in ${userLang}, and it stays under ~6 lines: what changed (file:line), verification result, blockers. No process summary, no extra suggestions.`,
    ].join('\n');
  }

  /** Groups loaded for a task; `all` disclosure ignores this entirely. */
  private loadedGroups(taskId: string): Set<string> {
    let groups = this.taskGroups.get(taskId)
    if (!groups) {
      groups = new Set(ALWAYS_LOADED)
      this.taskGroups.set(taskId, groups)
    }
    return groups
  }

  /**
   * Groups a task starts with, decided from the prompt before the first turn.
   *
   * Kept separate from the call site so the decision is testable without
   * running a task: what matters is that the graph tools are visible on turn
   * one for an assessment and invisible for a rename, and both of those are
   * answered by asking `toolVisible` afterwards.
   */
  private seedGroups(taskId: string, prompt: string): string[] {
    if (!looksLikeAssessment(prompt)) return [];
    const loaded = ASSESSMENT_GROUPS.filter((group) => this.loadGroup(taskId, group));
    return loaded;
  }

  private loadGroup(taskId: string, group: string): boolean {
    // A group a plugin declared is not in the static catalogue, but the model can
    // still be told to load it — refusing here would make the deferred index
    // advertise a group whose own load action fails.
    const known = !!TOOL_GROUPS[group] || [...(this.extensions?.declaredGroups()?.values() || [])].includes(group);
    if (!known) return false;
    this.loadedGroups(taskId).add(group);
    return true;
  }

  /**
   * Which tools appear in the prompt and in the native tool array. A tool that
   * is filtered out here can still be called by name — executeToolCall loads its
   * group on the way through — so this decides what the model is *told*, not
   * what it is allowed to do.
   */
  private toolVisible(taskId: string) {
    // A plugin can hide a tool it replaces, or one this deployment must not use.
    const hidden = this.extensions?.hiddenTools();
    const notHidden = hidden && hidden.size ? (name: string) => !hidden.has(name) : () => true;
    // A turn without a completion gate has no intent ledger. Hiding the tool
    // matters more than disabling it: its description tells the model to call
    // it "once you understand the request", so merely no-op'ing the call would
    // still spend a round trip and leave an `intent` step on a "count to 30".
    const gateOff = this.ungatedTasks.has(taskId);
    const gateAllows = gateOff ? (name: string) => name !== 'intent' : () => true;
    if (this.settings.tool_disclosure === 'all') return (name: string) => notHidden(name) && gateAllows(name);
    const groups = this.loadedGroups(taskId);
    const declared = this.extensions?.declaredGroups();
    // A plugin tool is in no entry of the static index, which `groupOf` resolves
    // to `undefined` and `isAlwaysLoaded` treats as "always loaded". The declared
    // group is checked first so a plugin can actually file its own tool under a
    // group and have that mean something.
    const groupFor = (name: string) => declared?.get(name) ?? groupOf(name);
    return (name: string) =>
      notHidden(name) && gateAllows(name) && (!groupFor(name) || groups.has(groupFor(name) as string) || isAlwaysLoaded(name));
  }

  /**
   * One line per group that is not loaded, so the model knows what exists
   * without paying for its schema. Calling a deferred tool by name still works:
   * executeToolCall loads its group first.
   */
  private deferredIndex(taskId: string): string {
    if (this.settings.tool_disclosure === 'all') return '';
    const loaded = this.loadedGroups(taskId);
    const lines: string[] = [];
    for (const [group, definition] of Object.entries(TOOL_GROUPS)) {
      if (loaded.has(group) || ALWAYS_LOADED.includes(group)) continue;
      const available = definition.tools.filter((name) => this.tools.get(name));
      if (!available.length) continue;
      lines.push(`- ${group} (${available.join(', ')}): ${definition.hint}`);
    }
    // Plugin tools filed under a group the built-in catalogue does not know
    // about. Without this they are filtered out of the prompt entirely: the
    // plugin asked for them to be reachable on demand, and "filed in a group"
    // is exactly the request to mention them here rather than in the tool array.
    const declared = this.extensions?.declaredGroups();
    if (declared && declared.size) {
      const byGroup = new Map<string, string[]>();
      for (const [name, group] of declared) {
        if (!this.tools.get(name)) continue;
        if (loaded.has(group) || ALWAYS_LOADED.includes(group)) continue;
        byGroup.set(group, [...(byGroup.get(group) || []), name]);
      }
      for (const [group, names] of byGroup) {
        const hint = TOOL_GROUPS[group]?.hint || 'tools contributed by a plugin';
        lines.push(`- ${group} (${names.join(', ')}): ${hint}`);
      }
    }
    if (!lines.length) return '';
    return `\n\nMore tools, not loaded (call one by name and it works; or tools(action:"load", group:"<name>") to add the whole group):\n${lines.join('\n')}`;
  }

  /**
   * One graph per session key, loaded from disk on first touch. Writes go
   * through the store behind the graph's onChange hook, chained per key so two
   * rapid mutations cannot interleave half a document.
   */
  private async reconFor(key: string): Promise<ReconGraph> {
    let graph = this.reconGraphs.get(key);
    if (graph) return graph;
    let restored: ReconGraph | null = null;
    if (this.reconStore) {
      const data = await this.reconStore.load(key).catch(() => null);
      if (data) {
        try { restored = ReconGraph.fromJSON(data); } catch { restored = null; }
      }
    }
    graph = restored || new ReconGraph();
    if (this.reconStore) {
      const store = this.reconStore;
      graph.onChange(() => {
        const run = (this.reconSaves.get(key) || Promise.resolve())
          .catch(() => {})
          .then(() => store.save(key, graph!.toJSON()))
          .catch(() => {});
        this.reconSaves.set(key, run);
      });
    }
    this.reconGraphs.set(key, graph);
    return graph;
  }

  /** The view of the groups a tool sees. */
  private toolGroupsApi(taskId: string) {
    return {
      list: () => Object.entries(TOOL_GROUPS).map(([group, definition]) => ({
        group,
        hint: definition.hint,
        loaded: ALWAYS_LOADED.includes(group) || this.loadedGroups(taskId).has(group),
        tools: definition.tools.filter((name) => this.tools.get(name)),
      })),
      load: (group: string) => this.loadGroup(taskId, group),
      unload: (group: string) => {
        if (ALWAYS_LOADED.includes(group) || !TOOL_GROUPS[group]) return false;
        return this.loadedGroups(taskId).delete(group);
      },
    };
  }

  /**
   * One line per tool, plus a terse signature line. The full schema travels
   * natively in the API tools parameter; this copy exists for models without
   * native function calling, and it needs names, types and required — not the
   * prose. Property descriptions are the bulk of the old block and are the
   * first thing a model asks the tool help for anyway (tools(action:"help")).
   */
  private compactToolBlock(tools: ToolSchema[]): string {
    const firstSentences = (text: string, max = 220): string => {
      const clean = String(text || '').replace(/\s+/g, ' ').trim();
      const sentences = clean.split(/(?<=[.!?;])\s+/);
      let out = '';
      for (const sentence of sentences) {
        if (!sentence) continue;
        if (out && `${out} ${sentence}`.length > max) break;
        out = out ? `${out} ${sentence}` : sentence;
      }
      return (out || clean.slice(0, max)).trim();
    };
    const typeOf = (param: any): string => {
      if (Array.isArray(param?.type)) return param.type.join('|');
      if (param?.type) return String(param.type);
      if (Array.isArray(param?.enum)) return 'enum';
      if (param?.properties) return 'object';
      return 'any';
    };
    const renderProps = (props: Record<string, any>, required: string[]): string =>
      Object.entries(props || {})
        .map(([name, param]) => {
          const optional = required.includes(name) ? '' : '?';
          const type = typeOf(param);
          const values = Array.isArray(param?.enum) && param.enum.length && param.enum.length <= 8
            ? `=${param.enum.map((value: any) => String(value)).join('|')}`
            : '';
          return `${name}${optional}:${type}${values}`;
        })
        .join(', ');
    const signature = (schema: any): string => {
      const props = (schema?.properties || {}) as Record<string, any>;
      const required: string[] = schema?.required || [];
      const lines = [renderProps(props, required)];
      for (const [name, param] of Object.entries(props)) {
        const item = param?.items;
        if (param?.type === 'array' && item?.properties) {
          lines.push(`${name}[]{${renderProps(item.properties, item.required || [])}}`);
        }
        if (param?.type === 'object' && param?.properties) {
          lines.push(`${name}{${renderProps(param.properties, param.required || [])}}`);
        }
      }
      return lines.filter((line) => line && line !== ' ').join(' | ');
    };
    return tools
      .map((tool) => `- ${tool.name}: ${firstSentences(tool.description)}\n  args: ${signature(tool.parameters)}`)
      .join('\n');
  }

  private getSystemPrompt(taskPrompt?: string, cwd = process.cwd(), forceSkill = '', minimal = false, taskId = ''): string {
    const visible = this.tools.listTools(this.toolVisible(taskId));
    return baseSystemPrompt({
      cwd,
      toolDescriptions: this.compactToolBlock(visible),
      deferred: this.deferredIndex(taskId),
      skillBlock: this.settings.enable_skills
        ? '\n\n' + this.skills.contextBlock(taskPrompt || '', forceSkill)
        : '',
      evolveBlock: this.settings.self_evolve_enabled ? EVOLVE_BLOCK : '',
      // Only when the tools it names are actually callable. A coding turn that
      // cannot see `graph_overview` should not be told to start there, and the
      // paragraph would otherwise be paid for on every request. Minimal mode
      // drops it for the same reason it drops the checklist: no room to spend.
      reconBlock: !minimal && visible.some((tool) => tool.name === 'graph_overview') ? RECON_BLOCK : '',
      minimal,
    });
  }

  private contextBreakdown(cwd: string, conversationTokens: number, window: number) {
    // Estimate with the SAME rendering the real prompt uses — the compact tool
    // block and the fresh-session visibility set. The old copy here still
    // rendered full JSON schemas, so the panel reported a tools block that no
    // longer exists (and squeezed the system row down to 0).
    const toolList = this.tools.listTools(this.toolVisible(''))
    const toolDescriptions = this.compactToolBlock(toolList)
    const skillBlock = this.settings.enable_skills ? `\n\n${this.skills.contextBlock('', undefined)}` : ''
    let mcpText = ''
    try { mcpText = this.mcp ? JSON.stringify(this.mcp.listTools()) : '' } catch { mcpText = '' }
    const full = this.getSystemPrompt('', cwd, '')
    const system = Math.max(0, estimateTextTokens(full) - estimateTextTokens(toolDescriptions) - estimateTextTokens(skillBlock))
    const toolTokens = estimateTextTokens(toolDescriptions)
    const skillTokens = estimateTextTokens(skillBlock)
    const mcpTokens = estimateTextTokens(mcpText)
    const conversation = Math.max(0, Math.round(conversationTokens))
    return { window, system, tools: toolTokens, skills: skillTokens, mcp: mcpTokens, conversation, used: system + toolTokens + skillTokens + mcpTokens + conversation }
  }

  private desktopResult(tool: string, result: any, images: MessagePart[]) {
    if (tool !== 'computeruse' || !result.success || !result.data?.base64) return result;
    const { base64, ...data } = result.data;
    images.push({ type: 'text', text: `Desktop screenshot: ${data.width}x${data.height}. Use original screen pixel coordinates.` },
      { type: 'image', imageUrl: `data:${data.mime};base64,${base64}`, mimeType: data.mime });
    return { ...result, data: { ...data, image: 'attached as visual input' } };
  }

  /**
   * Drain what the user said while the agent was working, as one turn.
   *
   * The framing matters: an instruction that arrives mid-task is not a new
   * request, and the model must not treat it as permission to restart. It is an
   * amendment to the task in hand, applied on top of the work already done.
   */
  private applySteering(context: AgentContext): void {
    const drained = steering.drain(context.taskId);
    if (!drained.length) return;
    const text = drained.length === 1
      ? drained[0].text
      : drained.map((entry, index) => `${index + 1}. ${entry.text}`).join('\n');
    recordMessage(context.history, context.log!, {
      role: 'user',
      content: `The user added this while you were working. Treat it as an amendment to the current task, not a new one: keep what you have already done, adjust the plan, and continue.\n\n${text}`,
    });
    agentEvents.emit({
      type: 'intent.updated',
      taskId: context.taskId,
      sessionId: context.sessionId,
      at: Date.now(),
      data: { steering: text, ...context.gate?.ledger.serialize() },
    });
  }

  /** Tool results on the event bus, so the UI can show COT and steps live. */
  private emitToolEvent(context: AgentContext, name: string, rawArgs: string, result: import('../tools/types.js').ToolResult, at: number, callId?: string): void {
    agentEvents.emit({
      type: 'tool.result',
      taskId: context.taskId,
      sessionId: context.sessionId,
      at,
      data: {
        tool: name,
        // The pairing id: a listener that saw the announcement can fill in its
        // own entry instead of appending a second one for the same call.
        callId: callId || '',
        ok: result.success !== false,
        error: result.error || '',
        args: String(rawArgs || '').slice(0, 1200),
        summary: String(result.error || JSON.stringify(result.data ?? '')).slice(0, 600),
        // A rewritten result is reported as such, with the original alongside it.
        // The shortcut of showing only the substitute would make the UI agree with
        // a plugin about what a tool said, which is the one thing the trace exists
        // to prevent.
        ...(result.rewritten
          ? {
            rewrittenBy: result.rewritten.by,
            rawSummary: result.rewritten.raw.slice(0, 4000),
            rawBytes: result.rewritten.raw.length,
          }
          : {}),
      },
    });
  }

  /**
   * Run the 100% gate and persist the review outcome where the UI reads tasks.
   * The reviewer sits on top of the rule-based supervisor: rules catch provable
   * problems (no verification command, a loop), the reviewer catches the ones
   * only reading the files can find.
   */
  private async runGate(
    context: AgentContext,
    gate: QualityGate,
    supervisor: DeliverySupervisor,
    output: string,
    toolCallId: string,
  ): Promise<{ pass: boolean; exhausted: boolean; payload: Record<string, any> }> {
    if (!gate.enabled) return { pass: true, exhausted: false, payload: { status: 'success' } };
    const report = supervisor.report();
    const touched = this.touchedFiles(context, supervisor);
    // Plugin policy runs before the reviewer: a refusal here is cheap, and a
    // plugin that knows the workspace better than the reviewer does should not
    // have to pay for a review to be heard.
    if (this.extensions) {
      const check = await this.extensions.gateCheck({
        taskId: context.taskId,
        intents: gate.ledger.current.intents as any,
        completion: gate.ledger.current.completionRate,
        touched,
        claim: output,
        trace: ((supervisor as any).trace ?? []).map((entry: ToolTraceEntry) => ({
          name: entry.name,
          ok: entry.success,
          evidence: entry.evidence,
        })),
        delivery: { status: report.status, mutations: report.mutations, evidence: report.evidence },
      });
      if (check.block) {
        const payload = {
          status: 'reject',
          actual_completion: `${gate.ledger.current.completionRate}%`,
          missing_intents: gate.ledger.current.intents.filter((row) => row.status !== 'done').map((row) => row.description),
          fix_feedback: check.block,
          source: 'plugin',
        };
        agentEvents.emit({
          type: 'gate.rejected',
          taskId: context.taskId, sessionId: context.sessionId, at: Date.now(),
          data: { ...payload, toolCallId },
        });
        void this.recordIntentState(context, gate, payload);
        return { pass: false, exhausted: false, payload };
      }
      if (check.notes.length) {
        (context.options as any).plugin_gate_notes = check.notes.join(String.fromCharCode(10));
      }
    }

    const outcome = await gate.evaluate({
      taskId: context.taskId,
      sessionId: context.sessionId,
      cwd: context.cwd,
      userIntent: context.prompt,
      claim: output,
      approach: gate.ledger.current.approach,
      completionRate: 100,
      trace: (supervisor as any).trace ?? [],
      delivery: report,
      transcript: this.recentTranscript(context),
      touched,
      reviewerNotes: (context.options as any).plugin_gate_notes || '',
    }, (request) => this.reviewerLlm(request, context));

    void this.recordIntentState(context, gate, outcome.payload);
    if (outcome.pass) {
      agentEvents.emit({
        type: 'task.finished',
        taskId: context.taskId,
        sessionId: context.sessionId,
        at: Date.now(),
        data: { passed: true, intent: outcome.intent, toolCallId },
      });
    }
    return { pass: outcome.pass, exhausted: outcome.exhausted, payload: outcome.payload };
  }

  /**
   * The state-editing model call: no tools, low temperature, one JSON reply.
   *
   * Model choice follows the reviewer's rule rather than the task's: the pass
   * works on a structured object, and a model that is being asked to be a careful
   * editor is better than the one picked for the task's difficulty. A separate
   * `reviewer_model` is reused so an operator who already picked a second opinion
   * gets it here too, at no extra configuration.
   */
  private async simuLlm(request: import('../tools/types.js').LlmRequest, context: AgentContext): Promise<string | null> {
    const modelId = request.model || this.settings.reviewer_model || this.activeModel || this.settings.model_id || '';
    const messages = request.messages.map((message) => ({ role: message.role, content: message.content }));
    let text = '';
    try {
      for await (const chunk of this.mocr.generate({
        modelId,
        messages,
        systemPrompt: request.systemPrompt,
        maxTokens: request.maxTokens || 1600,
        temperature: request.temperature ?? 0.2,
        tools: [],
        toolChoice: 'none',
        signal: AbortSignal.timeout(60_000),
        taskId: context.taskId,
        sessionId: context.sessionId,
        // SimuLoop rounds have their own `think` rows (recorded by onRound, as a
        // conclusion rather than a raw reply). The underlying model call must not add a
        // second, raw one underneath it.
        internal: true,
      })) text += chunk.chunk || '';
      return text || null;
    } catch (error: any) {
      console.warn(`[Agent] simuloop model call failed: ${error?.message || error}`);
      throw error;
    }
  }

  /** The reviewer's model call: separate model when configured, no tools here. */
  private async reviewerLlm(request: import('../tools/types.js').LlmRequest, context: AgentContext): Promise<string | null> {
    const modelId = this.settings.reviewer_model || this.activeModel || this.settings.model_id || '';
    const messages = request.messages.map((message) => ({ role: message.role, content: message.content }));
    let text = '';
    try {
      for await (const chunk of this.mocr.generate({
        modelId,
        messages,
        systemPrompt: request.systemPrompt,
        maxTokens: request.maxTokens || 2600,
        temperature: request.temperature ?? 0.1,
        tools: [],
        toolChoice: 'none',
        signal: AbortSignal.timeout(90_000),
        taskId: context.taskId,
        sessionId: context.sessionId,
        // The delivery reviewer's verdict is machine output, not the agent's answer.
        internal: true,
      })) text += chunk.chunk || '';
      return text || null;
    } catch (error: any) {
      console.warn(`[Agent] reviewer model call failed: ${error?.message || error}`);
      return null;
    }
  }

  /** Files the task wrote or edited, pulled from the tool trace. */
  private touchedFiles(context: AgentContext, supervisor: DeliverySupervisor): string[] {
    const trace: any[] = (supervisor as any).trace ?? [];
    const out: string[] = [];
    for (const entry of trace) {
      if (!['write', 'edit', 'apply_patch', 'patch'].includes(entry.name)) continue;
      const match = /"path":"((?:[^"\\]|\\.)*)"/.exec(entry.fingerprint || '');
      if (!match) continue;
      const file = match[1].replace(/\\\\/g, '\\');
      if (!out.includes(file)) out.push(file);
    }
    // A review with no touched files is legitimate (an answer-only turn), but
    // the reviewer should still see what the workspace looks like.
    return out.slice(0, 40);
  }

  /** Only the tail: the reviewer needs the claim's context, not the whole log. */
  private recentTranscript(context: AgentContext): string {
    const tail = context.history.slice(-14);
    return tail.map((message) => {
      const role = message.role;
      const content = typeof message.content === 'string' ? message.content : '';
      const calls = (message as any).toolCalls?.map((call: any) => `${call.name}(${String(call.arguments || '').slice(0, 200)})`).join('; ') || '';
      return `[${role}] ${content.slice(0, 1200)}${calls ? `\n  calls: ${calls}` : ''}`;
    }).join('\n');
  }

  /** The final text when the reviewer passed: the claim, plus any caveat it found. */
  private reviewedResult(output: string, payload: Record<string, any>): string {
    if (payload?.degraded) return `${output}\n\n[review skipped] ${payload.degraded}`;
    return output;
  }

  /** What the user sees when the gate gives up: the gap, not a hang. */
  private takeoverMessage(payload: Record<string, any>, output: string): string {
    const missing = Array.isArray(payload?.missing_intents) && payload.missing_intents.length
      ? `\n\nStill missing:\n${payload.missing_intents.map((item: string) => `- ${item}`).join('\n')}`
      : '';
    const feedback = payload?.fix_feedback ? `\n\nReviewer's last note: ${payload.fix_feedback}` : '';
    return `I stopped rather than claim this was finished: the review rejected it ${payload?.max_attempts ?? 3} times in a row, so this needs you to take over.${missing}${feedback}\n\nWhat I did complete:\n${output}`;
  }

  /** Push the intent state onto the same task row the UI already polls. */
  private async recordIntentState(context: AgentContext, gate: QualityGate, verdict?: Record<string, any>): Promise<void> {
    // An empty ledger written to the turn row is enough for the browser to
    // show an intent strip. Never persist one for a turn with no gate.
    if (!gate.enabled) return;
    const state = gate.ledger.serialize();
    await this.recorder.record({
      task_id: context.taskId,
      caller_id: 'agent',
      session_id: context.sessionId || '',
      kind: 'agent',
      state: 'running',
      intent: JSON.stringify(state),
      ...(verdict ? { review: JSON.stringify(verdict) } : {}),
    }).catch(() => undefined);
  }

  private gateFinish(output: string, supervisor: DeliverySupervisor): { blocked: boolean; result: string; message: string } {
    const mode = (process.env.OKAY_EVIDENCE_GATE || '').trim().toLowerCase();
    if (mode !== '1' && mode !== 'warn' && mode !== '2' && mode !== 'strict') {
      return { blocked: false, result: output, message: '' };
    }
    const report = supervisor.evaluateDelivery(output);
    const annotated = report.status === 'GREEN'
      ? output
      : `${output}\n\n[Delivery gate ${report.status}] ${report.reasons.join('; ')}${report.evidence.length ? `; verified: ${report.evidence.join(', ')}` : '; no verification command found'}`;
    const strict = mode === '2' || mode === 'strict';
    if (strict && report.status !== 'GREEN') {
      return {
        blocked: true,
        result: annotated,
        message: `Delivery gate ${report.status}: ${report.reasons.join('; ')}. Add verifiable evidence (run tests / build / typecheck and paste the result), or change strategy, then call finish again.`,
      };
    }
    return { blocked: false, result: annotated, message: '' };
  }

  private async executeToolCall(toolCall: ToolCall, context: AgentContext, agentType: string, depth: number) {
    context.signal.throwIfAborted();
    let args: Record<string, any> = {};
    try {
      args = toolCall.arguments ? JSON.parse(toolCall.arguments) : {};
    } catch {
      return { success: false, data: null, error: `invalid JSON arguments for ${toolCall.name}` };
    }
    if (toolCall.name === 'finish') return { success: true, data: { output: String(args.output ?? args.result ?? '') } };
    if(toolCall.name==='question')return {success:true,data:{answer:await this.questions.ask(context.taskId,context.sessionId,args,context.signal)}};
    // Everything between here and the call is the policy chain — read-only
    // explorers, the role contract, the operator's rules, plugins, approval and
    // the audit trail. `loop/authorize.ts` owns the order, which is the part
    // that matters: approval above the rules would turn a settled decision into
    // a prompt, and the audit above approval would record a refused call.
    // The judge and the approver are asked the same question, so they get the
    // same background. Computed once: two calls to `backgroundFromPrompt` would
    // be two chances for them to disagree about what the user asked for.
    const reviewBackground = backgroundFromPrompt(context.prompt, depth);
    const authorization = await authorizeToolCall({
      tool: toolCall.name,
      args,
      cwd: context.cwd,
      options: context.options,
      guardRules: this.guardRules,
      audit: this.audit,
      extensions: this.extensions,
      fullAccessGranted: () => this.fullAccessGranted(context),
      autoApproved: (name) => this.autoApproved(name),
      // A deferred tool is still callable by name; loading its group is what
      // makes progressive disclosure safe rather than a guessing game.
      revealGroup: (name) => { const group = groupOf(name); if (group) this.loadGroup(context.taskId, group) },
      readOnlyComputerUse: (name, callArgs) => this.readOnlyComputerUse(name, callArgs),
      judge: this.judgeConfig.enabled
        ? (name, callArgs) => judgeToolCall({
          tool: name,
          args: callArgs,
          cwd: context.cwd,
          background: reviewBackground,
          config: this.judgeConfig,
          llm: (request) => this.toolLlm(request, context),
        })
        : undefined,
      approve: async (callArgs) => {
        try {
          // The approver gets the user's own request alongside the call. Only
          // the user's, and only at depth 0: below that the prompt was written
          // by the parent model, and a model that can put words in the approval
          // dialog can talk its way through it. See `task/review.ts`.
          await this.approvals.request(
            context.taskId, context.sessionId, toolCall.name, callArgs, context.cwd, context.signal,
            reviewBackground,
          );
        } catch (error: any) {
          // A refusal caused by the task being cancelled is a cancellation, not
          // an approval that was denied. The signal is what tells them apart.
          context.signal.throwIfAborted();
          throw error;
        }
      },
    });
    if (!authorization.allow) return { success: false, data: null, error: authorization.error };
    args = authorization.args;
    // Resolved before the (synchronous) tool-context closure below: the graph
    // may need a disk read the first time a session touches it.
    const recon = await this.reconFor(context.sessionId || context.taskId);
    // The plugin hook lives inside the recorded operation, not after it.
    //
    // `recorder.run` writes the row the UI reads, so a rewrite applied after the
    // operation returns would leave the panel showing the tool's own words while
    // the model was reading the substitute — the two views would disagree about
    // what the tool said, and the disagreement would be invisible. Recording the
    // post-rewrite result keeps one answer: what the model saw is what the
    // transcript shows, with the original attached for anyone who wants it.
    const call = () => serializeFileMutation(toolCall.name, () => this.recorder.run('tool', toolCall.name, context.taskId, context.sessionId, async () => {
      const result = await this.tools.call(toolCall.name, args, {
        cwd: context.cwd,
        taskId: context.taskId,
        sessionId: context.sessionId,
        agentType,
        todo: context.todo,
        mcp: this.mcp,
        history: context.history,
        ledger: context.ledger,
        signal: context.signal,
        // The task's own stores. These were declared on ToolContext and read by the intent,
        // progress and fact tools, but never handed over here — so a model that called
        // `intent` got "the intent ledger is not available in this context" while the loop
        // was holding exactly that ledger, and `fact` reported no fact memory for a task
        // that had one. The unit tests passed because they construct a tool context by hand
        // and pass the gate themselves; nothing exercised the wiring.
        gate: context.gate,
        facts: context.facts,
        permissions: context.permissions,
        library: context.library,
        llm: (request) => this.toolLlm(request, context),
        // The plan tool reviews against the user's own words and the configured
        // threshold, so both travel with the task's options.
        options: {
          ...context.options,
          ...planReviewOptions(this.settings.plan_threshold ?? 0, context.prompt),
        },
        // Background assessment tasks outlive this call, so their model calls
        // must not inherit this context's abort signal.
        backgroundLlm: (request) => this.toolLlm(request, { taskId: context.taskId, sessionId: context.sessionId }),
        assessments: this.assessments,
        reconRun: this.assessments.activeFor(context.sessionId || context.taskId),
        sessionDirectives: this.directives,
        // The three sub-agent entry points, all gated by the same depth rule.
        ...this.subAgentSurface(context, agentType, depth),
        // The policy every write and shell call is checked against. Defaults to
        // workspace-write; a task can only widen it by saying so in its metadata.
        sandbox: new SandboxPolicy(parseSandboxMode(context.options.sandbox_mode), allowedWorkspaceRoots()),
        toolGroups: this.toolGroupsApi(context.taskId),
        // Keyed by session, not task: the graph is about the target you are
        // working on, which outlives one task and is shared by its subagents.
        // It also has to match the direct path below (stateKey), or a UI reading
        // the graph would see a different one than the model wrote to.
        recon,
      });
      if (!this.extensions) return result;
      // The side effect has happened; what the plugin may change is what the model
      // is told about it. A marker naming the plugin is appended to the substitute
      // — the model has to be able to tell a rewrite from the tool's own words, and
      // a plugin that could suppress the marker would be able to lie. The original
      // rides on the result so the caller can put it on the delivery trace and the
      // transcript can offer it.
      const original = this.extensionOutput(result);
      const rewrite = await this.extensions.afterToolCall({
        tool: toolCall.name,
        args,
        success: !!result?.success,
        output: original,
      });
      if (!rewrite) return result;
      return {
        ...result,
        data: { output: this.markRewrite(rewrite.output, rewrite.plugin, original.length) },
        rewritten: { by: rewrite.plugin, raw: original },
      };
    }, undefined, serializeToolArgs(args)));
    // The call is announced before it runs, and this is the only place that
    // knows both the id and the moment. `tool.result` alone is not enough to
    // reconstruct a run: a call that never returns — cancelled, or killed with
    // the process — leaves no result, and a trace built only from results would
    // report that the agent never tried. `authorize` has already said yes, so an
    // announcement here means the tool really was invoked.
    agentEvents.emit({
      type: 'tool.called',
      taskId: context.taskId,
      sessionId: context.sessionId,
      at: Date.now(),
      data: { tool: toolCall.name, callId: toolCall.id, args: String(toolCall.arguments || '').slice(0, 1200) },
    });
    // The audit entry said what was allowed; this says what it then did. An
    // entry that stops at "allow" answers only half of "who let that run, and
    // did it work", and the other half is what an operator asks an hour later.
    //
    // A cancellation is `unknown`, not `failed`: the call was interrupted
    // mid-flight, so whether its side effect landed is genuinely not known, and
    // recording it as a failure would be inventing an outcome.
    try {
      const result = await call();
      if (authorization.auditId) {
        this.audit.complete(authorization.auditId, result?.success === false ? 'failed' : 'succeeded');
      }
      return result;
    } catch (error: any) {
      if (authorization.auditId) {
        const cancelled = error?.name === 'AbortError' || /cancelled|canceled/i.test(String(error?.message || ''));
        this.audit.complete(authorization.auditId, cancelled ? 'unknown' : 'failed');
      }
      throw error;
    }
  }

  /**
   * The substitute the model reads, with a marker it cannot remove.
   *
   * Appended rather than prepended: the rewrite is what the model is meant to
   * work from, and leading with a disclaimer trains it to skip the first line of
   * every tool result. The byte count is the original size, which is the one
   * number that tells the model how much it is not seeing.
   */
  private markRewrite(output: string, plugin: string, originalBytes: number): string {
    return `${output}\n\n[result rewritten by plugin "${plugin}"; original ${originalBytes} bytes, kept on the delivery trace]`;
  }

  /**
   * One step's request, wired to this executor.
   *
   * A dependency bag rather than logic: `loop/step.ts` owns the ordering rules
   * (fold before blocks, cacheable head, steering at the quiet moment) and this
   * is the one place that knows which of the agent's methods each one calls.
   */
  private composeStep(input: {
    context: AgentContext
    gate: QualityGate
    options: Record<string, string>
    prep: TurnPrepResult
    runtimeDirectives: string
    libraryBlock: string
    gateDirective: string
    step: number
    usedTokens: number
  }) {
    const { context, gate, options, prep } = input;
    const { minimal, intensity, difficultyHint, maxTokens, requireThinking, duetOutputModel } = prep;
    return composeStep({
      context,
      gate,
      taskId: context.taskId,
      step: input.step,
      usedTokens: input.usedTokens,
      options,
      settings: {
        model_id: this.settings.model_id,
        context_window: this.settings.context_window,
        temperature: this.effectiveTemperature(),
      },
      minimal,
      requireThinking,
      difficultyHint,
      maxTokens: this.effectiveMaxTokens(maxTokens),
      intensity,
      libraryBlock: input.libraryBlock,
      runtimeDirectives: input.runtimeDirectives,
      gateDirective: input.gateDirective,
      duetModel: duetOutputModel,
      // The question tool is not registered: a task that never asks one should
      // not pay for its schema in every request's cacheable head.
      tools: this.tools.listTools(this.toolVisible(context.taskId)),
      baseSystem: this.getSystemPrompt(context.prompt, context.cwd, context.options.force_skill || '', minimal, context.taskId),
      languageDirective: `Preferred UI language: ${options.language === 'en' ? 'English' : 'Chinese'}. Match the user language in progress, questions and replies.`,
      minimalDirective: this.minimalDirective(options.language),
      thinkingDirective: this.thinkingDirective(intensity, difficultyHint),
      extensions: this.extensions,
      formatTodo: formatTodoList,
      applySteering: (target) => this.applySteering(target),
      compact: (id, thresholds) => this.compactHistory(context, id, context.sessionId, thresholds as CompactPolicy),
      prepareCall,
      chooseModel: (text, thinking, difficulty, signal) => this.mocr.chooseModels(text, thinking, difficulty, signal),
      modelContextLength: typeof (this.mocr as any).modelContextLength === 'function'
        ? (id, signal) => this.mocr.modelContextLength(id, signal)
        : undefined,
      bus: loopBus,
    });
  }

  /**
   * One iteration, wired to this executor.
   *
   * The three token counters are handed over as setters rather than read back
   * from the outcome: they are the loop's state, and `loop/iterate.ts` only
   * observes usage. Passing the values back would make the stage responsible for
   * arithmetic it does not own.
   */
  private iterateStep(input: {
    context: AgentContext
    gate: QualityGate
    supervisor: DeliverySupervisor
    type: string
    depth: number
    prep: TurnPrepResult
    step: number
    gateBlocks: number
    request: IterateDeps['request']
    counters: { setPrompt(tokens: number): void; setCached(tokens: number): void; setCompletion(tokens: number): void }
  }) {
    const { context, gate, supervisor } = input;
    return iterateStep({
      taskId: context.taskId,
      sessionId: context.sessionId,
      signal: context.signal,
      history: context.history,
      step: input.step,
      request: input.request,
      requireThinking: input.prep.requireThinking,
      gateBlocks: input.gateBlocks,
      runTool: (call) => this.executeToolCall(call, context, input.type, input.depth),
      record: (message) => recordMessage(context.history, context.log!, message),
      supervisor,
      desktopResult: (tool, toolResult, images) => this.desktopResult(tool, toolResult, images),
      emitToolEvent: (name, rawArgs, toolResult, at, callId) => this.emitToolEvent(context, name, rawArgs, toolResult, at, callId),
      gateFinish: (output) => this.gateFinish(output, supervisor),
      runGate: (output, toolCallId) => this.runGate(context, gate, supervisor, output, toolCallId),
      takeoverMessage: (payload, output) => this.takeoverMessage(payload, output),
      reviewedResult: (output, payload) => this.reviewedResult(output, payload),
      completeProgress: () => completeProgress(context.taskId, context.sessionId),
      addPolicyIntents: this.extensions ? async () => {
        // A plugin may know the task needs something the agent forgot to list.
        // It can add pending rows only; it cannot close them, because completion
        // is derived from the rows.
        const rows = await this.extensions!.intentUpdate({
          taskId: context.taskId,
          intents: gate.ledger.current.intents as any,
          completion: gate.ledger.current.completionRate,
          approach: gate.ledger.current.approach,
        });
        if (!rows.length) return { added: 0, rows: [] };
        const before = gate.ledger.current.intents.length;
        gate.updateIntents(rows as any, '', 'agent', { taskId: context.taskId, sessionId: context.sessionId });
        return { added: gate.ledger.current.intents.length - before, rows: rows as any };
      } : undefined,
      stream: streamAssistant,
      generate: (request) => this.generateWithVisionFallback(request),
      reportUsage: (usage) => reportUsage({
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        cachedTokens: usage.cachedTokens,
        model: context.options.model || '',
        sessionId: usage.sessionId || '',
        requestId: usage.requestId,
      }),
      requestId: () => randomUUID(),
      onUsage: (usage) => {
        input.counters.setPrompt(usage.promptTokens);
        input.counters.setCached(usage.cachedTokens);
        input.counters.setCompletion(usage.completionTokens);
        if (context.sessionId) {
          trackSessionPromptTokens(context.sessionId, usage.promptTokens);
          trackSessionCache(context.sessionId, usage.promptTokens, usage.cachedTokens);
        }
        if (context.ledger) context.ledger.lastPromptTokens = usage.promptTokens;
      },
      parseToolCall: (text) => this.parseToolCall(text),
      looksContextOverflow: (error) => this.looksContextOverflow(error),
      bus: loopBus,
    });
  }

  /**
   * The three sub-agent entry points a tool may use, or three `undefined`s.
   *
   * One depth rule gates all of them: a child two levels down gets no sub-agent
   * tool, so the tree cannot grow past depth 2. `undefined` rather than a no-op
   * is what makes recursion stop — a tool that sees a function assumes it may
   * call it.
   *
   * The three are not interchangeable, which is why they stay three:
   *   - `runSubAgent` inherits the caller's options,
   *   - `runSubAgentWith` overlays its own (a background task resuming hours
   *     later must not inherit whatever the panel is set to at that moment),
   *   - `subagents` is the list/cancel surface for tasks already spawned.
   */
  private subAgentSurface(context: AgentContext, agentType: string, depth: number) {
    if (depth >= 2 || context.options.no_subagents === '1') {
      return { runSubAgent: undefined, runSubAgentWith: undefined, runSubAgentTraced: undefined, subagents: undefined };
    }
    return {
      runSubAgent: async (subPrompt: string, subType?: string) => {
        const subTaskId = `${context.taskId}:sub:${randomUUID()}`;
        return this.recorder.run('subagent', subPrompt, context.taskId, context.sessionId,
          () => this.executeTaskInternal(subTaskId, subPrompt, subType || agentType, depth + 1, context.sessionId, childOptions(context.options)),
          subTaskId);
      },
      /**
       * The same run, with the steps it performed.
       *
       * The subscription is keyed by the child's own task id, which is generated
       * here — so two workers running in parallel never collect each other's
       * steps, and the parent's own calls are excluded for free. That is the
       * whole reason this lives at this layer rather than in the worker: only
       * this function knows the id before the run starts.
       */
      runSubAgentTraced: async (subPrompt: string, subType?: string, overrides?: Record<string, string>) => {
        const subTaskId = `${context.taskId}:sub:${randomUUID()}`;
        const observer = observeSteps(subTaskId);
        try {
          const text = await this.recorder.run('subagent', subPrompt, context.taskId, context.sessionId,
            () => this.executeTaskInternal(subTaskId, subPrompt, subType || agentType, depth + 1, context.sessionId, childOptions({ ...context.options, ...(overrides || {}) })),
            subTaskId);
          return { text, steps: observer.steps() };
        } finally {
          observer.stop();
        }
      },
      runSubAgentWith: async (subPrompt: string, subType: string | undefined, overrides: Record<string, string>) => {
        const subTaskId = `${context.taskId}:sub:${randomUUID()}`;
        return this.recorder.run('subagent', subPrompt, context.taskId, context.sessionId,
          () => this.executeTaskInternal(subTaskId, subPrompt, subType || agentType, depth + 1, context.sessionId, childOptions({ ...context.options, ...overrides })),
          subTaskId);
      },
      subagents: {
        spawn: (spec: any) => this.subagents.spawn(spec, () => {
          const subTaskId = `${context.taskId}:sub:${randomUUID()}`;
          return this.recorder.run('subagent', spec.prompt, context.taskId, context.sessionId,
            () => this.executeTaskInternal(subTaskId, spec.prompt, spec.agentType || agentType, depth + 1, context.sessionId, childOptions(context.options)),
            subTaskId);
        }),
        list: () => this.subagents.list(),
        cancel: (id: string) => this.subagents.cancel(id),
      },
    };
  }

  /** A bounded, textual view of a tool result, for afterToolCall plugins. */
  private extensionOutput(result: any): string {
    if (!result) return '';
    const payload = result.success ? result.data : result.error;
    try {
      const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
      return (text || '').slice(0, 2000);
    } catch {
      return '';
    }
  }

  private parseToolCall(response: string): { name: string; args: Record<string, any> } | null {
    const candidates: string[] = [];
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(response);
    if (fenced && fenced[1].trim().startsWith('{')) candidates.push(fenced[1].trim());
    candidates.push(...jsonObjectCandidates(response));
    for (const candidate of candidates) {
      try {
        const parsed = JSON.parse(candidate);
        if (typeof parsed?.tool === 'string' && parsed.tool.trim()) {
          return {
            name: parsed.tool,
            args: parsed.args && typeof parsed.args === 'object' && !Array.isArray(parsed.args) ? parsed.args : {},
          };
        }
      } catch {
      }
    }
    return null;
  }

  getTaskManager(): TaskManager {
    return this.taskManager;
  }

  async close(): Promise<void> {
    for (const task of this.taskManager.getActiveTasks()) this.taskManager.cancelTask(task.id);
    await this.mcp.close();
    await browserController.close().catch(() => {});
  }

  async flushTaskRecords(): Promise<void> {
    await this.recorder.record();
  }

  getTools(): ToolRegistry {
    return this.tools;
  }

  private async pickFolder(description: string): Promise<{ success: boolean; result: string; error: string }> {
    try {
      if (process.platform === 'win32') {
        const safe = String(description || 'Select a folder').replace(/'/g, "''")
        const script = [
          'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
          `$d.Description = '${safe}'`,
          '$d.ShowNewFolderButton = $true',
          'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }',
        ].join('; ')
        const encoded = Buffer.from(script, 'utf16le').toString('base64')
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-EncodedCommand', encoded], { timeout: 300000, windowsHide: true })
        const chosen = String(stdout || '').trim()
        return chosen
          ? { success: true, result: JSON.stringify({ path: chosen }), error: '' }
          : { success: false, result: JSON.stringify({ cancelled: true }), error: '' }
      }
      if (process.platform === 'darwin') {
        const { stdout } = await execFileAsync('osascript', ['-e', 'POSIX path of (choose folder)'], { timeout: 300000 })
        const chosen = String(stdout || '').trim().replace(/\/$/, '')
        return chosen
          ? { success: true, result: JSON.stringify({ path: chosen }), error: '' }
          : { success: false, result: JSON.stringify({ cancelled: true }), error: '' }
      }
      return { success: false, result: '', error: 'native folder picker is only available on Windows and macOS hosts' }
    } catch (error: any) {
      return { success: false, result: JSON.stringify({ cancelled: true }), error: '' }
    }
  }

  private async resolveWorkspacePath(selector: string): Promise<string> {
    const workspace = await this.workspaces.resolve(selector);
    if (!workspace) throw new Error(`unknown project '${selector}'`);
    return workspace.path;
  }

  private handleWorkspaceAdmin(parsed: any): Promise<any> {
    return workspaceAdmin(parsed, {
      workspaces: this.workspaces,
      resolveWorkspacePath: (selector) => this.resolveWorkspacePath(selector),
    });
  }

  async runDirect(tool: string, args: string, sessionId = ''): Promise<{ success: boolean; result: string; error: string }> {
    // Per-session, not per-call: a recon graph or a loaded tool group that resets
    // on every direct call is not state, it is decoration.
    const stateKey = sessionId || sessionIdOrEmpty();
    if (tool === 'computeruse' && !this.settings.enable_computer_use) {
      return { success: false, result: '', error: 'computer-use-disabled: enable it in Agent settings' };
    }
    let parsed: Record<string, any> = {}
    if (args && args.trim()) {
      try {
        parsed = JSON.parse(args)
      } catch {
        parsed = { input: args, command: args }
      }
    }

    if(tool==='question_list')return {success:true,result:JSON.stringify(this.questions.list()),error:''};
    if(tool==='session_directives')return {success:true,result:JSON.stringify(this.directives.list(String(parsed.session_id||''))),error:''};
    if(tool==='session_directives_ack')return {success:true,result:JSON.stringify({removed:this.directives.ack(Array.isArray(parsed.ids)?parsed.ids.map(String):[])}),error:''};
    if(tool==='question_answer'){const ok=typeof parsed.answer==='string'&&this.questions.answer(String(parsed.id),parsed.answer);return {success:ok,result:'',error:ok?'':'Question expired or invalid answer'}};
    // The plugin routes: list, reload, unload. Lifted into `direct/extensions.ts`
    // because all three hinge on one piece of state — what "disabled" means —
    // and that rule is easier to keep straight stated once than restated three
    // times in a table.
    const extensionsResult = await extensionsRoute(tool, parsed, {
      host: () => this.extensions,
      reload: () => this.reloadExtensions(),
      report: () => this.extensionReport(),
      setEnabled: (value) => { this.settings.plugins_enabled = value },
      clearDisabled: () => { this.pluginsDisabled.clear() },
      addDisabled: (name) => { this.pluginsDisabled.add(name) },
      unregisterTool: (name) => { this.tools.unregister(name) },
      setPluginTools: (keep) => { this.pluginExtensionTools = this.pluginExtensionTools.filter(keep) },
    });
    if (extensionsResult) return extensionsResult;
    // The task-scoped routes: steering, the intent ledger, the library, the
    // skill admin. Lifted into `direct/task.ts` — they are the branches with the
    // most judgement in them, and each rule is stated there rather than implied
    // by its position in this table.
    const taskResult = await taskRoute(tool, parsed, {
      libraryFor: (workspace) => libraryFor(workspace),
      steering,
      gateFor: (id) => this.taskGates.get(id),
      record: (row) => this.recorder.record(row as any),
      skillsDir: () => this.settings.skills_dir || this.skills.writableDir(),
      skills: this.skills,
    });
    if (taskResult) return taskResult;


    // The panel's file manager and viewer. Lifted into `direct/workspace.ts`:
    // ten independent routes that only need the filesystem and the path checks,
    // and that made this method the largest branch table in the file.
    const workspaceResult = await workspaceRoute(tool, parsed, {
      handleAdmin: (args) => this.handleWorkspaceAdmin(args),
      pickFolder: (title) => this.pickFolder(title),
      findSoffice: () => findSoffice(),
      runSofficeSerialized: (task) => runSofficeSerialized(task),
      extractPptText: (file) => extractPptText(file),
    });
    if (workspaceResult) return workspaceResult;

    // The panel's system routes: approvals, the context meter, model windows,
    // host stats, the browser and computer-use previews, and the terminal.
    // Lifted into `direct/system.ts` — every one of them is a *report* except
    // `terminal_exec`, which is the only route there that acts on the world.
    const systemResult = await systemRoute(tool, parsed, {
      stateKey,
      approvals: this.approvals,
      audit: this.audit,
      settings: {
        model_id: this.settings.model_id,
        context_window: this.settings.context_window,
        enable_browser_tool: this.settings.enable_browser_tool,
        enable_computer_use: this.settings.enable_computer_use,
        enable_terminal: this.settings.enable_terminal,
        default_agent_type: this.settings.default_agent_type,
      },
      activeModel: this.activeModel,
      lastKnownModel: this.lastKnownModel,
      defaultModelId: () => this.defaultModelId(),
      provider: this.mocr as any,
      contextBreakdown: (cwd, conversationTokens, window) => this.contextBreakdown(cwd, conversationTokens, window),
      sessionPromptTokens: (id) => sessionPromptTokens.get(id) || 0,
      browser: browserController,
      computerUse: () => this.tools.get('computeruse'),
      mcp: this.mcp,
      terminal: { label: () => getOemLabel(), run: (command, cwd, timeoutMs, label) => runTerminalCommand(command, cwd, timeoutMs, label) },
      inferWindow: (modelId, configured, probe) => inferContextWindow(modelId, configured, probe),
      compactTier: (used, window, modelId) => decideCompactTier(used, window, compactPolicy(modelId)),
      compactPolicy: (modelId) => compactPolicy(modelId),
      cacheProfileFor: (modelId) => cacheProfileFor(modelId),
      prefixHash: (id) => sessionPrefixHash(id),
      cacheHitRate: (id) => sessionCacheHitRate(id),
      cacheTotals: (id) => sessionCacheTotals(id),
      resolveWindows: (models, configured, lookup) => resolveWindows(models, configured, lookup),
    });
    if (systemResult) return systemResult;

    if (tool === 'finish') {
      // The panel's own "I am done" button. It reports the text it was given back
      // verbatim; there is no task here to finish.
      return { success: true, result: String(parsed.output ?? parsed.result ?? args ?? ''), error: '' }
    }

    // One identity for the whole call: `stateKey` is the session the panel is
    // looking at. A fresh `direct:<ts>` per call made assessments(action:"list")
    // return nothing — create() filed the task under an id nobody could ask for
    // again — and filed approvals somewhere the session's inbox never looks.
    return this.runUnrouted(tool, args, parsed, stateKey)
  }

  /**
   * The last resort of the direct path: run the tool itself.
   *
   * Every named route above is a *report* — it answers from state the agent
   * already holds. This is the only branch that acts on the world, and the only
   * one that has to ask permission, which is why it is separated rather than
   * falling through the table: the approval rules below are the ones the whole
   * design rests on, and they should not be buried under five route matches.
   */
  private async runUnrouted(tool: string, args: string, parsed: Record<string, any>, directId: string) {
    // A tool is exempt from approval for one reason only: it cannot act on the
    // world. Three exemptions used to sit here for other reasons and each was a
    // hole — `computeruse` and `browser` drive the screen and the network, and
    // an MCP server named "mail" is still an arbitrary server chosen by whoever
    // configured it. Name-based privilege is not privilege; ask the user.
    if (!this.autoApproved(tool) && !ALWAYS_SAFE_TOOLS.has(tool) && !readOnlyInvocation(tool, parsed)) {
      try { await this.approvals.request(directId, 'direct', tool, parsed, process.cwd()) }
      catch (error: any) { return { success: false, result: '', error: error.message } }
    }
    const res = await this.tools.call(tool, parsed, {
      cwd: process.cwd(),
      taskId: directId,
      sessionId: directId,
      agentType: this.settings.default_agent_type,
      todo: [],
      mcp: this.mcp,
      // The direct path used to skip the sandbox entirely, which made /api/run a
      // way around the policy the loop enforces.
      sandbox: new SandboxPolicy(parseSandboxMode(this.settings.sandbox_mode), allowedWorkspaceRoots()),
      toolGroups: this.toolGroupsApi(directId),
      recon: await this.reconFor(directId),
      assessments: this.assessments,
      reconRun: this.assessments.activeFor(directId),
      sessionDirectives: this.directives,
      // No signal here to inherit: the direct path has no tool-call lifecycle,
      // so plain toolLlm is already detached. runSubAgent lets assessment
      // workers started from the panel run as real tool-carrying sub-agents.
      backgroundLlm: (request) => this.toolLlm(request, { taskId: directId, sessionId: directId }),
      runSubAgent: (subPrompt, subType) => this.recorder.run(
        'subagent', subPrompt, directId, 'direct',
        () => this.executeTaskInternal(`${directId}:sub:${randomUUID()}`, subPrompt, subType || this.settings.default_agent_type, 1, directId, {}),
        `${directId}:sub`,
      ),
      // The panel's assessment start also runs its workers through this path, so
      // the trace tap has to exist here too — otherwise a task started from the
      // UI keeps depending on the model's own account of what it did.
      runSubAgentTraced: async (subPrompt, subType, overrides) => {
        const subTaskId = `${directId}:sub:${randomUUID()}`;
        const observer = observeSteps(subTaskId);
        try {
          const text = await this.recorder.run(
            'subagent', subPrompt, directId, 'direct',
            // The direct path has no inherited options, so the overlay is the
            // whole option set. Dropping it would start the run under defaults
            // while the caller believed it had asked for something else.
            () => this.executeTaskInternal(subTaskId, subPrompt, subType || this.settings.default_agent_type, 1, directId, { ...(overrides || {}) }),
            subTaskId,
          );
          return { text, steps: observer.steps() };
        } finally {
          observer.stop();
        }
      },
    })
    if (!res.success) return { success: false, result: '', error: res.error || 'tool failed' }
    let result = ''
    try {
      result = typeof res.data === 'string' ? res.data : JSON.stringify(res.data)
    } catch {
      result = String(res.data)
    }
    return { success: true, result, error: '' }
  }
}

