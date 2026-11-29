// The `claimInput` stage: what the task is, before anything is sent anywhere.
//
// Two decisions live here and both used to be buried in the first thirty lines
// of a 660-line function:
//
//   1. Which agent type runs. An explicit type wins over the configured
//      default, and the configured default wins over `general` — but an explicit
//      `'default'` means "use the default", not "run an agent type literally
//      called default".
//   2. Whether the prompt is really a skill invocation. `/skill rest of the
//      message` runs that skill with the rest as the prompt; the same skill name
//      as the agent type does it implicitly. A slash on something that is not a
//      registered skill is ordinary text — the user typed a path, and treating
//      it as a failed skill call would swallow the message.

export interface SkillLookup {
  get(name: string): unknown;
}

export interface ClaimedInput {
  /** The agent type that will run. */
  type: string;
  /** Non-empty when the prompt named a skill, explicitly or via the type. */
  forceSkill: string;
  /** The prompt after the skill invocation has been stripped. */
  prompt: string;
}

/**
 * Resolve the type and the skill, and strip the slash form from the prompt.
 *
 * `type` is a parameter rather than read from settings so the caller keeps
 * ownership of what "default" means; this function only decides precedence.
 */
export function claimInput(input: {
  prompt: string;
  agentType: string | undefined;
  defaultAgentType: string;
  skillsEnabled: boolean;
  skills: SkillLookup;
}): ClaimedInput {
  const type = (input.agentType && input.agentType !== 'default' ? input.agentType : input.defaultAgentType) || 'general';
  let prompt = input.prompt;
  let forceSkill = '';

  if (input.skillsEnabled) {
    const slash = /^\s*\/([A-Za-z0-9_-]{1,64})(?:\s+([\s\S]*))?$/.exec(prompt);
    if (slash && input.skills.get(slash[1])) {
      forceSkill = slash[1];
      const rest = (slash[2] || '').trim();
      // A bare `/skill` with nothing after it still has a job to do: produce
      // that skill's standard output. An empty prompt would otherwise be
      // rejected as a model returning nothing.
      prompt = rest || `Follow the "${forceSkill}" skill to produce the standard output for this request.`;
    }
    // A type that names a skill is an implicit invocation, but only when the
    // prompt did not already name one: an explicit `/a` must not be overridden
    // by the task also running as type `b`.
    if (!forceSkill && type && type !== 'general' && input.skills.get(type)) forceSkill = type;
  }

  return { type, forceSkill, prompt };
}
