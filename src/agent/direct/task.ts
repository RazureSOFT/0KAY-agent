// The task-scoped direct tools: the ones the WebUI calls to steer a turn that is
// still running, correct its ledger, and manage the workspace library.
//
// These were inline in `Agent.runDirect`, which is one long branch table, and
// they are the branches with the most judgement in them rather than the most
// code. Three rules live here and none of them is obvious from a signature:
//
//   - A ledger edit never buys a score. The completion rate is recomputed from
//     the rows, so deleting every row reports 0%, not whatever the caller sent.
//   - An edit only applies to a task this executor is still running. A finished
//     task's ledger is read-only, and saying so is the honest answer rather than
//     a silent no-op.
//   - A cancel that finds nothing has two causes that are not the same outcome:
//     the task stopped running here (a real failure), or the drain already took
//     the entry (the user's text *was applied*). Reporting the second as a
//     failure put a conflict blob in the composer for an action that succeeded.

import * as path from 'node:path';
import type { DirectResult } from './workspace.js';

/** The library is per-workspace and lazily loaded; only `load`/`add`/`list` are used. */
export interface LibraryLike {
  load(): Promise<unknown>;
  flush(): Promise<unknown>;
  add(text: string, origin: string, source?: 'manual' | 'correction'): unknown;
  remove(id: string): boolean;
  list(): unknown[];
}

export interface SteeringLike {
  push(taskId: string, sessionId: string, text: string): { ok: boolean; queued?: number; id?: string; reason?: string };
  list(taskId: string): unknown[];
  pending(taskId: string): unknown;
  remove(taskId: string, id: string): boolean;
  activeTasks: string[];
}

export interface TaskRouteDeps {
  /** Resolves the library for a workspace path. */
  libraryFor(workspace: string): LibraryLike;
  /** The queue behind `task_steer`. Process-wide, keyed by task. */
  steering: SteeringLike;
  /** The gate for a task this executor is running, or undefined. */
  gateFor(taskId: string): { setIntents(intents: any, approach: string | undefined, ctx: { taskId: string; sessionId: string }): { problems?: unknown }; ledger: { current: any } } | undefined;
  /** Persists one ledger row. Failures are swallowed: a metrics write must not fail an edit. */
  record(row: Record<string, unknown>): Promise<unknown>;
  /** `skills_dir` setting, or the registry's own writable directory. */
  skillsDir(): string;
  skills: {
    list(): Array<{ name: string; description: string; tags?: unknown; source?: unknown }>;
    save(name: string, content: string, dir: string): { name: string; description: string; source?: unknown };
    remove(name: string, dir: string): boolean;
  };
}

/**
 * Serve one task-scoped route, or `null` when the tool belongs to someone else.
 *
 * Returning `null` rather than a failure is what lets the caller keep its own
 * dispatch: a route it does not own must look exactly like a route that was
 * never registered here.
 */
export async function taskRoute(
  tool: string,
  args: Record<string, any>,
  deps: TaskRouteDeps,
): Promise<DirectResult | null> {
  if (tool === 'library_admin') return libraryAdmin(args, deps);
  if (tool === 'intent_edit') return intentEdit(args, deps);
  if (tool === 'task_steer') return steer(args, deps);
  if (tool === 'task_steer_status') return steerStatus(args, deps);
  if (tool === 'task_steer_cancel') return steerCancel(args, deps);
  if (tool === 'skills_admin') return skillsAdmin(args, deps);
  return null;
}

/** Routes the library learned from corrections, made visible and editable. */
async function libraryAdmin(args: Record<string, any>, deps: TaskRouteDeps): Promise<DirectResult> {
  // A rule the user cannot see is a rule they cannot trust, and a wrong one
  // would otherwise live in the workspace forever.
  const action = String(args.action || 'list').toLowerCase();
  try {
    const workspace = path.resolve(String(args.workspace || process.cwd()));
    const library = deps.libraryFor(workspace);
    await library.load();
    if (action === 'add') {
      const rule = library.add(String(args.text || ''), 'added from the agent settings page', 'manual');
      await library.flush();
      return { success: !!rule, result: JSON.stringify({ rules: library.list() }), error: rule ? '' : 'empty rule, or one that already exists' };
    }
    if (action === 'remove') {
      const removed = library.remove(String(args.id || ''));
      await library.flush();
      return { success: removed, result: JSON.stringify({ rules: library.list() }), error: removed ? '' : 'no rule with that id' };
    }
    return { success: true, result: JSON.stringify({ workspace, rules: library.list() }), error: '' };
  } catch (error: any) {
    return { success: false, result: '', error: error?.message || 'library_admin failed' };
  }
}

