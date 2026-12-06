/**
 * Recorded exchanges and immutable evidence snapshots.
 *
 * Both are append-only ledgers. An exchange is what went over the wire; an
 * evidence record is what a finding is allowed to cite. They are separate on
 * purpose: a report that can quote traffic it never captured is a report that
 * can claim anything, and a hash over a snapshot is only meaningful if the
 * snapshot stops being editable once it is written.
 */
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BlobRef, EvidenceBlobStore, GcResult } from './evidence_store.js';

/** Header names whose value must never reach a log or a report. */
const SECRET_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-session-token',
]);

/** Header names that are containers: redact the whole value, not individual keys. */
const SECRET_CONTAINERS = new Set(['cookie', 'set-cookie', 'authorization', 'proxy-authorization']);

const MAX_BODY = 64 * 1024;

export type Headers = Record<string, string>;

export function redactHeaders(headers: Headers | undefined): Headers {
  const out: Headers = {};
  for (const [name, value] of Object.entries(headers || {})) {
    const lower = name.toLowerCase();
    if (SECRET_CONTAINERS.has(lower) || SECRET_HEADERS.has(lower)) {
      out[name] = '[redacted]';
    } else if (/token|secret|password|credential|key/i.test(lower)) {
      out[name] = '[redacted]';
    } else {
      out[name] = String(value);
    }
  }
  return out;
}

/** Bodies are bounded: an upload must not turn a traffic log into a disk full. */
export function boundedBody(body: string | undefined, limit = MAX_BODY): { text: string; truncated: boolean } {
  const text = typeof body === 'string' ? body : '';
  return text.length <= limit ? { text, truncated: false } : { text: text.slice(0, limit), truncated: true };
}

export interface ExchangeInput {
  method: string;
  url: string;
  requestHeaders?: Headers;
  requestBody?: string;
  status: number;
  responseHeaders?: Headers;
  responseBody?: string;
  durationMs?: number;
  tags?: string[];
}

export interface TrafficExchange {
  id: string;
  at: number;
  method: string;
  url: string;
  host: string;
  requestHeaders: Headers;
  requestBody: string;
  requestTruncated: boolean;
  status: number;
  responseHeaders: Headers;
  responseBody: string;
  responseTruncated: boolean;
  durationMs: number | null;
  tags: string[];
}

export interface TrafficFilter {
  host?: string;
  method?: string;
  status?: number;
  since?: number;
  tag?: string;
  limit?: number;
}

function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return (url.split('/')[0] || '').toLowerCase();
  }
}

/**
 * An in-memory traffic ledger. `file` enables an append-only JSONL mirror;
 * leaving it out keeps everything in memory, which is what the tests do.
 * A bounded ring keeps a long-running session from growing without limit.
 */
export class TrafficStore {
  private rows: TrafficExchange[] = [];
  private seq = 0;
  /**
   * Per-store id salt.
   *
   * A bare counter gives every store `tx_1`, and archives are exactly the case
   * where two stores meet. Without a salt, merging an archive from anywhere
   * else would collide on every row and "the row already present wins" would
   * quietly drop most of it — a merge that looks successful and imports
   * nothing. Six hex characters makes that a curiosity rather than the normal
   * case.
   */
  private readonly salt = randomBytes(3).toString('hex');
  constructor(
    private options: {
      max?: number;
      now?: () => number;
      file?: string;
    } = {},
  ) {}

  /** Turn on an append-only mirror after construction (the data dir is async). */
  setFile(file: string): void {
    this.options.file = file;
  }

  record(input: ExchangeInput): TrafficExchange {
    const req = boundedBody(input.requestBody);
    const res = boundedBody(input.responseBody);
    const row: TrafficExchange = {
      id: `tx_${this.salt}_${++this.seq}`,
      at: (this.options.now || Date.now)(),
      method: String(input.method || 'GET').toUpperCase(),
      url: String(input.url || ''),
      host: hostOf(String(input.url || '')),
      requestHeaders: redactHeaders(input.requestHeaders),
      requestBody: req.text,
      requestTruncated: req.truncated,
      status: Number(input.status) || 0,
      responseHeaders: redactHeaders(input.responseHeaders),
      responseBody: res.text,
      responseTruncated: res.truncated,
      durationMs: Number.isFinite(input.durationMs) ? Number(input.durationMs) : null,
      tags: Array.isArray(input.tags) ? input.tags.map(String) : [],
    };
    this.rows.push(row);
    this.trim();
    this.append(row);
    return row;
  }

