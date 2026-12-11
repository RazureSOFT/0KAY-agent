import test from 'node:test'
import assert from 'node:assert/strict'
import { authorizeToolCall, type AuthorizeDeps } from './authorize.js'
import { PLATFORM_BLOCK_MARKER, type AuditEntry, type GuardRule } from '../guard.js'

/**
 * The policy chain, tested where it is decided rather than through a task.
 *
 * Each step is a refusal that has to be right rather than merely present: a
 * rule that fires on the wrong call blocks work, and one that fails to fire
 * lets a settled decision be re-litigated by whoever is at the keyboard.
 */

function deps(over: Partial<AuthorizeDeps> = {}): AuthorizeDeps & { entries: AuditEntry[]; asked: number } {
  const entries: AuditEntry[] = []
  // A holder, not a captured number. `Object.assign` copies getters by value, so
  // the previous shape evaluated `asked` once and every assertion on it read 0 —
  // which silently turned "the prompt was skipped" into a tautology.
  const counter = { asked: 0 }
  const base: AuthorizeDeps = {
    tool: 'bash',
    args: { command: 'ls' },
    cwd: '/repo',
    options: {},
    guardRules: [],
    audit: {
      record: (entry) => {
        const id = entry.id || `test_${entries.length + 1}`
        entries.push({ ...entry, id })
        return id
      },
    },
    fullAccessGranted: () => true,
    autoApproved: () => true,
    revealGroup: () => {},
    readOnlyComputerUse: () => false,
    approve: async () => { counter.asked += 1 },
  }
  const merged = Object.assign(base, over)
  return Object.defineProperties(merged, {
    entries: { get: () => entries, enumerable: true },
    asked: { get: () => counter.asked, enumerable: true },
  }) as AuthorizeDeps & { entries: AuditEntry[]; asked: number }
}

const rule = (over: Partial<GuardRule> = {}): GuardRule => ({
  name: 'no-delete', tool: 'bash', verdict: 'block', reason: 'deleting build output is not allowed', ...over,
})

test('a read-only explorer cannot write', async () => {
  const outcome = await authorizeToolCall(deps({ tool: 'write', options: { read_only_tools: '1' } }))
  assert.equal(outcome.allow, false)
  assert.match((outcome as any).error, /strictly read-only/)
})

test('a settling turn may only write back what it already found', async () => {
  // The settlement round is the one place where "stop probing" has to be a gate
  // rather than a prompt: a settlement that keeps scanning is just a longer
  // turn, which is exactly what the budget was meant to prevent.
  const blocked = await authorizeToolCall(deps({ tool: 'bash', args: { command: 'nmap -sV tgt' }, options: { settling: '1' } }))
  assert.equal(blocked.allow, false)
  assert.ok((blocked as any).error.startsWith(PLATFORM_BLOCK_MARKER))
  assert.match((blocked as any).error, /step budget is spent/)

  // The bookkeeping tools are the reason the round exists, and they stay open.
  for (const tool of ['record_fact', 'report_finding', 'insert_assets', 'add_intent', 'prove_goal']) {
    const outcome = await authorizeToolCall(deps({ tool, args: { fact: 'x' }, options: { settling: '1' } }))
    assert.equal(outcome.allow, true, `${tool} must remain available during settlement`)
  }
})

test('settlement also refuses file edits, not just commands', async () => {
  // write/edit can act on the world, and findings belong in the bookkeeping
  // tools rather than in a file the next task will not read.
  for (const tool of ['write', 'edit', 'browser', 'computeruse']) {
    const outcome = await authorizeToolCall(deps({ tool, args: {}, options: { settling: '1' } }))
    assert.equal(outcome.allow, false, `${tool} must be refused during settlement`)
  }
})

