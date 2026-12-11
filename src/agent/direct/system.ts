// The panel's system routes: approvals, the context meter, model windows, host
// stats, the browser and computer-use previews, and the terminal.
//
// These were the tail of `Agent.runDirect` — the branches that do not touch a
// task or a file but answer a question the settings panel asked. They are
// grouped here because they share one property: every one of them is a *report*
// except `terminal_exec`, which is the only route here that acts on the world.
//
// Three rules are load-bearing and are why this is not a file move:
//
//   - **The meter resolves its window the same way the loop does.** It used to
//     call `inferContextWindow` with the name table alone, so it reported the
//     table's number even when the loop had a better one, and once the table
//     fell back to its default the panel showed 128k for a 1M model. Both
//     numbers now come from one call, so the meter and the compaction threshold
//     cannot disagree.
//   - **Every provider lookup is bounded.** A cold catalogue fetch is a network
//     round trip and the panel is waiting on this call; letting it hold the
//     response hostage turns a slow lookup into a blank panel. The name table
//     answers when the bound expires, and the value is remembered.
//   - **A preview route reports failure as data, not as an error.** The browser
//     and computer-use panels poll these, and a 500 for "the browser is not
//     running" renders as a broken panel rather than a closed one.

import * as os from 'node:os';
import * as path from 'node:path';
import type { DirectResult } from './workspace.js';