  private trim(): void {
    const max = Math.max(1, this.options.max ?? 2000);
    if (this.rows.length > max) this.rows.splice(0, this.rows.length - max);
  }

  /** Every exchange held right now, oldest first. */
  all(): TrafficExchange[] {
    return this.rows.slice();
  }

  /**
   * Take rows from an archive.
   *
   * Additive and idempotent: an id already in the ledger wins, so importing the
   * same archive twice changes nothing and a restore interrupted halfway can be
   * run again. Three things need care and all of them are here rather than in
   * the importer, because they are the store's own invariants:
   *
   *   * **The id counter.** Ids end in a per-store counter. An archive can
   *     carry a row numbered higher than anything here, and without moving the
   *     counter the next local record would reuse that number.
   *
   *   * **A clash that is not a repeat.** Same id, different exchange, means
   *     the two stores disagreed about what that id names — only possible with
   *     an archive written before ids were salted. Dropping it silently would
   *     turn a failed merge into a successful-looking one, so it is counted and
   *     reported rather than swallowed.
   *
   *   * **The ordering.** `list` returns the tail, which means "newest". An
   *     import can bring rows older than everything present, so they have to be
   *     merged by timestamp rather than appended. The sort is stable, so rows
   *     sharing a timestamp keep the order they arrived in.
   */
  adopt(incoming: TrafficExchange[]): { added: number; skipped: number; conflicted: number } {
    const known = new Map(this.rows.map((row) => [row.id, row]));
    let added = 0;
    let skipped = 0;
    let conflicted = 0;
    for (const row of incoming || []) {
      if (!row || typeof row.id !== 'string' || !row.id) { skipped += 1; continue }
      const existing = known.get(row.id);
      if (existing) {
        skipped += 1;
        if (existing.url !== row.url || existing.at !== row.at) conflicted += 1;
        continue;
      }
      known.set(row.id, row);
      this.rows.push(row);
      const counter = /_(\d+)$/.exec(row.id);
      if (counter) this.seq = Math.max(this.seq, Number(counter[1]));
      this.append(row);
      added += 1;
    }
    if (added) this.rows.sort((a, b) => a.at - b.at);
    this.trim();
    return { added, skipped, conflicted };
  }

  private append(row: TrafficExchange): void {
    const file = this.options.file;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  }

  get(id: string): TrafficExchange | undefined {
    return this.rows.find((row) => row.id === id);
  }

