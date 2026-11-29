// The prompts for the two-model (duet) pass.
//
// Their own module rather than constants on the Agent: `loop/turn.ts` calls the
// duet planner, and importing them from `agent.ts` would have made a cycle. They
// are also the part of duet most likely to be edited by someone who is not
// thinking about the agent class at all.

export const DUET_PLAN_SYSTEM_PROMPT =
  'You are the planning model (large model). Your job is to produce an implementation plan the execution model (weaker, with no conversation context) can follow directly. ' +
  'First give a short plan overview and step-by-step outline (citing concrete file paths and facts), then output a self-contained implementation prompt wrapped in <implementation_prompt></implementation_prompt>. ' +
  'The prompt must include: the goal, the files involved and their current state, step-by-step change requirements, constraints and acceptance criteria, ' +
  'and must not reference "above/as mentioned" — the execution model sees only this prompt. Do not re-explain the plan background inside the prompt.'

export const DUET_PLAN_USER_PROMPT =
  'Produce an implementation plan for the task below, and put the complete implementation prompt for the execution model inside <implementation_prompt> tags.'

export const DUET_IMPLEMENT_USER_PROMPT =
  'The plan and implementation prompt are ready. Implement strictly according to the <implementation_prompt> above; where it conflicts with reality, trust the actual code and note it in your progress. Do not re-plan.'