/** Everything these routes touch, passed explicitly so each one is testable alone. */
export interface SystemRouteDeps {
  /** `stateKey` for this call: the session the panel is looking at. */
  stateKey: string;
  approvals: {
    list(sessionId: string): unknown;
    decide(id: string, allow: boolean, executorId: string): boolean;
    request(id: string, kind: string, tool: string, args: Record<string, any>, cwd: string): Promise<unknown>;
  };
  /**
   * The gate's own record: every tool call the policy chain allowed or refused,
   * with what it then did.
   *
   * A report route, like the rest of this file. The log was written and never
   * read, which made "who let that run, and did it work" a question with no
   * answer despite the answer being in memory.
   */
  audit: {
    list(filter: { tool?: string; verdict?: 'allow' | 'block'; since?: number; limit?: number }): unknown;
    summary(): unknown;
  };
  settings: {
    model_id: string;
    context_window: number;
    enable_browser_tool: boolean;
    enable_computer_use: boolean;
    enable_terminal: boolean;
    default_agent_type: string;
  };
  /** The model the last turn ran, for a meter that must describe what is on screen. */
  activeModel: string;
  /** The last model this process resolved, for a session that has not run yet. */
  lastKnownModel: string;
  defaultModelId(): Promise<string>;
  /** The router. Only `modelContextLength`/`cachedContextLength`/`warmContextLengths` are read. */
  provider: {
    modelContextLength?(modelId: string, signal: AbortSignal | undefined): Promise<number>;
    warmContextLengths?(models: string[]): Promise<unknown>;
    cachedContextLength?(modelId: string): number;
  };
  /** The panel's own token breakdown. Injected: it renders the real prompt. */
  contextBreakdown(cwd: string, conversationTokens: number, window: number): Record<string, number>;
  /** Prompt tokens the last turn reported for a session, or 0. */
  sessionPromptTokens(sessionId: string): number;
  browser: {
    probe(): Promise<any>;
    action(name: string, args: Record<string, any>): Promise<any>;
    getStatus(): any;
  };
  /** The computer-use tool instance, for its frame stream. */
  computerUse(): any;
  mcp: unknown;
  terminal: {
    label(): Promise<string>;
    run(command: string, cwd: string, timeoutMs: number, label: string): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  /** Window inference, shared with the loop so the two cannot diverge. */
  inferWindow(modelId: string, configured: number, probe: number): { tokens: number; source: string };
  compactTier(used: number, window: number, modelId: string): string;
  compactPolicy(modelId: string): unknown;
  cacheProfileFor(modelId: string): unknown;
  prefixHash(sessionId: string): string;
  cacheHitRate(sessionId: string): number;
  cacheTotals(sessionId: string): { prompt: number; cached: number };
  resolveWindows(models: string[], configured: number, lookup: (id: string) => number): unknown;
}

const ok = (payload: unknown): DirectResult => ({ success: true, result: JSON.stringify(payload), error: '' });
const fail = (error: string): DirectResult => ({ success: false, result: '', error });

/** A cold provider lookup may not hold a panel hostage past this. */
const LOOKUP_BUDGET_MS = 2500;

/**
 * Serve one system route, or `null` when the tool belongs to someone else.
 *
 * Returning `null` rather than a failure is what lets `runDirect` keep its own
 * dispatch: a route it does not own must look exactly like one never registered.
 */
export async function systemRoute(
  tool: string,
  parsed: Record<string, any>,
  deps: SystemRouteDeps,
): Promise<DirectResult | null> {
  switch (tool) {
    case 'approval_list':
      return ok(deps.approvals.list(String(parsed.session_id || '')));

    case 'approval_decide': {
      // Validate the payload before looking anything up: a malformed request
      // should not be answered with a story about the approval's lifecycle.
      if (typeof parsed.allow !== 'boolean') return fail('allow must be boolean');
      const decided = deps.approvals.decide(String(parsed.id || ''), parsed.allow, String(parsed.executor_id || ''));
      return {
        success: decided,
        result: JSON.stringify({ ok: decided }),
        error: decided ? '' : 'Approval expired, not found, or owned by another executor',
      };
    }

    case 'audit_list': {
      // Filters are validated here rather than passed through: `limit: 0` means
      // "no limit" to the log, and a caller reading a typo as "give me
      // everything" is how a panel request turns into a 2000-entry response.
      const verdict = parsed.verdict === 'block' ? 'block' : parsed.verdict === 'allow' ? 'allow' : undefined;
      const since = Number(parsed.since);
      const limit = Number(parsed.limit);
      return ok({
        ...(deps.audit.list({
          ...(typeof parsed.tool === 'string' && parsed.tool ? { tool: parsed.tool } : {}),
          ...(verdict ? { verdict } : {}),
          ...(Number.isFinite(since) && since > 0 ? { since } : {}),
          ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        }) as Record<string, unknown>),
        summary: deps.audit.summary(),
      });
    }

    case 'context_usage':
      return contextUsage(parsed, deps);
    case 'model_windows':
      return modelWindows(parsed, deps);

    case 'host_status':
      return hostStatus();

    case 'browser_status': {
      const status = await deps.browser.probe();
      return ok({ ...status, enabled: deps.settings.enable_browser_tool });
    }

    case 'browser_view': {
      const status = await deps.browser.probe();
      if (!status.running) {
        return ok({ running: false, enabled: deps.settings.enable_browser_tool, available: status.available, image: '' });
      }
      try {
        const shot = await deps.browser.action('screenshot', { format: 'jpeg' });
        const current = deps.browser.getStatus();
        return ok({
          running: true,
          enabled: deps.settings.enable_browser_tool,
          url: current.url,
          title: current.title,
          canGoBack: current.canGoBack,
          canGoForward: current.canGoForward,
          tabs: current.tabs,
          viewportWidth: current.viewportWidth,
          viewportHeight: current.viewportHeight,
          mime: shot.mime,
          image: shot.base64,
        });
      } catch (error: any) {
        // A screenshot that failed is still a browser the panel can show, so the
        // route succeeds and the reason travels as a field.
        return ok({ running: true, url: status.url, image: '', error: error?.message || String(error) });
      }
    }

    case 'browser_frame': {
      const status = await deps.browser.probe();
      if (!status.running) return ok({ running: false, image: '' });
      try {
        const shot = await deps.browser.action('frame', {});
        return ok({ running: true, image: shot.image || '', mime: shot.mime || 'image/jpeg', at: shot.at || 0 });
      } catch (error: any) {
        return ok({ running: true, image: '', error: error?.message || String(error) });
      }
    }

    case 'computeruse_status':
      return ok({
        enabled: !!deps.settings.enable_computer_use,
        supported: ['win32', 'darwin', 'linux'].includes(process.platform),
      });

    case 'computeruse_frame':
      return computerUseFrame(parsed, deps);

    case 'terminal_exec':
      return terminalExec(parsed, deps);

    default:
      return null;
  }
}

async function contextUsage(parsed: Record<string, any>, deps: SystemRouteDeps): Promise<DirectResult> {
  try {
    const cwd = typeof parsed.cwd === 'string' && parsed.cwd ? parsed.cwd : process.cwd();
    const sessionId = String(parsed.session_id || '');
    // The UI passes the model it is showing; that is the one the meter must
    // describe. Falling straight to `activeModel` made the meter report
    // whichever model ran last, and when neither was known it fell to the name
    // table's default — which is why a fresh session showed 128k for a model
    // that publishes 1M, with `window_model` empty.
    const modelId = String(parsed.model_id || '') || deps.activeModel || deps.settings.model_id
      || deps.lastKnownModel || await deps.defaultModelId();

    let probe = 0;
    if (modelId && typeof deps.provider.modelContextLength === 'function') {
      probe = await Promise.race([
        deps.provider.modelContextLength(modelId, undefined).catch(() => 0),
        new Promise<number>((resolve) => setTimeout(() => resolve(0), LOOKUP_BUDGET_MS)),
      ]);
    }

    // Resolved the same way the loop resolves it, so the meter and the
    // compaction threshold cannot disagree.
    const windowInfo = deps.inferWindow(modelId, deps.settings.context_window || 0, probe);
    const window = Number(parsed.window) || windowInfo.tokens;
    const breakdown = deps.contextBreakdown(cwd, Number(parsed.conversation_tokens) || 0, window);
    const lastPrompt = sessionId ? deps.sessionPromptTokens(sessionId) : 0;

    return ok({
      ...breakdown,
      last_prompt_tokens: lastPrompt,
      // The meter showing a fallback value is otherwise indistinguishable from a
      // model that genuinely has that window, and the reason is not visible from
      // the UI.
      window_source: windowInfo.source,
      window_model: modelId,
      compact_tier: deps.compactTier(lastPrompt || breakdown.used, window, modelId),
      cache: {
        prefix_hash: sessionId ? deps.prefixHash(sessionId) : '',
        cache_profile: deps.cacheProfileFor(modelId),
        // Reported because the losing case is silent: a system prompt that
        // changes every turn still produces a correct answer, just a full-price
        // one. Measured over the session, so a single cold first turn does not
        // read as a regression.
        hit_rate: sessionId ? Number(deps.cacheHitRate(sessionId).toFixed(4)) : 0,
        session_prompt_tokens: sessionId ? deps.cacheTotals(sessionId).prompt : 0,
        session_cached_tokens: sessionId ? deps.cacheTotals(sessionId).cached : 0,
      },
    });
  } catch (error: any) {
    return fail(error?.message || 'context_usage failed');
  }
}

async function modelWindows(parsed: Record<string, any>, deps: SystemRouteDeps): Promise<DirectResult> {
  // Resolve the window for every model of one provider, for the settings list.
  //
  // This exists because the catalogue stores `context_window` but nothing fills
  // it in: on this machine 243 of 243 entries were 0, so a panel reading that
  // field would have shown "unknown" for every model. The number the agent
  // actually budgets against is resolved at run time, so it can only be reported
  // by the agent — and probing each model would be one round trip each.
  try {
    const models = Array.isArray(parsed.models) ? parsed.models.map((model: any) => String(model || '')) : [];
    if (!models.length) return ok({ windows: [] });
    const configured = Number(deps.settings.context_window) || 0;
    if (!configured && typeof deps.provider.warmContextLengths === 'function') {
      // One catalogue fetch for the whole list, bounded: a cold fetch is a
      // network round trip and the panel is waiting on this call.
      await Promise.race([
        deps.provider.warmContextLengths(models).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, LOOKUP_BUDGET_MS)),
      ]);
    }
    const lookup = (modelId: string) => (typeof deps.provider.cachedContextLength === 'function'
      ? deps.provider.cachedContextLength(modelId)
      : 0);
    return ok({ windows: deps.resolveWindows(models, configured, lookup) });
  } catch (error: any) {
    return fail(error?.message || 'model_windows failed');
  }
}

