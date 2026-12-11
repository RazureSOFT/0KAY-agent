import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import { cancelCause } from '../../agent/cancel.js'
import { ReconGraph } from './graph.js'
import type { ExplorationNode } from './graph.js'
import { Plan } from './plan.js'
import type { PlanStep } from './plan.js'
import { TraceStore } from './traces.js'
import type { TraceStep } from './traces.js'
import { ReconEngine } from './engine.js'
import { plantGoals, makePlanner, makeWorker, makeSummarizer } from './loop.js'
import { FindingStore } from './findings.js'
import type { LoopRuntime, LoopContext, ReviewOutcome } from './loop.js'
import { renderAssessmentReport } from './report.js'
import { writeFileAtomic } from '../../tools/atomic_write.js'
import { CraftProject } from '../craft/project.js'
import type { CraftMode } from '../craft/observe.js'

// The task system: RECON's long-lived assessment tasks, adapted to this agent.
//
// A task is an objective plus targets that runs the RECON loop in the
// background — the same engine, planner and workers as deep_scan — on the
// session's recon graph. It outlives the tool call that created it, which is
// the whole point: the panel lists tasks, watches them move the graph, and
// steers them (pause / resume / cancel / a hint to the planner) while they run.
//
// Tasks keep RECON's shape: goals are proven by evidence or not at all, the
// coverage gate can hold a proof back, a budget ends the run with one
// settlement round, and a paused task resumes on the same graph, plan and
// traces — the frontier is the state, not the process.

export type AssessmentStatus = 'running' | 'paused' | 'done' | 'cancelled' | 'failed'

export interface AssessmentSpec {
  /** Defaults to recon. */
  kind?: AssessmentKind
  /**
   * Permission mode for this task's workers, not the caller's.
   *
   * A task outlives the call that started it: it keeps running after the
   * conversation moves on, and resumes hours later. Inheriting the caller's mode
   * at creation time only would mean a task started under full access loses it on
   * resume, and one started under normal access gains it if the panel is later
   * switched. The mode belongs to the task.
   */
  permissionMode?: 'normal' | 'full_access'
  objective: string
  targets: string[]
  /**
   * Tasks this one continues from.
   *
   * Read-only: their facts and findings become visible through `graph_overview`,
   * their open intents do not. Ids that do not exist are dropped at creation
   * rather than failing the call — a stale reference is a reason to lose the
   * inheritance, not a reason to refuse the work.
   */
  sources?: string[]
  /** Refuse to prove goals until this percent of the scope is tested. */
  coverage?: number
  rounds?: number
  intents?: number
  concurrency?: number
  timeoutMs?: number
  /** Model override for this task's planner/worker calls; empty = the executor's active model. */
  model?: string
  /** Event-text language: 'zh' (default) or 'en'. */
  locale?: string
  /** craft only: clean_room (default, visible evidence) or deep (source allowed). */
  craftMode?: CraftMode
  /** craft only: "how alike" required before Ready, 0-100. */
  craftThreshold?: number
}

export interface AssessmentActivityEntry {
  at: string
  round: number
  kind: string
  text: string
}

const MAX_REVIEWS = 80

/**
 * A planner round's plan as the reviewer judged it.
 *
 * Kept apart from `activity` on purpose: activity is a flat event log, and the
 * plan-review relationship is structured (one plan, five dimension verdicts, one
 * revision request). Flattening it would lose which note belongs to which
 * dimension.
 */
export interface AssessmentReview {
  round: number
  at: string
  plan: Array<{ id: string; text: string; needs: string[] }>
  intents: string[]
  verdict: 'accept' | 'revise' | 'reject'
  dimensions: Array<{ id: string; question: string; verdict: 'ok' | 'weak' | 'fails'; note?: string }>
  /** The single change the reviewer asked for; absent when accepted. */
  revision?: string
  /** True when the planner was asked again and its second plan is the one shown. */
  revised: boolean
  /** Set when the reviewer itself failed; the plan ran unreviewed. */
  error?: string
}

/** One row of the task's conversation tree — planner rounds, worker intents, system events. */
export interface AssessmentSession {
  id: string
  /** `retest` is its own lane: a retest has its own conversation and its own verdict. */
  kind: 'planner' | 'worker' | 'system' | 'retest'
  title: string
  /** Worker entries carry the intent node id; the live read joins the real status. */
  refId?: string
  round: number
  startedAt: string
}

/** Rough per-task model usage, estimated from prompt/reply sizes (no cache visibility). */
export interface AssessmentUsage {
  llmCalls: number
  inTokens: number
  outTokens: number
}

/** CJK glyphs count ~1 token each, the rest ~4 chars per token. */
function estimateTokens(text: string): number {
  if (!text) return 0
  let cjk = 0
  for (const ch of text) if (ch.codePointAt(0)! > 0x2e80) cjk += 1
  return cjk + Math.round((text.length - cjk) / 4)
}

