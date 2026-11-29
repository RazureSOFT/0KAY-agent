// A planning run ends with a plan, not with code.
//
// The plan used to arrive as ordinary assistant text, which meant the UI could
// not tell "here is a plan, ready to build" from "here is a paragraph about a
// plan", and the user had to copy it into a new task by hand. This tool is the
// handoff point: the model submits the finished plan once, the UI gets a card
// with a Build button, and the plan text is what the build task starts from.

import { Tool, type ToolContext, type ToolResult } from './types.js';
import { success, failure } from './helpers.js';
import { taskRecorder } from '../task/records.js';
import { PLAN_SUFFIX } from '../sandbox/policy.js';
import { planVerdict, reviewPlan, type PlanReview } from '../agent/plan_review.js';
import { reviewOptions } from '../agent/plan_review_options.js';

export type PlanRisk = 'low' | 'med' | 'high';

export interface PlanStep {
  id: string;
  title: string;
  files: string[];
  verify: string;
  risk: PlanRisk;
}

/** The structured shape the planner submits alongside (or instead of) Markdown. */
export interface PlanDoc {
  goal: string;
  assumptions: string[];
  non_goals: string[];
  steps: PlanStep[];
  data_model?: string;
  api_changes?: string[];
  migration?: string;
  rollback?: string;
  tests: string[];
  open_questions: string[];
}

export interface PlanRecord {
  title: string;
  markdown: string;
  steps: number;
  /** Sections a thorough plan usually has and this one does not. Advisory only. */
  missing: string[];
  demoHtml?: string;
  structured?: PlanDoc;
  /** Mermaid source, so the plan has a picture and not only prose. */
  diagram?: string;
  openQuestions?: string[];
  createdAt: number;
  /** Project the plan belongs to; the build workspace defaults to this name. */
  project?: string;
  /** Absolute path of the `.plan.md` file once it is on disk. */
  file?: string;
}

const plans = new Map<string, PlanRecord>();

export function planFor(taskId: string): PlanRecord | undefined {
  return plans.get(taskId);
}

export function clearPlan(taskId: string): void {
  plans.delete(taskId);
}

