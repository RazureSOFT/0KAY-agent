// Keep the bytes behind a finding, in a place the ledger cannot take them from.
//
// A finding cites a request. The ledger that request was recorded in is capped
// and pruned, and the process holding it is not the process that will read the
// finding next week — so a citation that points only into the ledger stops being
// a citation as soon as either happens. A retest then has nothing to reproduce
// against, and a report cites evidence nobody can open.
//
// Two properties are what make this worth doing rather than just writing files:
//
// - The name is the proof. A body is stored under the sha256 of its own content,
//   so identical evidence is stored once, and a body whose name no longer
//   describes its bytes is *detectable* instead of trusted. Reads verify; a
//   mismatch is an error, never a quietly wrong answer.
// - A body becomes visible only when it is complete. It is written into a
//   staging directory, flushed, then renamed into place — so a reader never sees
//   half a file, and a crash leaves junk that GC reaps rather than a truncated
//   blob sitting under a valid name.
//
// GC is told which hashes are still in use and only removes what is not, after a
// grace period: a body written but not yet committed to a finding would
// otherwise be collected by a sweep that ran in between the two steps.

import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface BlobRef {
  /** sha256 of the body, lowercase hex. The body's address and its integrity check. */
  hash: string
  length: number
}

export interface GcResult {
  removed: number
  bytes: number
  kept: number
}

/** A hash that is not exactly 64 lowercase hex characters is not an address. */
const HASH_RE = /^[0-9a-f]{64}$/

const STAGING = '.staging'

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function toBuffer(bytes: Buffer | string): Buffer {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'utf8')
}

export class EvidenceBlobStore {
  constructor(
    private readonly dir: string,
    private readonly options: { now?: () => number; graceMs?: number } = {},
  ) {}

  private now(): number {
    return (this.options.now || Date.now)()
  }

  private graceMs(): number {
    return Math.max(0, this.options.graceMs ?? 24 * 60 * 60 * 1000)
  }

  /**
   * Where a body lives: `blobs/<first byte>/<hash>.bin`.
   *
   * The two-level split is not decoration — one directory holding every blob is
   * a directory no filesystem enumerates quickly once an assessment has run for
   * a while. The hash is validated first, because it arrives from stored rows and
   * from tool arguments, and an unvalidated one would be a path.
   */
  blobPath(hash: string): string {
    if (!HASH_RE.test(hash)) throw new Error(`invalid evidence hash: ${hash}`)
    return path.join(this.dir, 'blobs', hash.slice(0, 2), `${hash}.bin`)
  }

  has(hash: string): boolean {
    try {
      return fs.existsSync(this.blobPath(hash))
    } catch {
      return false
    }
  }