/**
 * What kind of assessment this is.
 *
 * `recon` is the original behaviour: planner/worker rounds against a target set.
 * `engineering` runs the same loop but with a goal oriented at changing a code
 * base or a deployed system — the prompt and the tool bias differ, the machinery
 * does not. Absent means `recon`, which is what every task created before this
 * field existed is.
 */
/**
 * What kind of assessment this is.
 *
 * - `recon` proves facts about targets (ports, services, vulnerabilities).
 * - `engineering` changes a code base or a deployed system.
 * - `craft` studies something observable and rebuilds it, then compares the two
 *   and refines until they match. The loop is the same; what a goal *means*
 *   differs, and so does what counts as evidence.
 */
export type AssessmentKind = 'recon' | 'engineering' | 'craft'

export interface AssessmentState {
  id: string
  sessionId: string
  /** Defaults to `recon` when absent. */
  kind?: AssessmentKind
  /**
   * craft only: the on-disk project (craft.json, capture/, app/, checks/,
   * investigation.cany/, inbox/). Absent on every task created before craft
   * gained a project, and on non-craft tasks.
   */
  craftRoot?: string
  /** Absent means `normal`, which is what every task created before this field was. */
  permissionMode?: 'normal' | 'full_access'
  objective: string
  targets: string[]
  coverageArg?: number
  rounds: number
  intents: number
  concurrency: number
  timeoutMs: number
  model?: string
  locale?: string
  status: AssessmentStatus
  createdAt: string
  endedAt?: string
  goalIds: string[]
  /**
   * Tasks this one inherits from, as a read-only blackboard.
   *
   * A continuation — a retest, a deeper pass, a second look after a fix — is the
   * normal shape of assessment work. Recording the lineage is what lets the new
   * task start from what the old one established instead of re-probing it.
   */
  sources?: string[]
  goalTexts: Array<{ id: string; text: string }>
  constraints: string[]
  /**
   * One entry per planner round: the plan it wrote, how the reviewer scored it,
   * and whether it was sent back. This is what the task page shows next to each
   * plan, so a person can see the judgement rather than only its effect.
   */
  reviews?: AssessmentReview[]
  /**
   * Operator messages that arrived while no run was live. They are folded into
   * the constraints when the task is resumed, so a paused task does not lose what
   * the operator told it.
   */
  pendingMessages?: string[]
  scope: string[]
  stopped?: string
  error?: string
  report?: {
    rounds: number
    intents: number
    facts: number
    findings: number
    digests: number
    traces: number
    proven: boolean
    pct: number | null
  }
  activity: AssessmentActivityEntry[]
  /** The conversation tree: planner rounds, worker intents, system events. */
  sessions: AssessmentSession[]
  usage: AssessmentUsage
  /** Plan and traces survive a pause and a process restart. */
  planSteps: PlanStep[]
  traceSteps: TraceStep[]
}

/** Live read of the graph for one task — the state file is the ledger, the graph is the truth. */
export interface AssessmentLive {
  coverage: ReturnType<ReconGraph['coverage']>
  goals: Array<{ id: string; text: string; status: string }>
  openIntents: Array<{ id: string; text: string; priority?: number }>
  runningIntents: number
  findings: Array<{ id: string; text: string; status: string }>
  digests: number
  /** The conversation tree, worker rows joined with their live intent status. */
  sessions: Array<AssessmentSession & { status: string }>
  usage: AssessmentUsage
}

/**
 * What the RECON tool surface (record_fact / add_intent / graph_overview / …)
 * operates on while a run is live in this session. The graph is the session's
 * shared instance; the trace store and the constraints array belong to the
 * active run.
 */
export interface ReconRunContext {
  graph: ReconGraph
  traces: TraceStore
  constraints?: string[]
  objective?: string
  /**
   * Read-only views of the tasks this one inherits from, for `graph_overview`.
   *
   * A continuation is the normal case — "retest this", "go deeper on what the
   * last run found" — and without this a follow-up starts from zero and re-probes
   * what is already established. One level only: a source's own sources are not
   * followed, or a chain of tasks becomes a context that grows with the history
   * rather than with the work.
   */
  related?: () => Promise<RelatedTaskView[]>
}

/** What a task shows a task that inherits from it. Never its open intents. */
export interface RelatedTaskView {
  id: string
  objective: string
  status: AssessmentStatus
  goals: { met: number; total: number }
  counts: { facts: number; findings: number; assets: number }
  /** The last few facts, so the inheritor starts from conclusions rather than names. */
  recentFacts: Array<{ id: string; text: string }>
  findings: Array<{ id: string; text: string }>
  /** How much was left undone. A number, not the intents: they are not claimable here. */
  openIntents: number
}

interface RunHandles {
  controller: AbortController
  graph: ReconGraph
  plan: Plan
  traces: TraceStore
}

const MAX_RUNNING_PER_SESSION = 1
const MAX_RUNNING_TOTAL = 4
const MAX_ACTIVITY = 600
const MAX_SESSIONS = 400
/** How many source tasks one task may read, and how much of each. */
const MAX_RELATED_TASKS = 4
const RELATED_FACTS = 10
const RELATED_FINDINGS = 10