async function hostStatus(): Promise<DirectResult> {
  const sample = () => os.cpus().reduce(
    (sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + Object.values(cpu.times).reduce((a, b) => a + b, 0) }),
    { idle: 0, total: 0 },
  );
  const before = sample();
  // A CPU percentage needs two samples. 250ms is short enough that the panel's
  // poll does not notice and long enough to be a measurement rather than noise.
  await new Promise((resolve) => setTimeout(resolve, 250));
  const after = sample();
  return ok({
    cpu_percent: Math.max(0, Math.min(100, 100 * (1 - (after.idle - before.idle) / Math.max(1, after.total - before.total)))),
    memory_percent: 100 * (1 - os.freemem() / os.totalmem()),
    sampled_at: new Date().toISOString(),
  });
}

async function computerUseFrame(parsed: Record<string, any>, deps: SystemRouteDeps): Promise<DirectResult> {
  if (!deps.settings.enable_computer_use) return ok({ running: false, enabled: false, image: '' });
  const capture = deps.computerUse();
  if (!capture || typeof capture.streamFrame !== 'function') {
    // Enabled but not capturable: the panel shows a live-but-blank frame rather
    // than an error, because the toggle being on is the answer to "is it on".
    return ok({ running: false, enabled: true, image: '', error: 'capture unavailable' });
  }
  try {
    const isWin = process.platform === 'win32';
    const after = Number(parsed.after) || 0;
    const frame = await capture.streamFrame(isWin ? undefined : {
      cwd: process.cwd(),
      taskId: deps.stateKey,
      agentType: deps.settings.default_agent_type,
      todo: [],
      mcp: deps.mcp,
    }, after);
    if (frame?.image) {
      return ok({
        running: true,
        enabled: true,
        image: frame.image,
        mime: frame.mime || 'image/jpeg',
        width: frame.width,
        height: frame.height,
        at: frame.at,
      });
    }
    // No frame yet, but the stream may be warming. Reporting "running" with an
    // empty image is what keeps the panel from flashing its empty state.
    const alive = typeof capture.streamAlive === 'function' ? capture.streamAlive() : false;
    return ok({ running: alive, enabled: true, image: '', at: frame?.at, warming: alive });
  } catch (error: any) {
    return ok({ running: false, enabled: true, image: '', error: error?.message || String(error) });
  }
}

async function terminalExec(parsed: Record<string, any>, deps: SystemRouteDeps): Promise<DirectResult> {
  try {
    // The setting is checked here rather than by the caller: a disabled terminal
    // must be a refusal with a reason the panel can show, not a missing tool.
    if (!deps.settings.enable_terminal) throw new Error('terminal-disabled: enable it in the agent plugin settings');
    const command = String(parsed.command || '');
    if (!command.trim()) throw new Error('command is required');
    const cwd = path.resolve(parsed.cwd ? String(parsed.cwd) : process.cwd());
    const timeoutMs = Math.max(1000, Math.min(Number(parsed.timeout) || 120000, 300000));
    const label = await deps.terminal.label();
    // Approval before execution, and the refusal is the answer: a queued
    // command that was never approved must not read as a command that ran.
    try {
      await deps.approvals.request(deps.stateKey, 'direct', 'terminal_exec', parsed, cwd);
    } catch (error: any) {
      return fail(error.message);
    }
    const { stdout, stderr, exitCode } = await deps.terminal.run(command, cwd, timeoutMs, label);
    return ok({ cwd, stdout, stderr, exitCode });
  } catch (error: any) {
    return fail(error?.message || 'terminal_exec failed');
  }
}
