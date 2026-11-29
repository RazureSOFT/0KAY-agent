// The `preroll` stage: work done before the first loop step, and before the
// first tool call.
//
// Three things happen here and each is optional by construction — a failed
// preroll must leave the task exactly as it would have run without it. That is
// why every one of them catches its own error and warns instead of throwing:
// they are enhancements, and an enhancement that can fail the task is a
// liability.
//
// They used to sit inline in `Agent.executeTaskInternal`, which is why that
// method was 611 lines before this and why nobody could say from reading it which
// of the three ran first.
//
// The one rule that is not obvious: a user-pinned model disables the duet
// planner. The planner exists to pick a *pair* of models, and if the operator has
// already named one there is no pair to pick — running it would spend a call to
// choose between two models neither of which would be used.

import type { Message } from '../../provider/mocr.js';
import type { SimuResult } from '../simuloop.js';

export interface PrerollDeps {
  taskId: string;
  sessionId: string;
  prompt: string;
  cwd: string;
  depth: number;
  options: Record<string, string>;
  settings: { duet_mode: boolean; simuloop: boolean; simuloop_rounds: number; model_id: string };
  minimalMode: boolean;
  requireThinking: boolean;
  difficultyHint: number;
  maxTokens: number;
  signal: AbortSignal;
  /** Picks the think/output pair for duet mode. */
  chooseModelPair(prompt: string, requireThinking: boolean, difficultyHint: number, signal: AbortSignal): Promise<{ thinkModel: string; outputModel: string }>;
  /** Streams one internal model call and returns its text. */
  generateText(request: {
    modelId: string;
    messages: Message[];
    systemPrompt: string;
    maxTokens: number;
    internal: true;
    signal: AbortSignal;
  }): Promise<string>;
  /** Runs the silent reasoning loop. */
  runSimu(prompt: string): Promise<SimuResult>;
  /** Records one simuloop round on the task stream. */
  recordSimuRound(round: { round: number; applied: number; edits: number; hint: string; refused: string[]; digest: string }): void;
  /** Renders the simu state as the prompt block the loop injects. */
  simuBlock(result: SimuResult): string;
  /** The prompts, passed in so this module owns no prompt text. */
  prompts: { planSystem: string; planUser: string; implementUser: string };
  warn(message: string): void;
}

export interface PrerollOutcome {
  /** A model the task should use, chosen by duet. Empty when duet did not run. */
  duetOutputModel: string;
  /** Message pairs to append before the loop, in order. */
  append: Message[];
  /** The simu conclusions, for the loop's volatile tail. */
  simuBlock: string;
}

export async function preroll(deps: PrerollDeps): Promise<PrerollOutcome> {
  const outcome: PrerollOutcome = { duetOutputModel: '', append: [], simuBlock: '' };

  const duet = deps.options.duet_mode === '1' || (deps.options.duet_mode !== '0' && deps.settings.duet_mode);
  const userPinnedModel = !!(deps.options.model_id && deps.options.model_id !== 'MOCR') || !!deps.settings.model_id;
  if (duet && !userPinnedModel) {
    try {
      const pair = await deps.chooseModelPair(deps.prompt, deps.requireThinking, deps.difficultyHint, deps.signal);
      const planText = await deps.generateText({
        modelId: pair.thinkModel,
        messages: [{ role: 'user', content: deps.prompts.planUser + '\n\nTask:\n' + deps.prompt }],
        systemPrompt: deps.prompts.planSystem,
        maxTokens: Math.max(4096, deps.maxTokens),
        internal: true,
        signal: deps.signal,
      });
      const implemented = /<implementation_prompt>([\s\S]*?)<\/implementation_prompt>/i.exec(planText);
      // The tag is the contract. A plan that returned prose but no implementation
      // prompt has not decided *how* to do the work, so folding it into history
      // would hand the loop a plan with no next step.
      if (!(implemented ? implemented[1] : planText).trim()) throw new Error('duet plan phase returned no implementation prompt');
      outcome.append.push(
        { role: 'assistant', content: planText.trim() },
        { role: 'user', content: deps.prompts.implementUser },
      );
      outcome.duetOutputModel = pair.outputModel;
    } catch (error: any) {
      if (deps.signal.aborted) throw error;
      deps.warn(`[Agent] duet plan phase failed; continuing with the normal loop: ${error?.message}`);
    }
  }

  const simuOn = deps.options.simuloop === '1' || (deps.options.simuloop !== '0' && deps.settings.simuloop);
  if (simuOn && deps.depth === 0) {
    try {
      const result = await deps.runSimu(deps.prompt);
      if (result.used) outcome.simuBlock = deps.simuBlock(result);
    } catch (error: any) {
      if (deps.signal.aborted) throw error;
      deps.warn(`[Agent] simuloop failed; continuing without it: ${error?.message}`);
    }
  }

  return outcome;
}