// Each entry is "what this section is for" plus the words that indicate it.
// Both languages because a plan may be written in either.
const SECTIONS: Array<{ id: string; test: RegExp }> = [
  { id: 'problem', test: /(^|\n)#{1,6}.*(problem|context|why|问题|背景|现状)/i },
  { id: 'approach', test: /(^|\n)#{1,6}.*(approach|design|plan|方案|思路|设计)/i },
  { id: 'steps', test: /(^|\n)#{1,6}.*(step|change|implementation|步骤|改动|实施)/i },
  { id: 'verification', test: /(^|\n)#{1,6}.*(verif|test|check|验证|测试)/i },
  { id: 'risks', test: /(^|\n)#{1,6}.*(risk|rollback|风险|回滚)/i },
];

function countSteps(markdown: string): number {
  // Numbered items anywhere in the document. Rough, but it is a display number,
  // not a contract.
  return (markdown.match(/^\s*\d+[.)]\s+\S/gm) || []).length;
}

function firstHeading(markdown: string): string {
  const match = /^\s*#\s+(.+)$/m.exec(markdown);
  return match ? match[1].trim().slice(0, 120) : '';
}

export class PlanTool extends Tool {
  // Named `write_plan` because that is what it does: the plan is a file with a
  // fixed name, and the Build button on that file is how the next run starts.
  get name(): string {
    return 'write_plan';
  }

  get description(): string {
    return 'Write the finished implementation plan to disk for this planning run. Call it once, at the end, instead of finish. The file is named <project>_<timestamp>.plan.md at the workspace root, and the user gets a Build this plan button on that file (and on the plan card here) that starts an execution task from it. So write it for an executor with no context: exact file paths, exact commands, verification steps, risks and rollback. A plan reviewer may reject the plan for falling below the quality bar; when it does, the reply lists the objections — address them and call this again with the revised plan.';
  }

  get parameters(): Record<string, any> {
    return {
      type: 'object',
      properties: {
        markdown: { type: 'string', description: 'The whole plan as Markdown, starting with a level-1 heading.' },
        title: { type: 'string', description: 'Short imperative title. Defaults to the level-1 heading.' },
        demo_html: {
          type: 'string',
          description: 'Optional self-contained HTML demo of the intended result (layout, flow, UI). Rendered in a sandboxed preview next to the plan.',
        },
        plan: {
          type: 'object',
          description: 'Structured plan: {goal, assumptions[], non_goals[], steps:[{id,title,files[],verify,risk}], data_model?, api_changes[]?, migration?, rollback?, tests[], open_questions[]}. When given it is validated, and rendered into the Markdown if markdown is omitted.',
          properties: {
            goal: { type: 'string' },
            assumptions: { type: 'array', items: { type: 'string' } },
            non_goals: { type: 'array', items: { type: 'string' } },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                required: ['title', 'verify'],
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  files: { type: 'array', items: { type: 'string' } },
                  verify: { type: 'string' },
                  risk: { type: 'string', enum: ['low', 'med', 'high'] },
                },
              },
            },
            data_model: { type: 'string' },
            api_changes: { type: 'array', items: { type: 'string' } },
            migration: { type: 'string' },
            rollback: { type: 'string' },
            tests: { type: 'array', items: { type: 'string' } },
            open_questions: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      required: ['markdown'],
    };
  }

  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    const parsed = parsePlanDoc(args.plan);
    if (parsed.problems.length) {
      return failure(`the structured plan is incomplete:\n- ${parsed.problems.join('\n- ')}`);
    }
    const doc = parsed.doc;
    let markdown = String(args.markdown || '').trim();
    if (!markdown && doc) markdown = renderPlanDoc(doc);
    if (markdown.length < 80) {
      return failure('the plan is too short to be actionable — write the problem, the steps with file paths, and how to verify');
    }
    const missing = doc
      ? missingSections(doc)
      : SECTIONS.filter((section) => !section.test.test(markdown)).map((section) => section.id);
    const diagram = doc ? diagramFor(doc) : '';
    const project = planProjectName(context.cwd || process.cwd());
    const record: PlanRecord = {
      title: String(args.title || doc?.goal || firstHeading(markdown) || 'Plan').slice(0, 160),
      markdown,
      steps: doc ? doc.steps.length : countSteps(markdown),
      missing,
      ...(args.demo_html ? { demoHtml: String(args.demo_html) } : {}),
      ...(doc ? { structured: doc } : {}),
      ...(diagram ? { diagram } : {}),
      ...(doc && doc.open_questions.length ? { openQuestions: doc.open_questions } : {}),
      createdAt: Date.now(),
      // The build button defaults its workspace to `<home>/0kay-agent/<project>/`,
      // so the project name has to travel with the record, not be re-derived
      // from a title in the browser.
      project,
    };

    // The plan is checked before it is recorded as ready. A plan below the
    // threshold goes back to the planner with the reviewer's objections rather
    // than being published for a Build the user would regret.
    const outcome = await reviewPlanIfConfigured(record, context);
    if (outcome?.review && planVerdict(outcome.review, outcome.threshold) === 'revise') {
      const { review, threshold } = outcome;
      return failure(
        [
          `the plan did not reach the quality threshold (${review.score} < ${threshold}). Fix these and submit again:`,
          ...review.objections.map((item) => `- [${item.severity}] ${item.where}: ${item.problem}${item.suggestion ? ` → ${item.suggestion}` : ''}`),
          review.revise ? `\n${review.revise}` : '',
        ].filter(Boolean).join('\n'),
      );
    }

    plans.set(context.taskId, record);
    // The plan also lands on disk. A plan that exists only in memory is gone
    // when the process is, and the file is what makes it reviewable later,
    // diffable in git, and buildable from the file manager.
    const saved = await savePlan(context.cwd, record);
    if (saved) record.file = saved;

    void taskRecorder
      .record({
        task_id: context.taskId,
        caller_id: 'agent',
        session_id: context.sessionId || '',
        kind: 'agent',
        state: 'running',
        progress: 100,
        phase: 'done',
        note: `plan ready: ${record.title}`,
        plan: JSON.stringify({ title: record.title, markdown, steps: record.steps, demo_html: record.demoHtml || '', structured: record.structured || null, diagram: record.diagram || '', open_questions: record.openQuestions || [], project: record.project || '', file: record.file || '' }),
      })
      .catch(() => undefined);

    return success({
      accepted: true,
      title: record.title,
      steps: record.steps,
      project: record.project,
      ...(saved ? { file: saved } : {}),
      ...(missing.length ? { missing_sections: missing, note: 'the plan can still be built; add these sections if they change the approach' } : {}),
    });
  }
}

/**
 * Review a plan when a threshold and a model are available.
 *
 * Returns null when there is nothing to do, which keeps the "no review
 * configured" path free — the plan proceeds exactly as it did before this
 * existed. A review that could not run comes back degraded and passes; see
 * plan_review.ts.
 */

const RISKS: PlanRisk[] = ['low', 'med', 'high'];

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry).trim()).filter(Boolean) : [];
}

