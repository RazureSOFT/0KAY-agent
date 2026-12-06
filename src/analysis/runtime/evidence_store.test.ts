import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { EvidenceBlobStore } from './evidence_store.js'
import { EvidenceStore } from './records.js'

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-blobs-'))
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

test('a body is filed under the hash of its own content', () => {
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir)
  const ref = store.put('{"a":1}')

  assert.equal(ref.hash, sha256('{"a":1}'))
  assert.equal(ref.length, 7)
  assert.equal(fs.existsSync(store.blobPath(ref.hash)), true)
  // Two levels, so a long assessment does not end up with one directory holding
  // every body it ever captured.
  assert.match(store.blobPath(ref.hash), /blobs[\\/][0-9a-f]{2}[\\/][0-9a-f]{64}\.bin$/)
})

test('identical bytes are stored once', () => {
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir)
  const first = store.put('same bytes')
  const second = store.put('same bytes')

  assert.equal(first.hash, second.hash)
  assert.equal(store.stats().count, 1)
})

test('a read verifies the body against its name', () => {
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir)
  const ref = store.put('original')

  assert.equal(store.read(ref).toString(), 'original')
  assert.deepEqual(store.verify(ref), { ok: true })

  // Bytes on disk are not immutable in practice: a backup restore or a sync
  // client can rewrite them. Reading without checking would hand a later report
  // whatever is there now and call it the evidence.
  fs.writeFileSync(store.blobPath(ref.hash), 'tampered')
  assert.throws(() => store.read(ref), /does not match its hash|length mismatch/)
  const verdict = store.verify(ref)
  assert.equal(verdict.ok, false)
  assert.ok(verdict.reason)
})

test('a length that disagrees with the body is refused', () => {
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir)
  const ref = store.put('12345')
  assert.throws(() => store.read({ hash: ref.hash, length: 99 }), /length mismatch/)
})

test('a hash that is not an address cannot become a path', () => {
  // The hash arrives from stored rows and from tool arguments. Unvalidated, it
  // would be a path, and `blobPath` is the only thing standing between the two.
  const store = new EvidenceBlobStore(tmpDir())
  for (const bad of ['../../etc/passwd', 'ABCDEF', '', 'x'.repeat(64), `${'a'.repeat(63)}Z`]) {
    assert.throws(() => store.blobPath(bad), /invalid evidence hash/, `accepted ${JSON.stringify(bad)}`)
  }
  assert.equal(store.has('../../etc/passwd'), false)
})

test('gc removes unreferenced bodies and keeps referenced ones', () => {
  const dir = tmpDir()
  // A clock past the bodies' mtimes, so the grace period is genuinely over.
  const store = new EvidenceBlobStore(dir, { now: () => Date.now() + 60_000, graceMs: 0 })
  const keep = store.put('referenced')
  store.put('orphan')

  const result = store.gc([keep.hash])
  assert.equal(result.kept, 1)
  assert.equal(result.removed, 1)
  assert.ok(result.bytes > 0)
  assert.equal(store.has(keep.hash), true)
  assert.equal(store.stats().count, 1)
})

test('gc leaves a young unreferenced body alone', () => {
  // The window between writing a body and committing the row that refers to it.
  // A sweep that ran in that gap would delete evidence that is about to be cited.
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir, { graceMs: 24 * 60 * 60 * 1000 })
  const fresh = store.put('written but not yet referenced')

  const result = store.gc([])
  assert.equal(result.removed, 0)
  assert.equal(result.kept, 1)
  assert.equal(store.has(fresh.hash), true)
})

test('gc sweeps staging leftovers', () => {
  const dir = tmpDir()
  const store = new EvidenceBlobStore(dir, { now: () => Date.now() + 60_000, graceMs: 0 })
  const staging = path.join(dir, '.staging')
  fs.mkdirSync(staging, { recursive: true })
  const leftover = path.join(staging, 'body-crashed')
  fs.writeFileSync(leftover, 'half a body')

  store.gc([])
  assert.equal(fs.existsSync(leftover), false)
})

test('a missing directory is empty, not an error', () => {
  const store = new EvidenceBlobStore(path.join(tmpDir(), 'never-created'))
  assert.deepEqual(store.stats(), { count: 0, bytes: 0 })
  assert.deepEqual(store.gc([]), { removed: 0, bytes: 0, kept: 0 })
})