  /**
   * Store a body and return its address.
   *
   * Storing the same bytes twice is not an error and does not write twice: the
   * second call finds the blob already there, verifies it, and refreshes its
   * timestamp so GC does not treat a just-referenced body as stale.
   */
  put(bytes: Buffer | string): BlobRef {
    const body = toBuffer(bytes)
    const hash = sha256(body)
    const target = this.blobPath(hash)

    if (fs.existsSync(target)) {
      // Trust the file only after checking it against the name it is filed under.
      this.read({ hash, length: body.length })
      const now = new Date(this.now())
      fs.utimesSync(target, now, now)
      return { hash, length: body.length }
    }

    const staging = path.join(this.dir, STAGING)
    fs.mkdirSync(staging, { recursive: true })
    const tmp = path.join(staging, `body-${process.pid}-${this.now()}-${Math.random().toString(16).slice(2)}`)
    const fd = fs.openSync(tmp, 'w')
    try {
      fs.writeSync(fd, body)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }

    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.renameSync(tmp, target)
    } catch (error) {
      // A concurrent writer may have installed the same immutable body first.
      // That is success, not failure, as long as what is there is what we meant.
      try {
        this.read({ hash, length: body.length })
        return { hash, length: body.length }
      } catch {
        try { fs.unlinkSync(tmp) } catch { }
        throw error
      }
    }
    return { hash, length: body.length }
  }

  /**
   * Read a body back, verifying it still is what it claims.
   *
   * This is the half that makes the store trustworthy over time: bytes on disk
   * are not immutable in practice — a backup restore, a sync client, an editor
   * left open can all rewrite them. Reading without checking would hand a later
   * report whatever is there now and call it the evidence.
   */
  read(ref: BlobRef | string): Buffer {
    const hash = typeof ref === 'string' ? ref : ref.hash
    const expected = typeof ref === 'string' ? undefined : ref.length
    const body = fs.readFileSync(this.blobPath(hash))
    if (expected !== undefined && body.length !== expected) {
      throw new Error(`evidence body length mismatch for ${hash}: expected ${expected}, read ${body.length}`)
    }
    const actual = sha256(body)
    if (actual !== hash) {
      throw new Error(`evidence body does not match its hash: filed as ${hash}, content hashes to ${actual}`)
    }
    return body
  }

  /** Non-throwing form of `read`, for a caller that wants to mark a citation broken. */
  verify(ref: BlobRef | string): { ok: boolean; reason?: string } {
    try {
      this.read(ref)
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * Remove bodies that are no longer referenced.
   *
   * `keep` is the set of hashes still in use, and it is required rather than
   * optional: a GC that defaulted to "keep nothing" would delete an entire
   * assessment's evidence the first time someone called it without thinking.
   * The grace period covers the window between writing a body and committing the
   * row that refers to it.
   */
  gc(keep: Iterable<string>): GcResult {
    const live = new Set<string>()
    for (const hash of keep) if (HASH_RE.test(hash)) live.add(hash)

    const result: GcResult = { removed: 0, bytes: 0, kept: 0 }
    const cutoff = this.now() - this.graceMs()

    const blobs = path.join(this.dir, 'blobs')
    let shards: string[] = []
    try {
      shards = fs.readdirSync(blobs)
    } catch {
      // No blobs directory yet. That is not a reason to skip the staging sweep
      // below: a run that crashed before committing anything leaves its
      // leftovers there and nothing else will ever collect them.
    }
    for (const shard of shards) {
      const shardDir = path.join(blobs, shard)
      let files: string[] = []
      try {
        if (!fs.statSync(shardDir).isDirectory()) continue
        files = fs.readdirSync(shardDir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.endsWith('.bin')) continue
        const hash = file.slice(0, -4)
        const full = path.join(shardDir, file)
        if (live.has(hash)) {
          result.kept += 1
          continue
        }
        let stat: fs.Stats
        try {
          stat = fs.statSync(full)
        } catch {
          continue
        }
        if (stat.mtimeMs > cutoff) {
          // Young enough that the row referring to it may still be in flight.
          result.kept += 1
          continue
        }
        try {
          fs.unlinkSync(full)
          result.removed += 1
          result.bytes += stat.size
        } catch {
        }
      }
      // Drop the shard once it is empty, so GC actually reclaims the structure.
      try {
        if (fs.readdirSync(shardDir).length === 0) fs.rmdirSync(shardDir)
      } catch {
      }
    }

    // Staging leftovers are uncommitted by definition, so they are all garbage
    // once they are past the grace period.
    try {
      const staging = path.join(this.dir, STAGING)
      for (const file of fs.readdirSync(staging)) {
        const full = path.join(staging, file)
        try {
          if (fs.statSync(full).mtimeMs <= cutoff) fs.unlinkSync(full)
        } catch {
        }
      }
    } catch {
    }

    return result
  }

  stats(): { count: number; bytes: number } {
    let count = 0
    let bytes = 0
    const blobs = path.join(this.dir, 'blobs')
    let shards: string[] = []
    try {
      shards = fs.readdirSync(blobs)
    } catch {
      return { count, bytes }
    }
    for (const shard of shards) {
      const shardDir = path.join(blobs, shard)
      let files: string[] = []
      try {
        files = fs.readdirSync(shardDir)
      } catch {
        continue
      }
      for (const file of files) {
        if (!file.endsWith('.bin')) continue
        try {
          bytes += fs.statSync(path.join(shardDir, file)).size
          count += 1
        } catch {
        }
      }
    }
    return { count, bytes }
  }
}