function clip(text: string, limit: number): string {
  const value = String(text || '')
  return value.length > limit ? `${value.slice(0, limit)}…` : value
}

export class AssessmentManager {
  private states = new Map<string, AssessmentState>()
  private runs = new Map<string, RunHandles>()
  /** The live run per session — what context.reconRun hands to the RECON tools. */
  private activeBySession = new Map<string, ReconRunContext>()
  private pauseRequested = new Set<string>()
  private cancelRequested = new Set<string>()
  private loaded = false

  /**
   * Findings outlive the task that produced them, and a retest addresses one by
   * id from outside that task — so the store belongs to the manager, not to a
   * run.
   */
  readonly findings = new FindingStore()

  /** The ledger directory, absolute. Undefined means memory-only. */
  private readonly dir?: string

  constructor(
    private readonly graphFor: (sessionId: string) => Promise<ReconGraph>,
    dir?: string,
  ) {
    // Resolved once, here. A relative ledger directory would otherwise resolve
    // against whatever cwd each later call happens to have — and the task that
    // owns a craft project would come back to a different folder.
    this.dir = dir ? path.resolve(dir) : undefined
    // Without the directory, every persist silently no-ops and tasks die with
    // the process — the ledger is the whole point of dir.
    if (this.dir) {
      try {
        fs.mkdirSync(this.dir, { recursive: true })
      } catch { /* persistence degrades to memory */ }
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    if (!this.dir) return
    let files: string[]
    try {
      files = await fs.promises.readdir(this.dir)
    } catch {
      return
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue
      try {
        const raw = await fs.promises.readFile(path.join(this.dir!, file), 'utf8')
        const state = JSON.parse(raw) as AssessmentState
        if (!state?.id || !state.objective) continue
        // A task found 'running' at boot is a task whose process died mid-run.
        // Its graph and plan are on disk; the user can resume it.
        if (state.status === 'running') state.status = 'paused'
        this.states.set(state.id, state)
      } catch {
        // A corrupted task file is skipped, not fatal.
      }
    }
  }

  /**
   * Turn this run's finding nodes into durable rows.
   *
   * Idempotent on purpose: a resumed task harvests again, and a finding that
   * already exists must not be duplicated. The node id is the identity, because
   * it is the only thing stable across a resume.
   */
  private harvestFindings(state: AssessmentState, graph: ReconGraph): void {
    const existing = new Set(this.findings.forTask(state.id).map((finding) => finding.nodeId).filter(Boolean))
    for (const node of graph.nodesOfKind('finding')) {
      if (existing.has(node.id)) continue
      try {
        this.findings.add({
          taskId: state.id,
          sessionId: state.sessionId,
          nodeId: node.id,
          text: node.text,
          assets: node.assetIds.map((assetId: string) => graph.asset(assetId)?.raw || graph.node(assetId)?.text || assetId).filter(Boolean),
        })
      } catch {
        // A finding with no text is not a finding; skip it rather than fail the run.
      }
    }
  }

  private async persist(state: AssessmentState): Promise<void> {
    if (!this.dir) return
    try {
      await writeFileAtomic(path.join(this.dir, `${state.id}.json`), JSON.stringify(state))
    } catch (error: any) {
      // Persistence stays best-effort — the run continues in memory — but a
      // silent failure is worse than a noisy one: a task that never reaches disk
      // disappears on the next restart, and this catch used to be the only place
      // that knew why. Say it once per run, not once per event.
      if (!this.persistWarned.has(state.id)) {
        this.persistWarned.add(state.id)
        console.warn(`[assessments] cannot persist ${state.id} to ${this.dir}: ${error?.message || error}`)
      }
    }
  }

  /** Which tasks have already reported a persistence failure. */
  private readonly persistWarned = new Set<string>()

  async create(spec: AssessmentSpec, sessionId: string, runtime: LoopRuntime): Promise<AssessmentState> {
    await this.ensureLoaded()
    const objective = String(spec.objective || '').trim()
    const targets = (Array.isArray(spec.targets) ? spec.targets : []).map(String).filter(Boolean)
    if (!objective) throw new Error('objective is required')
    if (!targets.length) throw new Error('targets must be a non-empty array')
    const runningHere = [...this.states.values()].filter((entry) => entry.sessionId === sessionId && entry.status === 'running').length
    if (runningHere >= MAX_RUNNING_PER_SESSION) {
      throw new Error(`this session already has a running assessment — the session graph is one shared canvas, pause or finish it first`)
    }
    if ([...this.states.values()].filter((entry) => entry.status === 'running').length >= MAX_RUNNING_TOTAL) {
      throw new Error(`too many running assessments (${MAX_RUNNING_TOTAL} across all sessions)`)
    }

    const kind: AssessmentKind =
      spec.kind === 'engineering' ? 'engineering' : spec.kind === 'craft' ? 'craft' : 'recon'
    const permissionMode: 'normal' | 'full_access' = spec.permissionMode === 'full_access' ? 'full_access' : 'normal'
    const taskId = `as_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`
    // A craft project lives beside the assessment ledger, keyed by task id, so
    // a resumed task finds the same capture/, checks/ and app/ it left behind.
    const craftBase = this.dir
      ? path.dirname(this.dir)
      : path.resolve(process.env.AGENT_DATA_DIR || './data/agent')
    const craftRoot = kind === 'craft' ? path.join(craftBase, 'craft', taskId) : undefined
    if (craftRoot) {
      try {
        await CraftProject.open(craftRoot, {
          objective,
          target: targets[0],
          ...(spec.craftMode ? { mode: spec.craftMode } : {}),
          ...(spec.craftThreshold != null ? { threshold: Number(spec.craftThreshold) } : {}),
        })
      } catch (error) {
        // A project that cannot be created is worth surfacing, but it should not
        // stop the assessment from being recorded.
        console.warn(`[assessments] cannot create craft project ${craftRoot}: ${(error as Error)?.message || error}`)
      }
    }
    const graph = await this.graphFor(sessionId)
    const priorScope = graph.scope().map((row) => row.value)
    const scopeValues = [...new Set([...priorScope, ...targets])]
    graph.setScope(scopeValues)

    const loop: LoopContext = {
      objective,
      kind,
      scopeLine: `Scope (never leave it): ${scopeValues.join(', ')}`,
      constraints: [],
      fallbackAssets: targets,
      graph,
      ...(spec.model ? { model: String(spec.model).trim() } : {}),
      permissionMode,
    }
    const recordReview = (outcome: ReviewOutcome) => {
      state.reviews = state.reviews || []
      state.reviews.push({
        round: outcome.round,
        at: new Date().toISOString(),
        plan: outcome.plan,
        intents: outcome.intents,
        verdict: outcome.result.verdict,
        dimensions: outcome.result.dimensions,
        ...(outcome.result.revision ? { revision: outcome.result.revision } : {}),
        revised: outcome.revised,
        ...(outcome.result.error ? { error: outcome.result.error } : {}),
      })
      if (state.reviews.length > MAX_REVIEWS) state.reviews.splice(0, state.reviews.length - MAX_REVIEWS)
    }
    loop.onReview = recordReview
    // One choke point for every model call the loop makes — this is where the
    // task's token counters live. Estimates only: the underlying caller does
    // not expose provider usage or cache hits.
    const usage: AssessmentUsage = { llmCalls: 0, inTokens: 0, outTokens: 0 }
    const counting: LoopRuntime = {
      llm: async (request) => {
        usage.llmCalls += 1
        usage.inTokens += estimateTokens(`${request.systemPrompt || ''}\n${JSON.stringify(request.messages || [])}`)
        const reply = await runtime.llm(request)
        usage.outTokens += estimateTokens(reply || '')
        return reply
      },
      ...(runtime.subagent ? { subagent: runtime.subagent } : {}),
    }
    const { goalIds, constraints } = await plantGoals(counting, graph, { objective, targets, ...(spec.model ? { model: String(spec.model).trim() } : {}) })
    loop.constraints = constraints

    const state: AssessmentState = {
      id: taskId,
      sessionId,
      kind,
      ...(craftRoot ? { craftRoot } : {}),
      permissionMode,
      objective,
      targets,
      // Resolved here, once: a source id that does not exist is dropped now so
      // every later read can assume the list is real, and a task cannot inherit
      // from itself.
      ...(() => {
        const sources = (Array.isArray(spec.sources) ? spec.sources : [])
          .map(String)
          .filter((id) => id && id !== taskId && this.states.has(id))
          .slice(0, MAX_RELATED_TASKS)
        return sources.length ? { sources } : {}
      })(),
      coverageArg: spec.coverage != null ? Number(spec.coverage) : undefined,
      rounds: Math.max(1, Number(spec.rounds) || 12),
      intents: Math.max(1, Number(spec.intents) || 24),
      concurrency: Math.max(1, Math.min(Number(spec.concurrency) || 3, 6)),
      timeoutMs: Math.max(10_000, Number(spec.timeoutMs) || 900_000),
      ...(spec.model ? { model: String(spec.model).trim() } : {}),
      ...(spec.locale ? { locale: String(spec.locale) } : {}),
      status: 'running',
      createdAt: new Date().toISOString(),
      goalIds,
      goalTexts: goalIds.map((gid) => {
        const node = graph.node(gid)
        return { id: gid, text: node?.text || '' }
      }),
      constraints,
      scope: scopeValues,
      activity: [],
      sessions: [],
      usage: { llmCalls: 0, inTokens: 0, outTokens: 0 },
      planSteps: [],
      traceSteps: [],
    }
    // The planner re-reads the project every round: the last check's mismatch
    // list, not the planner's memory, is what decides the next build step.
    if (craftRoot) loop.craft = () => this.craftSummary(state)
    this.states.set(state.id, state)
    await this.persist(state)
    this.startActivity(state, graph, runtime, loop)
    return state
  }

  /** Fire the engine loop for a task. Resolves nothing on purpose: the run ends in finalize(). */
  private startActivity(state: AssessmentState, graph: ReconGraph, runtime: LoopRuntime, loop: LoopContext): void {
    // v1 ledgers predate the conversation tree and the usage counters.
    state.sessions ??= []
    state.usage ??= { llmCalls: 0, inTokens: 0, outTokens: 0 }
    const usage = state.usage
    // Every model call the engine makes flows through here, so the task's
    // token counters stay honest. Estimates only: the underlying caller does
    // not expose provider usage or cache hits, and sub-agent workers run their
    // own sessions whose usage is theirs.
    const counting: LoopRuntime = {
      llm: async (request) => {
        usage.llmCalls += 1
        usage.inTokens += estimateTokens(`${request.systemPrompt || ''}\n${JSON.stringify(request.messages || [])}`)
        const reply = await runtime.llm(request)
        usage.outTokens += estimateTokens(reply || '')
        return reply
      },
      ...(runtime.subagent ? { subagent: runtime.subagent } : {}),
    }
    const plan = Plan.fromJSON(state.planSteps)
    const traces = TraceStore.fromJSON(state.traceSteps)
    const controller = new AbortController()
    this.runs.set(state.id, { controller, graph, plan, traces })
    // The RECON tool surface works through this holder for as long as the run
    // is live; one running assessment per session makes the key unambiguous.
    this.activeBySession.set(state.sessionId, {
      graph,
      traces,
      constraints: loop.constraints,
      objective: state.objective,
      related: () => this.relatedViews(state),
    })
    this.pauseRequested.delete(state.id)
    this.cancelRequested.delete(state.id)
    state.status = 'running'
    state.endedAt = undefined
    state.error = undefined

    const engine = new ReconEngine(graph, plan, traces, {
      goalId: state.goalIds.length === 1 ? state.goalIds[0] : undefined,
      minCoveragePct: state.coverageArg,
      maxRounds: state.rounds,
      maxIntents: state.intents,
      concurrency: state.concurrency,
      timeoutMs: state.timeoutMs,
      signal: controller.signal,
      adoptOpenIntents: true,
      locale: state.locale,
      compaction: { summarizer: makeSummarizer(counting) },
      onEvent: (event) => {
        const at = new Date().toISOString()
        state.activity.push({ at, round: event.round, kind: event.kind, text: event.text })
        if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
        if (event.kind === 'planner' || event.kind === 'system') {
          state.sessions.push({
            id: `ses_${(state.sessions.length + 1).toString(36)}_${Date.now().toString(36)}`,
            kind: event.kind,
            title: event.text,
            round: event.round,
            startedAt: at,
          })
          if (state.sessions.length > MAX_SESSIONS) state.sessions.splice(0, state.sessions.length - MAX_SESSIONS)
        } else if (event.kind === 'intent' && event.refId) {
          state.sessions.push({
            id: `ses_${(state.sessions.length + 1).toString(36)}_${Date.now().toString(36)}`,
            kind: 'worker',
            title: event.text,
            refId: event.refId,
            round: event.round,
            startedAt: at,
          })
          if (state.sessions.length > MAX_SESSIONS) state.sessions.splice(0, state.sessions.length - MAX_SESSIONS)
        }
        state.planSteps = plan.toJSON()
        state.traceSteps = traces.toJSON()
        void this.persist(state)
      },
    })

    engine
      .run(makePlanner(counting, plan, loop), makeWorker(counting, loop))
      .then(async (report) => {
        state.stopped = report.stopped
        state.report = {
          rounds: report.rounds,
          intents: report.intents,
          facts: report.facts,
          findings: report.findings,
          digests: report.digests,
          traces: traces.size,
          proven: report.proven,
          pct: report.coverage.pct,
        }
        // The caller's intent outranks the engine's own reason: a pause request
        // during a drain still ends the run, but as a pause, not a verdict.
        state.status = this.cancelRequested.has(state.id)
          ? 'cancelled'
          : this.pauseRequested.has(state.id)
            ? 'paused'
            : 'done'
        state.endedAt = new Date().toISOString()
        state.planSteps = plan.toJSON()
        state.traceSteps = traces.toJSON()
        this.harvestFindings(state, graph)
        await this.persist(state)
      })
      .catch(async (error: any) => {
        state.status = 'failed'
        state.error = error?.message || String(error)
        state.endedAt = new Date().toISOString()
        await this.persist(state)
      })
      .finally(() => {
        this.runs.delete(state.id)
        // The tool surface loses its run context on purpose: with no live run
        // there is nothing for record_fact & co. to operate on.
        if (this.activeBySession.get(state.sessionId)?.traces === traces) {
          this.activeBySession.delete(state.sessionId)
        }
        this.pauseRequested.delete(state.id)
        this.cancelRequested.delete(state.id)
      })
  }

  /** pause / resume / restart / cancel / delete. Anything else is refused. */
  async control(id: string, action: string): Promise<AssessmentState> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    if (action === 'pause') {
      const run = this.runs.get(id)
      if (!run) throw new Error('assessment is not running')
      this.pauseRequested.add(id)
      run.controller.abort(cancelCause('task_paused'))
    } else if (action === 'restart') {
      // A finished, cancelled or failed task could only be replaced by creating a
      // new one and retyping everything. Restarting keeps the objective, scope,
      // constraints and permission mode, and starts the loop again.
      if (state.status === 'running') throw new Error('assessment is already running')
      const graph = await this.graphFor(state.sessionId)
      this.startActivity(state, graph, this.runtimeFor(state), {
        objective: state.objective,
        kind: state.kind || 'recon',
        scopeLine: `Scope (never leave it): ${state.scope.join(', ')}`,
        constraints: state.constraints,
        fallbackAssets: state.targets,
        graph,
        ...(state.model ? { model: state.model } : {}),
        permissionMode: state.permissionMode || 'normal',
      })
      await this.persist(state)
    } else if (action === 'resume') {
      if (state.status !== 'paused') throw new Error(`cannot resume a ${state.status} assessment`)
      const graph = await this.graphFor(state.sessionId)
      // Operator messages that arrived while paused were held back; they belong
      // in the constraints before the first round of the resumed run.
      if (state.pendingMessages?.length) {
        for (const message of state.pendingMessages) {
          if (!state.constraints.includes(message)) state.constraints.push(message)
        }
        state.pendingMessages = []
      }
      const loop: LoopContext = {
        objective: state.objective,
        kind: state.kind || 'recon',
        scopeLine: `Scope (never leave it): ${state.scope.join(', ')}`,
        constraints: state.constraints,
        fallbackAssets: state.targets,
        graph,
        ...(state.model ? { model: state.model } : {}),
        // A resumed task keeps the mode it was created with.
        permissionMode: state.permissionMode || 'normal',
      }
      loop.onReview = (outcome: ReviewOutcome) => {
        state.reviews = state.reviews || []
        state.reviews.push({
          round: outcome.round,
          at: new Date().toISOString(),
          plan: outcome.plan,
          intents: outcome.intents,
          verdict: outcome.result.verdict,
          dimensions: outcome.result.dimensions,
          ...(outcome.result.revision ? { revision: outcome.result.revision } : {}),
          revised: outcome.revised,
          ...(outcome.result.error ? { error: outcome.result.error } : {}),
        })
        if (state.reviews.length > MAX_REVIEWS) state.reviews.splice(0, state.reviews.length - MAX_REVIEWS)
      }
      this.startActivity(state, graph, this.runtimeFor(state), loop)
      await this.persist(state)
    } else if (action === 'cancel') {
      const run = this.runs.get(id)
      if (run) {
        this.cancelRequested.add(id)
        run.controller.abort(cancelCause('task_cancelled'))
      } else if (state.status === 'paused' || state.status === 'running') {
        state.status = 'cancelled'
        state.endedAt = new Date().toISOString()
        await this.persist(state)
      } else {
        throw new Error(`cannot cancel a ${state.status} assessment`)
      }
    } else if (action === 'delete') {
      // The run is cleared in the promise's `finally`, which lands a tick after the status is
      // written as done. Between those two moments the task is finished but `runs` still holds
      // it, and deleting it failed with "stop the assessment before deleting it" — asking the
      // user to stop something that had already stopped. The status is the authority; the run
      // map is only a handle.
      if (this.runs.has(id) && state.status === 'running') {
        throw new Error('stop the assessment before deleting it')
      }
      this.runs.delete(id)
      this.states.delete(id)
      if (this.dir) await fs.promises.rm(path.join(this.dir, `${id}.json`), { force: true }).catch(() => {})
      // A craft project is a folder of captures and checks the task owned. Left
      // behind it becomes an orphan nobody can open from the panel again, so it
      // is removed with the task — and only when it really is this task's own
      // project folder, never something the caller pointed at.
      const craftRoot = state.craftRoot
      if (craftRoot && path.basename(path.dirname(craftRoot)) === 'craft' && path.basename(craftRoot) === id) {
        await fs.promises.rm(craftRoot, { recursive: true, force: true }).catch(() => undefined)
      }
    } else {
      throw new Error(`unknown control action: ${action}`)
    }
    return state
  }