async function intentEdit(args: Record<string, any>, deps: TaskRouteDeps): Promise<DirectResult> {
  // A person correcting the ledger of a turn that is still running here.
  const taskId = String(args.task_id || '');
  // Validate the payload before looking anything up: a malformed request
  // should not be answered with a story about the task's lifecycle.
  if (!taskId) return { success: false, result: '', error: 'task_id required' };
  if (!Array.isArray(args.intents)) return { success: false, result: '', error: 'intents must be an array' };
  const gate = deps.gateFor(taskId);
  if (!gate) return { success: false, result: '', error: `task ${taskId} is not running on this executor; its ledger is read-only now` };
  const sessionId = String(args.session_id || '');
  const approach = typeof args.approach === 'string' ? args.approach : undefined;
  const check = gate.setIntents(args.intents, approach, { taskId, sessionId });
  const state = gate.ledger.current;
  // Persist immediately so the panel's next poll sees the edit even if the turn
  // never writes another row (a finished turn writes none).
  await deps.record({
    task_id: taskId,
    caller_id: 'user',
    session_id: sessionId,
    kind: 'agent',
    state: 'running',
    intent: JSON.stringify(state),
  }).catch(() => undefined);
  return {
    success: true,
    result: JSON.stringify({
      intent: JSON.stringify(state),
      completionRate: state.completionRate,
      problems: check.problems,
    }),
    error: '',
  };
}

function steer(args: Record<string, any>, deps: TaskRouteDeps): DirectResult {
  // The UI's "say something while it works" path. The text is queued and
  // applied at the next tool boundary, so it cannot cut a write in half.
  const taskId = String(args.task_id || '');
  const text = String(args.text || '');
  if (!taskId) return { success: false, result: '', error: 'task_id required' };
  const queued = deps.steering.push(taskId, String(args.session_id || ''), text);
  // The full queue comes back so the browser can render the list it is looking
  // at rather than guessing what the server now holds.
  return {
    success: queued.ok,
    result: JSON.stringify({ queued: queued.queued, id: queued.id || '', reason: queued.reason || '', pending: deps.steering.list(taskId) }),
    error: queued.ok ? '' : (queued.reason || 'not queued'),
  };
}

function steerStatus(args: Record<string, any>, deps: TaskRouteDeps): DirectResult {
  const taskId = String(args.task_id || '');
  // `pending` is the list, in the same shape `task_steer` and `task_steer_cancel`
  // return, so the browser does not have to know which call produced it.
  // `queued` carries the count; `list` stays as an alias for older callers.
  const list = deps.steering.list(taskId);
  return { success: true, result: JSON.stringify({ active: deps.steering.activeTasks, pending: list, queued: list.length, list }), error: '' };
}

function steerCancel(args: Record<string, any>, deps: TaskRouteDeps): DirectResult {
  // Undo one queued instruction, before the drain picks it up.
  const taskId = String(args.task_id || '');
  const id = String(args.id || '');
  if (!taskId || !id) return { success: false, result: '', error: 'task_id and id required' };
  // `remove` returning false has two causes and they are not the same outcome.
  // The queue's own membership is what distinguishes them: a task still open
  // here but missing the id has been drained.
  const open = deps.steering.activeTasks.includes(taskId);
  const removed = deps.steering.remove(taskId, id);
  if (!removed && !open) {
    return { success: false, result: '', error: `task ${taskId} is not running on this executor` };
  }
  return {
    success: true,
    result: JSON.stringify({
      removed,
      // `applied` tells the browser which of the two outcomes this was, so it can
      // say "already applied" instead of silently dropping the click.
      applied: !removed,
      queued: deps.steering.pending(taskId),
      pending: deps.steering.list(taskId),
    }),
    error: '',
  };
}

function skillsAdmin(args: Record<string, any>, deps: TaskRouteDeps): DirectResult {
  try {
    const dir = deps.skillsDir();
    const action = String(args.action || 'list').toLowerCase();
    if (action === 'list') {
      return {
        success: true,
        result: JSON.stringify({
          dir,
          skills: deps.skills.list().map((s) => ({ name: s.name, description: s.description, tags: s.tags, source: s.source })),
        }),
        error: '',
      };
    }
    if (action === 'save') {
      const skill = deps.skills.save(String(args.name || ''), String(args.content || ''), dir);
      return { success: true, result: JSON.stringify({ name: skill.name, description: skill.description, source: skill.source }), error: '' };
    }
    if (action === 'delete') {
      const ok = deps.skills.remove(String(args.name || ''), dir);
      return { success: ok, result: JSON.stringify({ deleted: ok }), error: ok ? '' : `skill '${args.name}' not found` };
    }
    return { success: false, result: '', error: `unknown skills_admin action: ${action}` };
  } catch (error: any) {
    return { success: false, result: '', error: error?.message || 'skills_admin failed' };
  }
}