test('saving a snapshot also writes a durable body', () => {
  const dir = tmpDir()
  const blobs = new EvidenceBlobStore(dir)
  const store = new EvidenceStore(() => 1, blobs)

  const row = store.save({ findingId: 'f_1', request: { url: 'https://a/x' }, response: { status: 200 } })
  assert.ok(row.blob, 'the row records where the body went')
  assert.equal(row.blob!.hash, row.hash, 'the address and the recorded hash are the same value')
  assert.equal(blobs.has(row.hash), true)
  assert.equal(store.verify(row.id).ok, true)
})

test('verify notices a stored body that changed under it', () => {
  const dir = tmpDir()
  const blobs = new EvidenceBlobStore(dir)
  const store = new EvidenceStore(() => 1, blobs)
  const row = store.save({ findingId: 'f_1', request: { url: 'https://a/x' } })

  // The in-memory snapshot is untouched, so the old check would still say "ok".
  fs.writeFileSync(blobs.blobPath(row.hash), '{"request":{"url":"https://evil"},"response":null}')
  const verdict = store.verify(row.id)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason || '', /stored body is unusable/)
})

test('the store collects bodies its rows no longer reference', () => {
  const dir = tmpDir()
  const blobs = new EvidenceBlobStore(dir, { now: () => Date.now() + 60_000, graceMs: 0 })
  const store = new EvidenceStore(() => 1, blobs)
  const row = store.save({ findingId: 'f_1', request: { url: 'https://a/x' } })
  blobs.put('an orphan from an older run')

  const result = store.gc()
  assert.equal(result.removed, 1)
  assert.equal(blobs.has(row.hash), true)
})

test('a store without a blob directory keeps working and collects nothing', () => {
  // Tests and one-off callers use the store in memory only; GC must be a no-op
  // rather than an error or a deletion.
  const store = new EvidenceStore(() => 7)
  const row = store.save({ findingId: 'f_1', request: { url: 'https://a/x' } })
  assert.equal(row.blob, undefined)
  assert.equal(store.verify(row.id).ok, true)
  assert.deepEqual(store.gc(), { removed: 0, bytes: 0, kept: 0 })
})

test('a snapshot is still there after the process that made it', () => {
  // The whole point: a finding cites a request, the assessment ends, and a week
  // later someone asks "is this still there". A store that only remembered its
  // rows in memory would have deleted the bodies as orphans by then.
  const dir = tmpDir()
  const blobs = new EvidenceBlobStore(dir)
  const index = path.join(dir, 'index.json')

  const first = new EvidenceStore(() => 100, blobs, index)
  const row = first.save({ findingId: 'f_1', kind: 'http', request: { url: 'https://a/x' }, note: 'seen in the wild' })

  const reopened = new EvidenceStore(() => 200, new EvidenceBlobStore(dir), index)
  const restored = reopened.get(row.id)
  assert.ok(restored, 'the row came back')
  assert.equal(restored.findingId, 'f_1')
  assert.equal(restored.kind, 'http')
  assert.equal(restored.note, 'seen in the wild')
  assert.equal(restored.hash, row.hash)
  assert.equal(reopened.verify(row.id).ok, true, 'and its body still matches its hash')

  // The reloaded store must not reuse ids: `ev_1` already belongs to the row
  // above, and a fresh counter would overwrite it.
  const next = reopened.save({ findingId: 'f_2', request: { url: 'https://b/y' } })
  assert.notEqual(next.id, row.id)
  assert.equal(reopened.list().length, 2)
})

test('reloaded rows protect their bodies from gc', () => {
  const dir = tmpDir()
  const index = path.join(dir, 'index.json')
  const blobs = new EvidenceBlobStore(dir, { now: () => Date.now() + 60_000, graceMs: 0 })
  const first = new EvidenceStore(() => 100, blobs, index)
  const row = first.save({ findingId: 'f_1', request: { url: 'https://a/x' } })

  const reopened = new EvidenceStore(() => 200, blobs, index)
  const result = reopened.gc()
  assert.equal(result.removed, 0, 'a body a reloaded row still cites is not an orphan')
  assert.equal(blobs.has(row.hash), true)
})

test('an unreadable index is moved aside, not silently overwritten', () => {
  const dir = tmpDir()
  const index = path.join(dir, 'index.json')
  fs.writeFileSync(index, '{not json')

  const store = new EvidenceStore(() => 5, new EvidenceBlobStore(dir), index)
  assert.equal(store.list().length, 0)
  const aside = fs.readdirSync(dir).filter((name) => name.includes('.corrupt-'))
  assert.equal(aside.length, 1, 'the damaged index is recoverable by hand')

  // And the store still works afterwards.
  store.save({ findingId: 'f_1', request: { url: 'https://a/x' } })
  assert.equal(store.list().length, 1)
})
