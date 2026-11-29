// Pure helpers that used to sit at the top of `agent.ts`.
//
// Every one of them is a function of its arguments: no agent, no settings, no
// filesystem. They were only in that file because that is where they were first
// needed, and each carries a rule worth stating on its own:

import { coreFetch, coreHeaders, coreHttpBase } from '../connection.js';

/** Usage recorded for one finished model turn, as Core's /api/usage/record expects it. */
export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  model: string;
  sessionId: string;
  requestId: string;
}

/**
 * Send one turn's token usage to Core.
 *
 * Deliberately not awaited: this is a metric, and a slow or refused POST must
 * not add latency to a turn or fail it. The catch is empty for the same reason —
 * usage that could not be reported is a gap in a chart, not an error worth
 * surfacing to the user.
 */
export function reportUsage(usage: TurnUsage): void {
  if (usage.promptTokens <= 0 && usage.completionTokens <= 0) return;
  const body = {
    request_id: usage.requestId,
    session_id: usage.sessionId,
    model: usage.model,
    prompt_tokens: usage.promptTokens,
    completion_tokens: usage.completionTokens,
    cached_tokens: usage.cachedTokens,
  };
  void coreFetch(`${coreHttpBase()}/api/usage/record`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...coreHeaders() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  }).catch(() => { });
}

/** An integer from the environment, or the fallback when it is absent or out of range. */
export function envCount(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number(process.env[name]);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(max, Math.floor(parsed));
}

/**
 * The todo list as the model is shown it.
 *
 * Status marks are `[x]` / `[>]` / `[ ]` rather than words because this block
 * is prepended to every turn: one character per item is the difference between
 * a reminder and a second prompt. `cancelled` items are dropped entirely — they
 * are the model's own scratch space and listing them would make the remaining
 * count wrong.
 */
export function formatTodoList(todo?: Array<{ content?: string; status?: string }>): string {
  const items = (todo || []).filter((item) => item && String(item.content || '').trim() && item.status !== 'cancelled');
  if (!items.length) return '';
  const mark = (status?: string) => status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]';
  const remaining = items.filter((item) => item.status !== 'completed').length;
  const lines = items.map((item) => `${mark(item.status)} ${String(item.content).trim()}`);
  return `Current todo list — ${remaining} item(s) remaining. Keep it current with todowrite and exactly one item in_progress:\n${lines.join('\n')}`;
}

/**
 * A tool call's arguments, for the audit trail.
 *
 * The bulk fields are removed rather than truncated: a `content` or `oldString`
 * is the whole file, and keeping 12k of it in an audit row makes the trail
 * unreadable while telling a reviewer nothing the tool name does not. What is
 * left is the shape of the call — paths, patterns, commands.
 */
export function serializeToolArgs(args: Record<string, any>): string {
  try {
    const clean: Record<string, any> = { ...(args || {}) };
    for (const key of ['content', 'oldString', 'newString']) delete clean[key];
    if (Array.isArray(clean.patches)) {
      clean.patches = clean.patches.map((patch: any) => {
        if (!patch || typeof patch !== 'object') return patch;
        const rest = { ...patch };
        delete rest.oldString;
        delete rest.newString;
        return rest;
      });
    }
    const json = JSON.stringify(clean) ?? '{}';
    return json.length > 12000 ? json.slice(0, 12000) + '…' : json;
  } catch {
    return '{}';
  }
}

/**
 * Every balanced `{...}` in a model's prose, in order, up to `limit`.
 *
 * Models that were trained to emit tool calls sometimes narrate before them:
 * "Let me look at the file. {"path": "a.ts"}". A plain `JSON.parse` of the whole
 * reply fails on the prose, so each candidate is tried in turn.
 *
 * The scan tracks string state and escapes rather than counting braces, because
 * a `}` inside a string is not the end of the object — `{"content": "if (x) { y }"}`
 * is a single object and a brace counter would cut it in half.
 */
export function jsonObjectCandidates(text: string, limit = 5): string[] {
  const out: string[] = [];
  for (let start = text.indexOf('{'); start >= 0 && out.length < limit; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { out.push(text.slice(start, i + 1)); break; }
    }
  }
  return out;
}

const FILE_MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch', 'document', 'slides']);
let fileMutationChain: Promise<unknown> = Promise.resolve();

/**
 * Run file-mutating tools one at a time, per process.
 *
 * A read-then-write pair issued in the same batch is the ordinary case: `edit`
 * computes `oldString` against the file as it is, so two edits to one file in
 * parallel means the second either fails to match or overwrites the first. The
 * queue costs nothing for tools that do not mutate and is the whole fix for the
 * ones that do.
 */
export function serializeFileMutation<T>(tool: string, task: () => Promise<T>): Promise<T> {
  if (!FILE_MUTATING_TOOLS.has(tool)) return task();
  const run = fileMutationChain.then(task, task);
  fileMutationChain = run.catch(() => { });
  return run;
}