/**
 * Validate the structured plan. Problems come back together, not one at a
 * time: a planner that has to resubmit five times to discover five missing
 * fields is being punished for the tool's error reporting.
 */
export function parsePlanDoc(raw: unknown): { doc: PlanDoc | null; problems: string[] } {
  if (!raw || typeof raw !== 'object') return { doc: null, problems: [] };
  const source = raw as Record<string, any>;
  const problems: string[] = [];
  const goal = String(source.goal || '').trim();
  if (!goal) problems.push('goal is required');
  const rawSteps = Array.isArray(source.steps) ? source.steps : [];
  if (!rawSteps.length) problems.push('at least one step is required');
  const steps: PlanStep[] = rawSteps.map((entry: any, index: number) => {
    const title = String(entry?.title || '').trim();
    const verify = String(entry?.verify || '').trim();
    if (!title) problems.push(`step ${index + 1} needs a title`);
    if (!verify) problems.push(`step ${index + 1} needs a verify command (a test, a command, or a file to inspect)`);
    const risk = String(entry?.risk || 'med').toLowerCase() as PlanRisk;
    return {
      id: String(entry?.id || `s${index + 1}`),
      title: title || `step ${index + 1}`,
      files: stringList(entry?.files),
      verify,
      risk: RISKS.includes(risk) ? risk : 'med',
    };
  });
  const doc: PlanDoc = {
    goal,
    assumptions: stringList(source.assumptions),
    non_goals: stringList(source.non_goals),
    steps,
    ...(source.data_model ? { data_model: String(source.data_model) } : {}),
    ...(stringList(source.api_changes).length ? { api_changes: stringList(source.api_changes) } : {}),
    ...(source.migration ? { migration: String(source.migration) } : {}),
    ...(source.rollback ? { rollback: String(source.rollback) } : {}),
    tests: stringList(source.tests),
    open_questions: stringList(source.open_questions),
  };
  return { doc: problems.length ? null : doc, problems };
}

export function renderPlanDoc(doc: PlanDoc): string {
  const lines = [`# ${doc.goal}`];
  if (doc.assumptions.length) lines.push('', '## Assumptions', ...doc.assumptions.map((item) => `- ${item}`));
  if (doc.non_goals.length) lines.push('', '## Non-goals', ...doc.non_goals.map((item) => `- ${item}`));
  lines.push('', '## Steps');
  doc.steps.forEach((step, index) => {
    lines.push(`${index + 1}. **${step.title}** - files: ${step.files.join(', ') || '(none)'}; verify: ${step.verify}; risk: ${step.risk}`);
  });
  if (doc.data_model) lines.push('', '## Data model', '', doc.data_model);
  if (doc.api_changes?.length) lines.push('', '## API changes', ...doc.api_changes.map((item) => `- ${item}`));
  if (doc.migration) lines.push('', '## Migration', '', doc.migration);
  if (doc.rollback) lines.push('', '## Rollback', '', doc.rollback);
  if (doc.tests.length) lines.push('', '## Tests', ...doc.tests.map((item) => `- ${item}`));
  if (doc.open_questions.length) lines.push('', '## Open questions', ...doc.open_questions.map((item) => `- ${item}`));
  return lines.join('\n');
}

