// Moving a slice of the traffic ledger out of the process and back in.
//
// The ledger is capped in memory and mirrored to one append-only file, which is
// the right shape for a run and the wrong shape for a case: a retest weeks
// later needs the exchanges that justified the original finding, and the run
// that recorded them has long since been trimmed.
//
// So an archive is a directory holding one `traffic.json`. Two properties make
// it safe to hand around:
//
//   * **It carries a digest of its own contents.** An archive is a file on
//     disk; anyone can edit it, and half a file is indistinguishable from a
//     complete one by looking. A digest that is checked on read turns "this
//     archive is missing three exchanges" from an invisible problem into a
//     refusal. This matters more here than for a backup, because what gets
//     imported becomes evidence.
//
//   * **Importing is additive and idempotent.** Rows already present win, and
//     a second import of the same file does nothing. A restore that can be run
//     twice is a restore that can be retried after a partial failure, which is
//     the only kind anybody actually runs.
//
// What the archive deliberately does not do is claim to be a backup. It is one
// host's exchanges in a portable file, not a snapshot of the store.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { TrafficExchange } from './records.js';

export const ARCHIVE_VERSION = 1;
export const ARCHIVE_FILE = 'traffic.json';

export interface TrafficArchive {
  version: number;
  created: number;
  /** The hosts this archive was taken for, lowercased and sorted. */
  hosts: string[];
  exchanges: TrafficExchange[];
  /** sha256 over the canonical form of `exchanges`. */
  digest: string;
}

/**
 * Canonical form: keys sorted, rows ordered by time then id.
 *
 * The ordering is what makes the digest survive a round trip through anything
 * that reorders arrays. It also means a hand-sorted archive still validates,
 * which is the right call — the digest is about content, not layout.
 */
function canonical(exchanges: TrafficExchange[]): string {
  const rows = exchanges
    .slice()
    .sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)))
    .map((row) => {
      const entries = Object.keys(row)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${JSON.stringify((row as any)[key]) ?? 'null'}`);
      return `{${entries.join(',')}}`;
    });
  return `[${rows.join(',')}]`;
}

export function archiveDigest(exchanges: TrafficExchange[]): string {
  return createHash('sha256').update(canonical(exchanges)).digest('hex');
}

/** Lowercase, trim, drop blanks, dedupe, sort — so host order cannot change the file. */
export function uniqueHosts(hosts: string[]): string[] {
  const seen = new Set<string>();
  for (const host of hosts || []) {
    const clean = String(host ?? '').trim().toLowerCase();
    if (clean) seen.add(clean);
  }
  return [...seen].sort();
}

export function archiveFor(exchanges: TrafficExchange[], hosts: string[], created: number): TrafficArchive {
  const rows = exchanges.slice().sort((a, b) => (a.at - b.at) || String(a.id).localeCompare(String(b.id)));
  return {
    version: ARCHIVE_VERSION,
    created,
    hosts: uniqueHosts(hosts),
    exchanges: rows,
    digest: archiveDigest(rows),
  };
}

export function writeArchive(dir: string, archive: TrafficArchive): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, ARCHIVE_FILE);
  writeFileSync(file, `${JSON.stringify(archive, null, 2)}\n`, 'utf8');
  return file;
}

function checkRow(row: unknown, index: number): TrafficExchange {
  if (!row || typeof row !== 'object') throw new Error(`exchange ${index} in the archive is not an object`);
  const item = row as Record<string, any>;
  if (typeof item.id !== 'string' || !item.id) throw new Error(`exchange ${index} in the archive has no id`);
  if (!Number.isFinite(item.at)) throw new Error(`exchange ${index} (${item.id}) in the archive has no usable timestamp`);
  if (typeof item.url !== 'string') throw new Error(`exchange ${index} (${item.id}) in the archive has no url`);
  return {
    ...item,
    id: item.id,
    at: Number(item.at),
    method: String(item.method || 'GET').toUpperCase(),
    url: item.url,
    host: String(item.host || ''),
    requestHeaders: item.requestHeaders && typeof item.requestHeaders === 'object' ? item.requestHeaders : {},
    requestBody: String(item.requestBody ?? ''),
    requestTruncated: item.requestTruncated === true,
    status: Number(item.status) || 0,
    responseHeaders: item.responseHeaders && typeof item.responseHeaders === 'object' ? item.responseHeaders : {},
    responseBody: String(item.responseBody ?? ''),
    responseTruncated: item.responseTruncated === true,
    durationMs: Number.isFinite(item.durationMs) ? Number(item.durationMs) : null,
    tags: Array.isArray(item.tags) ? item.tags.map(String) : [],
  } as TrafficExchange;
}

/**
 * Read and verify an archive.
 *
 * Every rejection here is a refusal to import rather than a warning, because
 * imported exchanges are cited as evidence later. A row that cannot be trusted
 * is not better than no row: it is a claim with a citation that does not hold.
 */
export function readArchive(dir: string): { file: string; archive: TrafficArchive } {
  const file = join(dir, ARCHIVE_FILE);
  if (!existsSync(file)) throw new Error(`no traffic archive at ${file}`);
  const raw = readFileSync(file, 'utf8');
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`the traffic archive at ${file} is not JSON: ${(error as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object') throw new Error(`the traffic archive at ${file} is not an object`);
  if (parsed.version !== ARCHIVE_VERSION) {
    throw new Error(`unsupported traffic archive version ${JSON.stringify(parsed.version)}; this build reads version ${ARCHIVE_VERSION}`);
  }
  if (!Array.isArray(parsed.exchanges)) throw new Error(`the traffic archive at ${file} has no exchanges array`);
  const exchanges = parsed.exchanges.map((row: unknown, index: number) => checkRow(row, index));
  const digest = archiveDigest(exchanges);
  if (String(parsed.digest || '') !== digest) {
    // The distinction that matters: an edited archive and a truncated one look
    // the same here, and both are refusals. Importing either would put rows
    // into the ledger that nothing vouches for.
    throw new Error(
      `the traffic archive at ${file} does not match its digest `
      + `(recorded ${String(parsed.digest || '(none)').slice(0, 12) || '(none)'}, computed ${digest.slice(0, 12)}); `
      + 'it was edited or truncated after it was written',
    );
  }
  return { file, archive: { ...parsed, exchanges, digest } };
}

/** What the store needs to accept an archive. Declared structurally to avoid a cycle. */
export interface AdoptingStore {
  all(): TrafficExchange[];
  adopt(rows: TrafficExchange[]): { added: number; skipped: number; conflicted: number };
}

/** Write the exchanges for these exact hosts to `dir`. */
export function exportTraffic(
  store: Pick<AdoptingStore, 'all'>,
  hosts: string[],
  dir: string,
  now: () => number = Date.now,
): { file: string; count: number; hosts: string[] } {
  const wanted = new Set(uniqueHosts(hosts));
  if (!wanted.size) throw new Error('an archive needs at least one host; refusing to write an empty one');
  const selected = store.all().filter((row) => wanted.has(String(row.host || '').toLowerCase()));
  const archive = archiveFor(selected, [...wanted], now());
  return { file: writeArchive(dir, archive), count: selected.length, hosts: archive.hosts };
}

export function importTraffic(
  store: AdoptingStore,
  dir: string,
): { file: string; imported: number; skipped: number; conflicted: number; hosts: string[] } {
  const { file, archive } = readArchive(dir);
  const { added, skipped, conflicted } = store.adopt(archive.exchanges);
  return { file, imported: added, skipped, conflicted, hosts: archive.hosts };
}
