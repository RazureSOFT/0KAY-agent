// The `library` stage: the message is classified before the model sees it.
//
// A workspace keeps a set of learned rules — corrections the user made in a
// previous turn, kept as text — and this stage decides which of them apply to the
// message in hand. It runs before the first model call, and what it produces is
// a block prepended to the system prompt.
//
// Three properties are the reason it is not inlined with the loop:
//
//   - a sub-agent inherits its parent's block instead of re-classifying. The
//     parent already did this work for the same message; re-running it would
//     spend a call per child and, worse, could classify the child's synthetic
//     prompt (which is not the user's message) and inject the wrong rules.
//   - a failure here warns and continues. The library is an enhancement, and a
//     task that cannot run because a rule file is corrupt is worse than a task
//     that runs without the rules.
//   - plugin text lands *after* the matched rules, and only for a `task` turn.
//     A plugin's paragraph is workspace policy, not a learned correction, and
//     injecting it into a chat turn made the agent answer "hello" with a
//     policy briefing.

export interface LibraryStageDeps {
  cwd: string;
  prompt: string;
  depth: number;
  options: Record<string, string>;
  /** Classifies the turn and returns the rules that matched. */
  prepareTurn(cwd: string, prompt: string, context: string[]): Promise<{
    kind: 'chat' | 'task';
    reason: string;
    rules: Array<{ text: string }>;
    injection: string;
    learned?: { text: string } | null;
  }>;
  /** Rules a plugin insists apply to every turn in this workspace. */
  alwaysRules?(): string[];
  /**
   * Rules a plugin declared with a trigger that matches this message.
   *
   * Separate from `alwaysRules` because the two answer different questions: a
   * workspace policy applies whether or not the words came up, while a triggered
   * rule is the declarative form of a library rule and should only cost prompt
   * space on the turns it is about.
   */
  matchingRules?(message: string): string[];
  /** Rules a plugin wants injected for this specific turn. */
  libraryInjection?(input: { message: string; kind: 'chat' | 'task'; rules: string[] }): Promise<string[]>;
  /** Records the workspace's library so later tools can read it. */
  attachLibrary(cwd: string): void;
  /** Reports the classification on the task stream. */
  emitStarted(data: Record<string, unknown>): void;
  warn(message: string): void;
}

/**
 * Build the block, or return `''` when there is nothing to inject.
 *
 * Returns the block rather than assigning it so the caller decides where it
 * goes; the system prompt is the only cacheable place for it, and that is the
 * caller's rule to keep.
 */
export async function libraryBlock(deps: LibraryStageDeps): Promise<string> {
  // A sub-agent was handed its parent's block. Re-classifying would spend a call
  // to classify a synthetic prompt and could inject rules for a message the user
  // never sent.
  if (deps.depth !== 0) return deps.options.library_block || '';

  try {
    const verdict = await deps.prepareTurn(deps.cwd, deps.prompt, [
      `Workspace: ${deps.cwd}`,
      ...(deps.options.session_title ? [`Session: ${deps.options.session_title}`] : []),
    ]);

    // Plugins add to the same block, after the rules that matched.
    const pluginRules = [
      ...(deps.alwaysRules?.() || []),
      ...(deps.matchingRules?.(deps.prompt) || []),
      ...(await deps.libraryInjection?.({
        message: deps.prompt,
        kind: verdict.kind,
        rules: verdict.rules.map((rule) => rule.text),
      }) || []),
    ];

    deps.attachLibrary(deps.cwd);
    deps.emitStarted({
      kind: verdict.kind,
      reason: verdict.reason,
      rules: verdict.rules.map((rule) => rule.text),
      learned: verdict.learned?.text || '',
      workspace: deps.cwd,
    });

    // A chat turn gets the matched rules and nothing else: a policy briefing
    // before "hello" is noise the model then has to reason around.
    if (pluginRules.length && verdict.kind === 'task') {
      const pluginBlock = ['Plugin policy for this workspace:', ...pluginRules.map((line) => `- ${line}`)]
        .join(String.fromCharCode(10));
      return [verdict.injection, pluginBlock].join(String.fromCharCode(10, 10));
    }
    return verdict.injection;
  } catch (error: any) {
    deps.warn(`[Agent] library stage failed; continuing without injected rules: ${error?.message}`);
    return '';
  }
}
