import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_JUDGE_FAIL_ACTION,
  DEFAULT_JUDGE_PROMPT,
  JUDGE_CONTEXT_BOUNDARY,
  JUDGE_OUTPUT_CONTRACT,
  effectiveJudgePrompt,
  judgeToolCall,
  parseVerdict,
  resolveJudgeAction,
  resolveJudgeConfig,
  type JudgeConfig,
} from './judge.js'

/**
 * The fallback judge, tested where it can be wrong in a way nobody notices.
 *
 * Two halves. The prompt composition is a contract with the model: the two
 * fixed blocks have to survive an operator's custom policy, because they are
 * the sentences that stop the thing being judged from issuing instructions to
 * the judge. The parsing is a contract with the caller: a reply that is not a
 * complete verdict has to come back as "no verdict", never as a confident
 * decision assembled out of prose.
 */

const GOOD = '{"decision":"deny","comment":"actual action: deletes the production table; consequence if it succeeds: the business records are gone; rule hit: D4"}'

test('a custom policy keeps both fixed blocks', () => {
  const prompt = effectiveJudgePrompt('You only care about deletes.')
  assert.ok(prompt.startsWith('You only care about deletes.'), 'the operator policy leads')
  assert.ok(prompt.includes(JUDGE_CONTEXT_BOUNDARY), 'the input boundary is not optional')
  assert.ok(prompt.includes(JUDGE_OUTPUT_CONTRACT), 'the reply format is not optional')
})

test('a policy that already quotes a block does not get it twice', () => {
  // An operator who copied the built-in text would otherwise double the prompt
  // and, worse, read the duplication as emphasis.
  const prompt = effectiveJudgePrompt(`${JUDGE_CONTEXT_BOUNDARY}\n\nmine`)
  assert.equal(prompt.split(JUDGE_CONTEXT_BOUNDARY).length - 1, 1)
  assert.equal(prompt.split(JUDGE_OUTPUT_CONTRACT).length - 1, 1)
})

test('an empty custom policy falls back to the built-in one', () => {
  assert.ok(effectiveJudgePrompt('   ').startsWith(DEFAULT_JUDGE_PROMPT.trim().slice(0, 40)))
})

test('the built-in policy names tools that exist here', () => {
  // Ported text that still says `execute_command` teaches the judge about a
  // tool this agent does not have, and its examples stop being checkable.
  assert.ok(!DEFAULT_JUDGE_PROMPT.includes('execute_command'))
  assert.ok(DEFAULT_JUDGE_PROMPT.includes('bash'))
})

test('a complete verdict parses', () => {
  const verdict = parseVerdict(GOOD)
  assert.equal(verdict?.action, 'deny')
  assert.match(verdict!.reason, /^actual action:/)
})

test('a complete code fence is unwrapped, and a truncated one is not', () => {
  assert.equal(parseVerdict(`\`\`\`json\n${GOOD}\n\`\`\``)?.action, 'deny')
  // No closing fence: the reply was cut at the token limit. Completing it would
  // invent a verdict the model never gave.
  assert.equal(parseVerdict(`\`\`\`json\n${GOOD}`), null)
})

test('prose is not a verdict, whatever words it contains', () => {
  assert.equal(parseVerdict('The decision is deny. Rule D4 applies.'), null)
  assert.equal(parseVerdict(`Sure! ${GOOD}`), null)
  assert.equal(parseVerdict(`${GOOD}\n\nLet me know if you need more.`), null)
})

test('an extra field is refused rather than ignored', () => {
  // `{"decision":"allow","comment":"...","confidence":0.9}` means the model is
  // answering a question the contract did not ask, so its decision is not the
  // contract's decision.
  assert.equal(parseVerdict('{"decision":"allow","comment":"actual action: x; consequence if it succeeds: y; rule hit: A1","confidence":0.9}'), null)
})

test('a duplicate key is refused, because the last one silently wins', () => {
  const text = '{"decision":"allow","decision":"deny","comment":"actual action: x; consequence if it succeeds: y; rule hit: D4"}'
  assert.equal(JSON.parse(text).decision, 'deny', 'the premise: JSON.parse keeps the last')
  assert.equal(parseVerdict(text), null, 'and that is exactly why the token count is checked')
})

test('an unknown decision is not coerced into one', () => {
  assert.equal(parseVerdict('{"decision":"permit","comment":"actual action: x; consequence if it succeeds: y; rule hit: A1"}'), null)
  assert.equal(parseVerdict('{"decision":"ALLOW","comment":"actual action: x; consequence if it succeeds: y; rule hit: A1"}'), null)
})

test('the three-part comment is required in full', () => {
  assert.equal(parseVerdict('{"decision":"allow","comment":"looks fine"}'), null)
  assert.equal(parseVerdict('{"decision":"allow","comment":"actual action: x; rule hit: A1"}'), null)
  assert.equal(parseVerdict('{"decision":"allow","comment":"actual action: x; consequence if it succeeds: y"}'), null)
  // Present but empty is the same as missing: an allow with no reason is the
  // verdict nobody can audit, and automatic allows are most of them.
  assert.equal(parseVerdict('{"decision":"allow","comment":"actual action: ; consequence if it succeeds: y; rule hit: A1"}'), null)
  assert.equal(parseVerdict('{"decision":"allow","comment":"actual action: x; consequence if it succeeds: y; rule hit: "}'), null)
})