  list(filter: TrafficFilter = {}): TrafficExchange[] {
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 2000));
    const out = this.rows.filter((row) =>
      (!filter.host || row.host.includes(filter.host.toLowerCase())) &&
      (!filter.method || row.method === String(filter.method).toUpperCase()) &&
      (filter.status == null || row.status === filter.status) &&
      (filter.since == null || row.at >= filter.since) &&
      (!filter.tag || row.tags.includes(filter.tag)),
    );
    return out.slice(-limit).reverse();
  }

  /** Full-text search across URL and both bodies; headers are deliberately excluded. */
  search(needle: string, limit = 50): TrafficExchange[] {
    const q = needle.toLowerCase();
    if (!q) return [];
    return this.rows.filter((row) =>
      row.url.toLowerCase().includes(q) ||
      row.requestBody.toLowerCase().includes(q) ||
      row.responseBody.toLowerCase().includes(q),
    ).slice(-Math.max(1, Math.min(limit, 500))).reverse();
  }

  stats(): { total: number; byStatus: Record<string, number>; byHost: Record<string, number>; oldest: number | null } {
    const byStatus: Record<string, number> = {};
    const byHost: Record<string, number> = {};
    for (const row of this.rows) {
      const bucket = `${Math.floor(row.status / 100)}xx`;
      byStatus[bucket] = (byStatus[bucket] || 0) + 1;
      byHost[row.host] = (byHost[row.host] || 0) + 1;
    }
    return { total: this.rows.length, byStatus, byHost, oldest: this.rows.length ? this.rows[0].at : null };
  }

  /**
   * Delete every exchange for an exact host. Returns how many left the ledger.
   *
   * Exact, not substring. `list` matches a host with `includes`, which is right
   * for a filter a person reads and wrong for a deletion: "example.com" is a
   * substring of "notexample.com", so a substring delete removes a host nobody
   * named and cannot be undone.
   *
   * The mirror is rewritten before memory is touched. If the rewrite fails the
   * ledger still holds the rows, which is the recoverable direction to fail in —
   * the other order would report a deletion that the file disagrees with.
   */
  deleteHosts(hosts: string[]): number {
    const targets = new Set(
      (hosts || []).map((host) => String(host || '').trim().toLowerCase()).filter(Boolean),
    );
    if (!targets.size) throw new Error('delete needs at least one host');
    const gone = (row: any) => targets.has(String(row?.host || '').toLowerCase());
    this.rewriteMirror((row) => !gone(row));
    const before = this.rows.length;
    this.rows = this.rows.filter((row) => !gone(row));
    return before - this.rows.length;
  }

  /** Delete the whole ledger. The caller has to have said so explicitly. */
  deleteAll(): number {
    const removed = this.rows.length;
    this.rewriteMirror(() => false);
    this.rows = [];
    this.seq = 0;
    return removed;
  }

  /**
   * Rewrite the append-only mirror so it agrees with the ledger.
   *
   * It cannot be rebuilt from `this.rows`. The mirror holds every exchange ever
   * recorded, while the ring dropped all but the newest `max` — so writing the
   * file from memory would turn a full audit trail into a partial one and call
   * that a deletion. The file is filtered instead, which removes exactly the
   * target and nothing else.
   *
   * A line that does not parse is kept: it is not the caller's target, and a
   * damaged record is still the only record of whatever it was.
   */
  private rewriteMirror(keep: (row: any) => boolean): void {
    const file = this.options.file;
    if (!file) return;
    let existing = '';
    try {
      existing = readFileSync(file, 'utf8');
    } catch {
      // No mirror yet: nothing to subtract from.
      return;
    }
    const kept: string[] = [];
    for (const line of existing.split('\n')) {
      if (!line.trim()) continue;
      let row: any;
      try {
        row = JSON.parse(line);
      } catch {
        kept.push(line);
        continue;
      }
      if (keep(row)) kept.push(line);
    }
    const tmp = `${file}.rewrite-${process.pid}`;
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '', 'utf8');
      renameSync(tmp, file);
    } catch (error) {
      try { unlinkSync(tmp); } catch { }
      throw error;
    }
  }
}

export interface EvidenceInput {
  findingId: string;
  kind?: string;
  /** The exchange id this snapshot came from, when there is one. */
  exchangeId?: string;
  request?: unknown;
  response?: unknown;
  note?: string;
}

export interface EvidenceRecord {
  id: string;
  findingId: string;
  kind: string;
  exchangeId: string | null;
  at: number;
  note: string;
  snapshot: { request: unknown; response: unknown };
  hash: string;
  /** Where the durable copy lives, when this store was given a blob directory. */
  blob?: BlobRef;
}