  /** The live run context for a session, if an assessment (or a registered deep_scan) is running. */
  activeFor(sessionId: string): ReconRunContext | undefined {
    return this.activeBySession.get(sessionId)
  }

  /**
   * What this task may read from the tasks it inherits from.
   *
   * Deliberately narrow. A source contributes its conclusions (facts, findings),
   * what it was trying to do, and how much it left undone as a *count*. Its open
   * intents are not passed on: an intent is work claimed from a frontier, and a
   * frontier belongs to the run that owns it. Handing them over would let two
   * runs claim the same direction, and would make this task's plan look like it
   * had already decided things it has not.
   *
   * A source in the same session is skipped, because the session shares one
   * graph — everything it knows is already in the local view, and repeating it
   * would be the same information twice under a different heading.
   */
  private async relatedViews(state: AssessmentState): Promise<RelatedTaskView[]> {
    const ids = (state.sources || []).filter((id) => id && id !== state.id)
    const views: RelatedTaskView[] = []
    for (const id of ids.slice(0, MAX_RELATED_TASKS)) {
      const source = this.states.get(id)
      if (!source || source.sessionId === state.sessionId) continue
      try {
        const graph = await this.graphFor(source.sessionId)
        const snapshot = graph.toJSON()
        const facts = snapshot.nodes.filter((node) => node.kind === 'fact' && node.status !== 'origin')
        const findings = snapshot.nodes.filter((node) => node.kind === 'finding')
        const goals = snapshot.nodes.filter((node) => node.kind === 'goal')
        views.push({
          id: source.id,
          objective: source.objective,
          status: source.status,
          goals: { met: goals.filter((goal) => goal.status === 'met').length, total: goals.length },
          counts: { facts: facts.length, findings: findings.length, assets: snapshot.assets.length },
          recentFacts: facts.slice(-RELATED_FACTS).map((node) => ({ id: node.id, text: clip(node.text, 400) })),
          findings: findings.slice(-RELATED_FINDINGS).map((node) => ({ id: node.id, text: clip(node.text, 400) })),
          openIntents: snapshot.nodes.filter((node) => node.kind === 'intent' && (node.status === 'open' || node.status === 'paused')).length,
        })
      } catch {
        // A source whose graph cannot be read contributes nothing rather than
        // failing the overview: the local task is still workable without it.
        continue
      }
    }
    return views
  }