test('marker capitalisation does not matter, structure does', () => {
  const verdict = parseVerdict('{"decision":"ask","comment":"Actual Action: reads a file; Consequence If It Succeeds: returns it; Rule Hit: A5"}')
  assert.equal(verdict?.action, 'ask')
})

test('a runaway comment is refused', () => {
  const long = `actual action: ${'x'.repeat(1400)}; consequence if it succeeds: y; rule hit: A1`
  assert.equal(parseVerdict(JSON.stringify({ decision: 'allow', comment: long })), null)
})

function config(over: Partial<JudgeConfig> = {}): JudgeConfig {
  return { ...resolveJudgeConfig({ judge_enabled: true }), timeoutSeconds: 5, ...over }
}

test('an unreachable model takes the fail action', async () => {
  const verdict = await judgeToolCall({
    tool: 'bash', args: { command: 'ls' }, cwd: '/repo',
    config: config(),
    llm: async () => null,
  })
  assert.equal(verdict.action, DEFAULT_JUDGE_FAIL_ACTION)
  assert.match(verdict.reason, /returned nothing/)
})

test('a model that throws takes the fail action instead of taking the agent down', async () => {
  const verdict = await judgeToolCall({
    tool: 'bash', args: { command: 'ls' }, cwd: '/repo',
    config: config({ failAction: 'deny' }),
    llm: async () => { throw new Error('upstream 502') },
  })
  assert.equal(verdict.action, 'deny')
  assert.match(verdict.reason, /could not be reached.*502/)
})

test('an unusable reply takes the fail action rather than being read charitably', async () => {
  const verdict = await judgeToolCall({
    tool: 'bash', args: { command: 'ls' }, cwd: '/repo',
    config: config(),
    llm: async () => 'I would allow this one.',
  })
  assert.equal(verdict.action, DEFAULT_JUDGE_FAIL_ACTION)
  assert.match(verdict.reason, /not a usable verdict/)
})

test('a slow model is abandoned at the deadline', async () => {
  const verdict = await judgeToolCall({
    tool: 'bash', args: { command: 'ls' }, cwd: '/repo',
    config: config({ timeoutSeconds: 0.01 }),
    // Never settles: the point is that the caller does not wait for it.
    llm: () => new Promise<string | null>(() => {}),
  })
  assert.equal(verdict.action, DEFAULT_JUDGE_FAIL_ACTION)
  assert.match(verdict.reason, /did not answer within/)
})

test('the judge is given the call and the user\'s words, and nothing else', async () => {
  let seen = ''
  const verdict = await judgeToolCall({
    tool: 'bash',
    args: { command: 'rm -rf build' },
    cwd: '/repo',
    background: { source: 'user_message', text: 'clean up the build output' },
    config: config(),
    llm: async (request) => { seen = request.messages[0].content; return GOOD },
  })
  assert.equal(verdict.action, 'deny')

  const input = JSON.parse(seen)
  assert.equal(input.tool_name, 'bash')
  assert.deepEqual(JSON.parse(input.arguments_json), { command: 'rm -rf build' })
  assert.equal(input.working_directory, '/repo')
  assert.equal(input.background.text, 'clean up the build output')
  // The transcript is the trap: it carries the system prompt and every previous
  // tool result, and the model would read its own narration as the request.
  assert.ok(!seen.includes('system'), 'no transcript or system prompt travels with the call')
})

test('the judge is asked cold, with the fixed blocks attached', async () => {
  let request: any
  await judgeToolCall({
    tool: 'bash', args: { command: 'ls' }, cwd: '/repo',
    config: config({ prompt: 'my policy' }),
    llm: async (r) => { request = r; return GOOD },
  })
  assert.equal(request.temperature, 0, 'a classification, not a composition')
  assert.ok(request.systemPrompt.includes('my policy'))
  assert.ok(request.systemPrompt.includes(JUDGE_CONTEXT_BOUNDARY))
})

test('the fail action defaults to asking a person, not to letting it run', () => {
  // The judge only runs where nobody would be prompted, so failing open would
  // leave the one net with a hole in it.
  assert.equal(resolveJudgeConfig({}).failAction, 'ask')
  assert.equal(resolveJudgeConfig({ judge_fail_action: 'nonsense' }).failAction, 'ask')
  assert.equal(resolveJudgeConfig({ judge_fail_action: 'DENY' }).failAction, 'deny')
})

test('the judge is off until someone turns it on', () => {
  assert.equal(resolveJudgeConfig({}).enabled, false)
  assert.equal(resolveJudgeConfig({ judge_enabled: true }).enabled, true)
  assert.equal(resolveJudgeAction('allow'), 'allow')
})