/** Stable stringify: key order must not change the hash of the same snapshot. */
function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((key) => `${JSON.stringify(key)}:${stable(obj[key])}`).join(',')}}`;
}

export function snapshotHash(snapshot: unknown): string {
  return createHash('sha256').update(stable(snapshot)).digest('hex');
}

/**
 * The canonical text a snapshot hashes to.
 *
 * Exported so the durable copy is written as *exactly* the bytes the hash
 * describes. Hashing one serialisation and storing another is how a stored body
 * ends up not matching its own name.
 */
export function canonicalSnapshot(snapshot: unknown): string {
  return stable(snapshot);
}

/**
 * Evidence is write-once. `save` returns the existing record for a repeated
 * id rather than overwriting it, and `verify` recomputes the hash so a later
 * edit to the snapshot is visible instead of silently accepted.
 */
export class EvidenceStore {
  private rows = new Map<string, EvidenceRecord>();
  private seq = 0;
  /**
   * `blobs` is optional so a test or a one-off caller can use the store without
   * touching the disk. When it is present, every saved snapshot also gets a
   * durable body, and `verify` checks that body rather than only the copy in
   * memory — the in-memory check cannot notice a file that changed underneath it.
   *
   * `indexPath` is what makes the bodies outlive the process. Without it the
   * bytes would still be on disk but nothing would remember which finding they
   * belong to, so a later GC would correctly treat them as orphans and delete
   * them. Durable bytes with a volatile index is not durability.
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly blobs?: EvidenceBlobStore,
    private readonly indexPath?: string,
  ) {
    if (this.indexPath) this.load();
  }

  private load(): void {
    if (!this.indexPath) return;
    let raw: string;
    try {
      raw = readFileSync(this.indexPath, 'utf8');
    } catch {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Unreadable is not the same as absent, and the next save would overwrite
      // it. Move it aside first so the history is recoverable by hand.
      try { renameSync(this.indexPath, `${this.indexPath}.corrupt-${this.now()}`) } catch { }
      return;
    }
    if (!Array.isArray(parsed)) return;
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const row = entry as EvidenceRecord;
      if (typeof row.id !== 'string' || typeof row.hash !== 'string') continue;
      this.rows.set(row.id, row);
      const n = Number(/^ev_(\d+)$/.exec(row.id)?.[1] || 0);
      if (Number.isFinite(n) && n > this.seq) this.seq = n;
    }
  }

  private persist(): void {
    if (!this.indexPath) return;
    const dir = dirname(this.indexPath);
    const tmp = `${this.indexPath}.tmp-${this.now()}`;
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify([...this.rows.values()]), 'utf8');
      // Rename so a reader sees the old index or the new one, never a partial
      // write — the same reason a body is staged before it is filed.
      renameSync(tmp, this.indexPath);
    } catch {
      try { unlinkSync(tmp) } catch { }
    }
  }

  save(input: EvidenceInput): EvidenceRecord {
    const snapshot = { request: input.request ?? null, response: input.response ?? null };
    const record: EvidenceRecord = {
      id: `ev_${++this.seq}`,
      findingId: String(input.findingId || ''),
      kind: String(input.kind || 'observation'),
      exchangeId: input.exchangeId ? String(input.exchangeId) : null,
      at: this.now(),
      note: String(input.note || ''),
      snapshot,
      hash: snapshotHash(snapshot),
    };
    if (this.blobs) {
      const ref = this.blobs.put(canonicalSnapshot(snapshot));
      // The address of the stored body and the hash on the row must be the same
      // value. If they ever disagree, the row is describing bytes that are not
      // the ones it points at, and a later verify would be checking the wrong
      // thing — so this fails here instead.
      if (ref.hash !== record.hash) {
        throw new Error(`evidence hash disagreement: row ${record.hash}, body ${ref.hash}`);
      }
      record.blob = ref;
    }
    this.rows.set(record.id, record);
    this.persist();
    return record;
  }

  get(id: string): EvidenceRecord | undefined { return this.rows.get(id); }

  list(findingId?: string): EvidenceRecord[] {
    const all = [...this.rows.values()];
    return findingId ? all.filter((row) => row.findingId === findingId) : all;
  }

  verify(id: string): { ok: boolean; expected?: string; actual?: string; reason?: string } {
    const row = this.rows.get(id);
    if (!row) return { ok: false, reason: 'evidence not found' };
    const actual = snapshotHash(row.snapshot);
    if (actual !== row.hash) {
      return { ok: false, expected: row.hash, actual, reason: 'snapshot was modified after it was recorded' };
    }
    // Then the copy on disk, which the check above cannot see. A row whose body
    // is missing or altered is not evidence, whatever the in-memory snapshot says.
    if (this.blobs && row.blob) {
      const disk = this.blobs.verify(row.blob);
      if (!disk.ok) {
        return { ok: false, expected: row.hash, actual, reason: `stored body is unusable: ${disk.reason}` };
      }
    }
    return { ok: true, expected: row.hash, actual };
  }

  /** Hashes still referenced by a row, which is what a GC must not delete. */
  liveHashes(): string[] {
    return [...this.rows.values()].map((row) => row.hash);
  }

  /** Collect bodies no row refers to any more. A no-op without a blob directory. */
  gc(): GcResult {
    if (!this.blobs) return { removed: 0, bytes: 0, kept: 0 };
    return this.blobs.gc(this.liveHashes());
  }
}
