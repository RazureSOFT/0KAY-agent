// The `prepareTask` stage: turn a task id and a prompt into a context.
//
// Everything here runs before the first model call and decides what the loop
// will be looking at: where it runs, what it was given, what role it plays, and
// which skill was invoked. The original code had these interleaved with the
// library stage and the gate construction inside one 631-line method, which made
// it impossible to answer "what does the agent know before it starts" without
// reading all of it.
//
// Two rules are load-bearing:
//
//   - the workdir is resolved and *checked* before anything is read from it. A
//     task pointed at a file instead of a directory used to fail much later, as
//     a tool error, which reads as "the agent is broken" rather than "the
//     workspace is wrong".
//   - a read-only role sets `read_only_tools` on the context. The role has to be
//     read-only in the sandbox too; otherwise it is handed a writable sandbox and
//     refused at the tool gate instead, which reads as a bug rather than as the
//     role's contract.

import * as path from 'node:path';
import { stat } from 'node:fs/promises';
import type { AgentContext } from '../agent.js';
import type { Message } from '../../provider/mocr.js';
import { applyRoleBrief, resolveRole, roleForAgentType } from '../roles.js';

export interface PreparedTask {
  context: AgentContext;
  /** The resolved workspace. The loop uses it for notes and for the system prompt. */
  cwd: string;
  /** The prompt after attachments were appended. */
  prompt: string;
}

export interface PrepareTaskDeps {
  taskId: string;
  prompt: string;
  type: string;
  forceSkill: string;
  depth: number;
  options: Record<string, string>;
  signal: AbortSignal;
  /** Resolves `options.workspace` / `options.project` to a path. */
  resolveWorkspacePath(selector: string): Promise<string>;
  /**
   * Registers the workspace root before the existence check.
   *
   * The roots are what `isPathAllowed` consults, so a task pointed at a new
   * project could not be given access to it if this ran after the check.
   */
  allowRoot(cwd: string): void;
  /** Extracts text and images from `options.attachments`. */
  collectAttachments(spec: string, signal: AbortSignal, taskId: string): Promise<{ text: string; images: Array<{ type: string; text?: string; imageUrl?: string; mimeType?: string }> }>;
  /** Registers the task's session with the workspace that owns the path. */
  attachSession(cwd: string, sessionId: string): Promise<void>;
  /** Creates the workspace's own agent directory on first use. */
  ensureWorkspace(cwd: string): Promise<void>;
}

/**
 * Build the context.
 *
 * A separate function rather than a method so the ordering can be tested without
 * an Agent: the order is the contract (resolve, then check, then read, then
 * attach), and getting it wrong produces failures that look like tool bugs.
 */
export async function prepareTask(deps: PrepareTaskDeps): Promise<PreparedTask> {
  let workdir = deps.options.workdir;
  const selector = deps.options.workspace || deps.options.project;
  if (!workdir && selector) workdir = await deps.resolveWorkspacePath(String(selector));
  const cwd = workdir ? path.resolve(workdir) : process.cwd();
  // Registered before the existence check (see `allowRoot`).
  deps.allowRoot(cwd);
  // A missing path and a path that is a file both have to fail here, with the
  // same sentence: the caller pointed the task at something that is not a
  // workspace, and which of the two it was is not the model's problem to
  // diagnose later from a tool error.
  const info = await stat(cwd).catch(() => undefined);
  if (!info || !info.isDirectory()) throw new Error(`Workspace is not a directory: ${cwd}`);

  const sessionId = String(deps.options.session_id || '');
  if (sessionId) await deps.attachSession(cwd, sessionId).catch(() => { });

  let prompt = deps.prompt;
  let initialParts: Array<{ type: string; text?: string; imageUrl?: string; mimeType?: string }> | undefined;
  if (deps.options.attachments) {
    const { text, images } = await deps.collectAttachments(deps.options.attachments, deps.signal, deps.taskId);
    if (text) prompt += `\n\nAttachments: the user uploaded these files. Text is extracted below where the format allows it, and every file is saved at the path shown — read it with a tool if you need the raw bytes.\n${text}`;
    if (images.length) initialParts = [{ type: 'text', text: prompt }, ...images];
  }

  const context: AgentContext = {
    taskId: deps.taskId,
    prompt,
    // Empty here and filled in below, after the role brief. The first message
    // is rewritten once (the brief goes on it), and a log that recorded the
    // pre-rewrite text would disagree with the array by exactly one message —
    // which is how the double write reported this the first time it ran.
    history: [],
    todo: [],
    signal: deps.signal,
    sessionId,
    cwd,
    options: deps.forceSkill ? { ...deps.options, force_skill: deps.forceSkill } : deps.options,
  };

  if (deps.depth === 0) {
    try { await deps.ensureWorkspace(cwd) } catch { }
  }

  // A role is what this task is for. The brief goes on the first user message
  // rather than the system prompt so it reads as part of the job rather than as
  // standing policy, and so the system-prompt token budget stays about the tool
  // surface.
  const role = resolveRole(deps.options.agent_role) || roleForAgentType(deps.type);
  const first: Message = role
    ? { role: 'user', content: applyRoleBrief(prompt, role) }
    : initialParts
      ? { role: 'user', content: '', parts: initialParts as any }
      : { role: 'user', content: prompt };
  if (role?.readOnly) context.options.read_only_tools = '1';
  context.history.push(first);

  return { context, cwd, prompt };
}
