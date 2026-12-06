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
  let asked = 0
  const base: AuthorizeDeps = {
    tool: 'bash',
    args: { command: 'ls' },
    cwd: '/repo',
    options: {},
    guardRules: [],
    audit: { record: (entry) => { entries.push(entry) } },
    fullAccessGranted: () => true,
    autoApproved: () => true,
    revealGroup: () => {},
    readOnlyComputerUse: () => false,
    approve: async () => { asked += 1 },
  }
  const merged = Object.assign(base, over)
  return Object.assign(merged, {
    get entries() { return entries },
    get asked() { return asked },
  })
}

const rule = (over: Partial<GuardRule> = {}): GuardRule => ({
  name: 'no-delete', tool: 'bash', verdict: 'block', reason: 'deleting build output is not allowed', ...over,
})

test('a read-only explorer cannot write', async () => {
  const outcome = await authorizeToolCall(deps({ tool: 'write', options: { read_only_tools: '1' } }))
  assert.equal(outcome.allow, false)
  assert.match((outcome as any).error, /strictly read-only/)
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