/** The eight blocks the review asks for, judged on the structured plan. */
export function missingSections(doc: PlanDoc): string[] {
  const missing: string[] = [];
  if (!doc.assumptions.length) missing.push('assumptions');
  if (!doc.non_goals.length) missing.push('non_goals');
  if (!doc.steps.every((step) => step.files.length)) missing.push('files');
  if (!doc.data_model) missing.push('data_model');
  if (!doc.api_changes?.length) missing.push('api_changes');
  if (!doc.migration) missing.push('migration');
  if (!doc.rollback) missing.push('rollback');
  if (!doc.tests.length) missing.push('tests');
  return missing;
}

export function diagramFor(doc: PlanDoc): string {
  if (!doc.steps.length) return '';
  const lines = ['flowchart TD'];
  doc.steps.forEach((step, index) => {
    const label = `${index + 1}. ${step.title}`.replace(/["\n]/g, ' ').slice(0, 80);
    lines.push(`  s${index + 1}["${label}"]`);
    if (index > 0) lines.push(`  s${index} --> s${index + 1}`);
  });
  return lines.join('\n');
}

async function reviewPlanIfConfigured(
  record: PlanRecord,
  context: ToolContext,
): Promise<{ review?: PlanReview; threshold: number } | null> {
  const { threshold, userIntent, constraints } = reviewOptions(context.options);
  if (threshold <= 0) return null;
  if (!context.llm) return null;
  const review = await reviewPlan(
    { userIntent: userIntent || record.title, plan: record.markdown, constraints },
    context.llm,
  );
  return { review, threshold };
}

/**
 * Write the plan into the workspace as `<project>_<timestamp>.plan.md`.
 *
 * The name is the contract: the plan card and the file manager both offer Build
 * on a file ending in `.plan.md`, and a planning task's sandbox may write no
 * other kind of file. The project name comes from the workspace folder so a
 * directory of plans reads like a list of what was decided, and the timestamp
 * keeps a re-plan from silently overwriting the one the user already read.
 */
function planTimestamp(at: number): string {
  const d = new Date(at);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** Exported for the tests that pin the file naming. */
export const planTimestampForTest = planTimestamp;

/** A filename-safe project name from the workspace folder. */
export function planProjectName(cwd: string): string {
  const base = String(cwd || '').split(/[\\/]+/).filter(Boolean).pop() || 'project';
  const slug = base
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return slug || 'project';
}

async function savePlan(cwd: string, record: PlanRecord): Promise<string> {
  try {
    const fs = await import('fs/promises');
    const path = await import('path');
    // At the workspace root, not under a dot-directory: the file manager shows
    // the tree the user works in, and a plan they cannot see is a plan they
    // cannot build.
    const dir = cwd || process.cwd();
    const project = record.project || planProjectName(dir);
    const file = path.join(dir, `${project}_${planTimestamp(record.createdAt)}${PLAN_SUFFIX}`);
    const header = `<!-- 0kay plan · ${new Date(record.createdAt).toISOString()} · ${record.steps} steps -->\n\n`;
    await fs.writeFile(file, header + record.markdown + '\n', 'utf8');
    if (record.diagram) await fs.writeFile(file.replace(/\.plan\.md$/, '.diagram.mmd'), record.diagram, 'utf8');
    if (record.demoHtml) await fs.writeFile(file.replace(/\.plan\.md$/, '.demo.html'), record.demoHtml, 'utf8');
    return file;
  } catch {
    // A plan that could not be written is still a plan; the card and the
    // build button work off the record, so this is not worth failing over.
    return '';
  }
}