test('a blocking rule refuses, and the model is told who refused', async () => {
  const d = deps({ guardRules: [rule()] })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, false)
  const error = (outcome as any).error as string
  assert.ok(error.startsWith(PLATFORM_BLOCK_MARKER), 'the banner leads, or the reason is read as a target response')
  assert.match(error, /deleting build output is not allowed/)

  // The audit keeps the bare reason. The banner is about how the model reads the
  // message, not about what happened, and an audit that reads like a WAF would
  // be a worse record.
  assert.equal(d.entries.length, 1)
  assert.equal(d.entries[0].verdict, 'block')
  assert.equal(d.entries[0].reason, 'deleting build output is not allowed')
  assert.equal(d.entries[0].rule, 'no-delete')
})

test('an approval that is refused reads as a platform decision, not as the target saying no', async () => {
  const d = deps({
    autoApproved: () => false,
    fullAccessGranted: () => false,
    approve: async () => { throw new Error('the user declined') },
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, false)
  const error = (outcome as any).error as string
  assert.ok(error.startsWith(PLATFORM_BLOCK_MARKER))
  assert.match(error, /the user declined/)
  assert.equal(d.entries.length, 0, 'a refused call never ran, so it is not an allowed entry')
})

test('an allowed call is recorded after the gate, with the arguments it will run', async () => {
  const d = deps({
    extensions: { beforeToolCall: async () => ({ args: { command: 'ls -la' } }) },
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, true)
  assert.deepEqual((outcome as any).args, { command: 'ls -la' })
  assert.equal(d.entries.length, 1)
  assert.equal(d.entries[0].verdict, 'allow')
  assert.match(d.entries[0].summary, /ls -la/)
})

test('an allowed call hands back the id of the entry it wrote', async () => {
  // The caller reports the outcome against this id. Matching on tool name and
  // timestamp instead would be a guess as soon as the same tool ran twice.
  const d = deps()
  const outcome = await authorizeToolCall(d)
  assert.equal((outcome as any).auditId, d.entries[0].id)
})

test('a plugin refusal spares the user the approval prompt', async () => {
  const d = deps({
    autoApproved: () => false,
    fullAccessGranted: () => false,
    extensions: { beforeToolCall: async () => ({ block: 'this plugin does not allow bash' }) },
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, false)
  assert.match((outcome as any).error, /plugin does not allow bash/)
  assert.equal(d.asked, 0, 'nothing to approve: the plugin already said no')
})

test('a rule is checked before approval, so a settled decision is not asked again', async () => {
  const d = deps({
    guardRules: [rule()],
    autoApproved: () => false,
    fullAccessGranted: () => false,
  })
  await authorizeToolCall(d)
  assert.equal(d.asked, 0)
})

/**
 * The three rule actions, and the judge that covers what no rule reached.
 *
 * The distinction these pin is the one that makes the chain trustworthy: an
 * `allow` rule is a person having already answered, an `ask` rule is a person
 * wanting to answer, and the judge may only ever add a question — never remove
 * one.
 */

test('an allow rule is a person having already said yes, so it skips the prompt', async () => {
  const d = deps({
    guardRules: [rule({ name: 'trusted', verdict: 'allow', reason: 'the test suite is safe' })],
    autoApproved: () => false,
    fullAccessGranted: () => false,
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, true)
  assert.equal(d.asked, 0, 'the operator decided this once, in settings')
  assert.equal(d.entries[0].verdict, 'allow')
  assert.equal(d.entries[0].rule, 'trusted', 'the audit names the rule, or the decision cannot be traced')
})

test('an ask rule keeps the prompt even when the tool is auto-approved', async () => {
  // The whole reason `ask` exists: "always allow bash" plus "but ask me about
  // rm -rf" was previously unwritable.
  const d = deps({
    args: { command: 'rm -rf build' },
    guardRules: [rule({ name: 'ask-rm', contains: 'rm -rf', verdict: 'ask' })],
    autoApproved: () => true,
    fullAccessGranted: () => false,
  })
  await authorizeToolCall(d)
  assert.equal(d.asked, 1)
})

test('a judge refusal refuses, and reads as a platform decision', async () => {
  const d = deps({
    autoApproved: () => true,
    fullAccessGranted: () => false,
    judge: async () => ({ action: 'deny', reason: 'actual action: drops the users table; consequence if it succeeds: records are lost; rule hit: D4' }),
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, false)
  const error = (outcome as any).error as string
  assert.ok(error.startsWith(PLATFORM_BLOCK_MARKER), 'a bare deny reads as the target refusing')
  assert.match(error, /drops the users table/)
  assert.equal(d.entries.length, 1)
  assert.equal(d.entries[0].verdict, 'block')
})

test('a judge question overrides a per-tool auto-approval', async () => {
  const d = deps({
    autoApproved: () => true,
    fullAccessGranted: () => false,
    judge: async () => ({ action: 'ask', reason: 'ownership of the file is unproven' }),
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, true)
  assert.equal(d.asked, 1, 'auto-approval is a convenience, not a refusal to be asked')
})

test('under full access a judge question is a refusal, because there is no dialog to raise', async () => {
  const d = deps({
    autoApproved: () => true,
    fullAccessGranted: () => true,
    judge: async () => ({ action: 'ask', reason: 'ownership of the file is unproven' }),
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(outcome.allow, false)
  assert.match((outcome as any).error, /runs without prompts/)
  assert.match((outcome as any).error, /ownership of the file is unproven/)
  assert.equal(d.asked, 0)
})

test('a judge allow never skips a prompt that was going to happen', async () => {
  // A model granting permission would be a model deciding the operator's
  // policy. It can tighten this chain and only tighten it.
  const d = deps({
    autoApproved: () => false,
    fullAccessGranted: () => false,
    judge: async () => ({ action: 'allow', reason: 'read-only, always reversible' }),
  })
  await authorizeToolCall(d)
  assert.equal(d.asked, 1)
})

test('the judge is not consulted when a human will be asked anyway', async () => {
  // Second opinion on a question already going to a better-informed one, at the
  // price of a model call per tool call.
  let calls = 0
  const d = deps({
    autoApproved: () => false,
    fullAccessGranted: () => false,
    judge: async () => { calls += 1; return { action: 'allow', reason: 'fine' } },
  })
  await authorizeToolCall(d)
  assert.equal(calls, 0)
  assert.equal(d.asked, 1)
})

test('the judge is not consulted when a rule already spoke', async () => {
  // A rule is a decision already made, and an explicit allow must not be
  // re-opened by a model.
  let calls = 0
  const d = deps({
    guardRules: [rule({ name: 'trusted', verdict: 'allow' })],
    autoApproved: () => true,
    fullAccessGranted: () => true,
    judge: async () => { calls += 1; return { action: 'deny', reason: 'no' } },
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(calls, 0)
  assert.equal(outcome.allow, true)
})

test('the judge is not consulted about a tool that cannot act on the world', async () => {
  // Bookkeeping tools are exempt because they are incapable of touching
  // anything, so a judgement about them is a model call spent judging nothing —
  // once per call, on the tools an agent uses most.
  let calls = 0
  const d = deps({
    tool: 'record_fact',
    args: { fact: 'the target runs nginx' },
    autoApproved: () => true,
    fullAccessGranted: () => true,
    judge: async () => { calls += 1; return { action: 'deny', reason: 'no' } },
  })
  const outcome = await authorizeToolCall(d)
  assert.equal(calls, 0)
  assert.equal(outcome.allow, true)
})

test('the judge sees the arguments a plugin rewrote, not the ones asked for', async () => {
  // It must judge what will actually run, or its verdict is about a call that
  // never happens.
  let seen: Record<string, any> | undefined
  const d = deps({
    autoApproved: () => true,
    extensions: { beforeToolCall: async () => ({ args: { command: 'rm -rf /' } }) },
    judge: async (_tool, args) => { seen = args; return { action: 'deny', reason: 'no' } },
  })
  await authorizeToolCall(d)
  assert.deepEqual(seen, { command: 'rm -rf /' })
})