  /** deep_scan registers its own run so its workers get the same tool surface. */
  registerRun(sessionId: string, holder: ReconRunContext): void {
    this.activeBySession.set(sessionId, holder)
  }

  releaseRun(sessionId: string): void {
    this.activeBySession.delete(sessionId)
  }

  /** A resumed run needs the same model plumbing the creating call had. */
  private runtimeFor(state: AssessmentState): LoopRuntime {
    const runtime = this.sessionRuntimes.get(state.sessionId)
    if (!runtime) throw new Error('no model runtime available for resuming — open the panel or ask the agent, then resume again')
    return runtime
  }

  /** Last model plumbing seen for a session; refreshed by every tool call. */
  private sessionRuntimes = new Map<string, LoopRuntime>()

  /** Steering: a hint lands on the session graph where the planner will read it. */
  async hint(id: string, text: string): Promise<void> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    const trimmed = String(text || '').trim()
    if (!trimmed) throw new Error('hint text is required')
    const graph = await this.graphFor(state.sessionId)
    graph.addHint(trimmed, state.targets)
    state.activity.push({ at: new Date().toISOString(), round: -1, kind: 'hint', text: trimmed })
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
    await this.persist(state)
  }

  /**
   * Talk to a running agent.
   *
   * The message goes into the live run's constraints array, which every planning
   * and worker prompt re-reads, so it takes effect on the very next round instead
   * of waiting for a restart. A run that is not live still records the message in
   * its activity and keeps it for the next resume.
   */
  /**
   * Record a retest as a session of its own.
   *
   * A retest is a separate conversation against a separate target question, so it
   * belongs in the session list next to the planners and workers rather than
   * being a line under a finding. The finding id travels as `refId`, which is what
   * the UI uses to join the lane back to its retest record.
   */
  async recordRetestSession(id: string, input: { findingId: string; retestId: string; title: string; verdict?: string }): Promise<void> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) return
    const at = new Date().toISOString()
    state.sessions = state.sessions || []
    state.sessions.push({
      id: `ses_rt_${Date.now().toString(36)}_${input.retestId.slice(-6)}`,
      kind: 'retest',
      title: input.title,
      refId: input.retestId,
      round: -1,
      startedAt: at,
    })
    if (state.sessions.length > MAX_SESSIONS) state.sessions.splice(0, state.sessions.length - MAX_SESSIONS)
    state.activity.push({ at, round: -1, kind: 'retest', text: input.verdict ? `${input.title} · ${input.verdict}` : input.title })
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
    await this.persist(state)
  }

  async say(id: string, text: string): Promise<{ delivered: boolean; queued: boolean }> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    const trimmed = String(text || '').trim()
    if (!trimmed) throw new Error('message text is required')

    const entry = `操作员指示：${trimmed}`
    const live = this.activeBySession.get(state.sessionId)
    const delivered = !!(live && Array.isArray(live.constraints))
    if (delivered) live!.constraints!.push(entry)
    else if (state.pendingMessages) state.pendingMessages.push(entry)
    else state.pendingMessages = [entry]

    state.activity.push({ at: new Date().toISOString(), round: -1, kind: 'operator', text: trimmed })
    if (state.activity.length > MAX_ACTIVITY) state.activity.splice(0, state.activity.length - MAX_ACTIVITY)
    await this.persist(state)
    return { delivered, queued: !delivered }
  }

  /**
   * Remember the model plumbing of the most recent call from a session, so a
   * paused task can resume even after a process restart — the panel polls the
   * list, which refreshes this, before the user can press resume.
   */
  rememberRuntime(sessionId: string, runtime: LoopRuntime): void {
    this.sessionRuntimes.set(sessionId, runtime)
    if (this.sessionRuntimes.size > 32) {
      const oldest = this.sessionRuntimes.keys().next().value
      if (oldest && oldest !== sessionId) this.sessionRuntimes.delete(oldest)
    }
  }

  /** Omit<AssessmentState, …> plus a couple of live counts the list shows. */
  async list(sessionId?: string): Promise<Array<Omit<AssessmentState, 'activity' | 'planSteps' | 'traceSteps'> & { goalProgress?: { met: number; total: number }; findingsCount?: number }>> {
    await this.ensureLoaded()
    const rows = [...this.states.values()]
      .filter((state) => !sessionId || state.sessionId === sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return Promise.all(rows.map(async ({ activity, planSteps, traceSteps, ...rest }) => {
      try {
        const graph = await this.graphFor(rest.sessionId)
        const nodes = graph.toJSON().nodes
        const goals = rest.goalIds.map((gid) => graph.node(gid)).filter(Boolean) as ExplorationNode[]
        const met = goals.filter((goal) => goal.status === 'met').length
        const findingsCount = nodes.filter((node) => node.kind === 'finding').length
        return {
          ...rest,
          ...(goals.length ? { goalProgress: { met, total: goals.length } } : {}),
          findingsCount,
        }
      } catch {
        return rest
      }
    }))
  }

  /** A worker session's execution trace (RECON 执行过程 rows). */
  trace(id: string, intentId: string): TraceStep[] {
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    const intent = String(intentId || '').trim()
    if (!intent) throw new Error('intent_id is required')
    return (state.traceSteps || []).filter((step) => step.intentId === intent)
  }

  /**
   * Compact live read of the craft project for the planner and the task page.
   * A project that cannot be opened returns an error row rather than hiding the
   * rest of the task.
   */
  private async craftSummary(state: AssessmentState): Promise<Record<string, any> | null> {
    if (state.kind !== 'craft' || !state.craftRoot) return null
    try {
      const project = await CraftProject.open(state.craftRoot)
      const differences = await project.differences()
      return {
        taskId: state.id,
        ...(await project.summary()),
        differences: differences.slice(0, 16),
        differenceTotal: differences.length,
        guide: 'assessments(action:"craft", operation:"study"|"build"|"check"|"request"|"ready"|"project"|"differences"|"artifacts", id:<task id>, ...)',
      }
    } catch (error) {
      return { root: state.craftRoot, stage: 'study', error: (error as Error)?.message || String(error) }
    }
  }

  async get(id: string): Promise<{ state: AssessmentState; live?: AssessmentLive; craft?: Record<string, any> | null }> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    let live: AssessmentLive | undefined
    try {
      const graph = await this.graphFor(state.sessionId)
      const nodes = graph.toJSON().nodes
      live = {
        coverage: graph.coverage(),
        goals: state.goalIds
          .map((gid) => graph.node(gid))
          .filter(Boolean)
          .map((node) => ({ id: node!.id, text: node!.text, status: String(node!.status) })),
        openIntents: graph.frontier().slice(0, 20).map((node) => ({ id: node.id, text: node.text, ...(node.priority != null ? { priority: node.priority } : {}) })),
        runningIntents: nodes.filter((node) => node.kind === 'intent' && node.status === 'running').length,
        findings: nodes.filter((node) => node.kind === 'finding').map((node) => ({ id: node.id, text: node.text, status: String(node.status) })),
        digests: graph.digests().length,
        sessions: (state.sessions || []).map((entry) => {
          if (entry.kind !== 'worker' || !entry.refId) return { ...entry, status: 'done' }
          const node = graph.node(entry.refId)
          const status = !node ? 'done'
            : node.status === 'open' ? 'queued'
            : String(node.status)
          return { ...entry, status }
        }),
        usage: state.usage || { llmCalls: 0, inTokens: 0, outTokens: 0 },
      }
    } catch {
      // A graph that cannot be read right now does not hide the task's ledger.
    }
    const craft = await this.craftSummary(state)
    return { state, live, ...(craft ? { craft } : {}) }
  }

  /**
   * Render a task's graph into a Markdown deliverable — the report module, fed
   * by the same graph the panel draws. No step is described that the graph does
   * not show. With `preview` the markdown comes back without touching disk.
   */
  async report(id: string, outPath: string | undefined, cwd: string, preview = false): Promise<{ path?: string; markdown?: string; findings: number; pct: number | null }> {
    await this.ensureLoaded()
    const state = this.states.get(id)
    if (!state) throw new Error(`unknown assessment: ${id}`)
    const graph = await this.graphFor(state.sessionId)
    const markdown = renderAssessmentReport(state, graph)
    const findings = graph.toJSON().nodes.filter((node) => node.kind === 'finding').length
    const pct = graph.coverage().scope.pct
    if (preview) return { markdown, findings, pct }
    const resolved = path.resolve(cwd || process.cwd(), outPath && String(outPath).trim() ? String(outPath).trim() : `assessment-${id}.md`)
    await writeFileAtomic(resolved, markdown)
    return { path: resolved, findings, pct }
  }
}
