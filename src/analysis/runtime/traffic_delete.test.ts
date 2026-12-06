import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { TrafficStore } from './records.js'
import { resetRuntime } from '../../tools/packages/runtime.js'
import type { ToolContext } from '../../tools/types.js'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'traffic-delete-'))
}

function seed(store: TrafficStore, url: string, at?: number): void {
  store.record({ method: 'GET', url, status: 200, responseBody: 'ok' })
}

const ctx = (extra: Partial<ToolContext> = {}): ToolContext => ({
  cwd: process.cwd(), taskId: 't', agentType: 'general', sessionId: 'delete-session', ...extra,
}) as ToolContext

test('deleting a host removes it and leaves the rest', () => {
  const store = new TrafficStore()
  seed(store, 'https://example.com/a')
  seed(store, 'https://example.com/b')
  seed(store, 'https://other.test/c')

  assert.equal(store.deleteHosts(['example.com']), 2)
  assert.deepEqual(store.all().map((row) => row.host), ['other.test'])
})

test('the host has to match exactly', () => {
  // `list` filters with `includes`, which is right for a filter someone reads
  // and wrong for a deletion: "example.com" is a substring of "notexample.com",
  // so a substring delete would remove a host nobody named, with no undo.
  const store = new TrafficStore()
  seed(store, 'https://notexample.com/x')
  seed(store, 'https://example.com/y')

  assert.equal(store.deleteHosts(['example.com']), 1)
  assert.deepEqual(store.all().map((row) => row.host), ['notexample.com'])
})

test('a host is matched whatever case or padding it was given in', () => {
  const store = new TrafficStore()
  seed(store, 'https://Example.COM/x')
  assert.equal(store.deleteHosts(['  EXAMPLE.com  ']), 1)
  assert.equal(store.all().length, 0)
})

test('deleting nothing is refused rather than treated as delete-all', () => {
  // The one mistake here that cannot be walked back: a missing argument that
  // quietly means "the whole ledger".
  const store = new TrafficStore()
  seed(store, 'https://example.com/a')
  assert.throws(() => store.deleteHosts([]), /at least one host/)
  assert.throws(() => store.deleteHosts(['   ']), /at least one host/)
  assert.equal(store.all().length, 1, 'and the ledger is untouched')
})

test('deleteAll empties the ledger and restarts the counter', () => {
  const store = new TrafficStore()
  seed(store, 'https://example.com/a')
  seed(store, 'https://other.test/b')
  assert.equal(store.deleteAll(), 2)
  assert.equal(store.all().length, 0)

  const row = store.record({ method: 'GET', url: 'https://example.com/again', status: 200 })
  assert.match(row.id, /^tx_[0-9a-f]{6}_1$/, 'the counter restarts, the salt keeps ids unique')
})

test('the on-disk mirror is rewritten, so a deleted row cannot come back', () => {
  // Nothing reads the mirror back today. That is exactly why it has to be
  // rewritten: the moment something does — an import, a hand-run jq — the file
  // would be a second ledger disagreeing with the first about what was deleted.
  const dir = tmpDir()
  const file = path.join(dir, 'traffic.jsonl')
  const store = new TrafficStore({ file })
  seed(store, 'https://example.com/a')
  seed(store, 'https://other.test/b')

  store.deleteHosts(['example.com'])
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).host, 'other.test')
})

test('the mirror keeps rows the ring dropped', () => {
  // The mirror is a superset of memory: the ring drops the oldest rows, the file
  // keeps them. Rebuilding the file from memory would silently turn a full audit
  // trail into a partial one and call that a deletion.
  const dir = tmpDir()
  const file = path.join(dir, 'traffic.jsonl')
  const store = new TrafficStore({ file, max: 2 })
  seed(store, 'https://keep.test/1')
  seed(store, 'https://keep.test/2')
  seed(store, 'https://example.com/3')
  seed(store, 'https://example.com/4')

  assert.equal(store.all().length, 2, 'the ring kept only the newest two')
  store.deleteHosts(['example.com'])

  const hosts = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line).host)
  assert.deepEqual(hosts, ['keep.test', 'keep.test'], 'the trimmed-away rows are still on disk')
})

test('a damaged mirror line survives a delete', () => {
  const dir = tmpDir()
  const file = path.join(dir, 'traffic.jsonl')
  const store = new TrafficStore({ file })
  seed(store, 'https://example.com/a')
  fs.appendFileSync(file, '{not json\n', 'utf8')

  store.deleteHosts(['example.com'])
  const kept = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  assert.deepEqual(kept, ['{not json'], 'a damaged record is still the only record of whatever it was')
})

test('a delete that cannot rewrite the mirror does not delete', () => {
  // Failing in this direction leaves the ledger holding rows the file also
  // holds. The other order reports a deletion the file disagrees with.
  const dir = tmpDir()
  const file = path.join(dir, 'traffic.jsonl')
  const store = new TrafficStore({ file })
  seed(store, 'https://example.com/a')

  // A directory where the temp file would go makes the write fail.
  fs.mkdirSync(`${file}.rewrite-${process.pid}`)

  assert.throws(() => store.deleteHosts(['example.com']))
  assert.equal(store.all().length, 1, 'memory still holds the row')
  assert.equal(fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length, 1, 'and so does the file')
})

test('a store with no mirror deletes from memory only', () => {
  const store = new TrafficStore()
  seed(store, 'https://example.com/a')
  assert.equal(store.deleteHosts(['example.com']), 1)
  assert.equal(store.all().length, 0)
})

test('the tool refuses a delete with no target', async () => {
  resetRuntime()
  const context = ctx()
  const tool = (await import('../../tools/packages/runtime.js')).RUNTIME_TOOLS.find((entry) => entry.name === 'traffic_log')!

  const refused = await tool.execute({ action: 'delete' }, context)
  assert.equal(refused.success, false)
  assert.match(String(refused.error), /hosts, or all=true/)

  const recorded = await tool.execute({ action: 'record', url: 'https://example.com/a', status: 200 }, context)
  assert.equal(recorded.success, true, recorded.error)

  const removed = await tool.execute({ action: 'delete', hosts: ['example.com'] }, context)
  assert.equal(removed.success, true, removed.error)
  assert.equal(removed.data.removed, 1)

  const listed = await tool.execute({ action: 'list' }, context)
  assert.equal(listed.data.length, 0)
  resetRuntime()
})

test('the tool deletes the whole ledger only when told to', async () => {
  resetRuntime()
  const context = ctx()
  const tool = (await import('../../tools/packages/runtime.js')).RUNTIME_TOOLS.find((entry) => entry.name === 'traffic_log')!

  await tool.execute({ action: 'record', url: 'https://a.test/1', status: 200 }, context)
  await tool.execute({ action: 'record', url: 'https://b.test/2', status: 200 }, context)

  // `all` has to be exactly true; a truthy-looking string is not a decision.
  const notYet = await tool.execute({ action: 'delete', all: 'yes' }, context)
  assert.equal(notYet.success, false)

  const cleared = await tool.execute({ action: 'delete', all: true }, context)
  assert.equal(cleared.success, true, cleared.error)
  assert.deepEqual(cleared.data, { removed: 2, all: true })

  const listed = await tool.execute({ action: 'list' }, context)
  assert.equal(listed.data.length, 0)
  resetRuntime()
})
