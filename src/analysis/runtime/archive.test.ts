// An archive is a file anyone can edit, and what gets imported becomes
// evidence. So the tests that matter are the refusals, not the round trip.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TrafficStore } from './records.js';
import {
  ARCHIVE_FILE, ARCHIVE_VERSION, archiveDigest, exportTraffic, importTraffic, readArchive, uniqueHosts,
} from './archive.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), '0kay-archive-'));
}

function seeded(): TrafficStore {
  const store = new TrafficStore();
  store.record({ method: 'GET', url: 'https://api.example.com/users', status: 200, responseBody: '{"ok":true}' });
  store.record({ method: 'POST', url: 'https://api.example.com/login', status: 401, requestBody: 'u=a&p=b' });
  store.record({ method: 'GET', url: 'https://www.example.com/', status: 200 });
  return store;
}

test('an export carries only the hosts asked for, and imports back whole', () => {
  const dir = scratch();
  try {
    const source = seeded();
    const written = exportTraffic(source, ['API.example.com'], dir);
    assert.equal(written.count, 2, 'exact host match, lowercased');
    assert.deepEqual(written.hosts, ['api.example.com']);

    const target = new TrafficStore();
    const restored = importTraffic(target, dir);
    assert.equal(restored.imported, 2);
    assert.equal(restored.skipped, 0);
    assert.deepEqual(target.all().map((row) => row.url), source.all().slice(0, 2).map((row) => row.url));
    // The bodies are what the evidence is for, so they have to survive intact.
    assert.equal(target.all()[0].responseBody, '{"ok":true}');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('importing twice changes nothing the second time', () => {
  const dir = scratch();
  try {
    const source = seeded();
    exportTraffic(source, ['api.example.com'], dir);
    const target = new TrafficStore();
    assert.equal(importTraffic(target, dir).imported, 2);
    const second = importTraffic(target, dir);
    assert.equal(second.imported, 0, 'a restore has to be safe to retry after a partial failure');
    assert.equal(second.skipped, 2);
    assert.equal(target.all().length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a row already in the ledger wins over the archive', () => {
  const dir = scratch();
  try {
    const source = seeded();
    exportTraffic(source, ['api.example.com'], dir);
    const target = new TrafficStore();
    importTraffic(target, dir);
    const localId = target.all()[0].id;

    // A local edit to the same id must not be undone by a later import.
    target.all()[0].responseBody = 'edited locally';
    const again = importTraffic(target, dir);
    assert.equal(again.imported, 0);
    assert.equal(target.get(localId)?.responseBody, 'edited locally');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the local id counter moves past anything imported', () => {
  const dir = scratch();
  try {
    const store = new TrafficStore();
    store.record({ method: 'GET', url: 'https://api.example.com/one', status: 200 });
    // An archive from another process can carry ids this store has not reached.
    const foreign = store.all()[0];
    writeFileSync(join(dir, ARCHIVE_FILE), JSON.stringify({
      version: ARCHIVE_VERSION,
      created: 1,
      hosts: ['api.example.com'],
      exchanges: [{ ...foreign, id: 'tx_legacy_9', url: 'https://api.example.com/imported' }],
      digest: archiveDigest([{ ...foreign, id: 'tx_legacy_9', url: 'https://api.example.com/imported' }]),
    }), 'utf8');

    assert.equal(importTraffic(store, dir).imported, 1);
    const next = store.record({ method: 'GET', url: 'https://api.example.com/two', status: 200 });
    assert.equal(next.id.endsWith('_10'), true, `expected the counter to continue past 9, got ${next.id}`);
    assert.equal(store.all().filter((row) => row.id === next.id).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two stores do not share ids, so a merge does not silently drop rows', () => {
  // Both stores number from 1. Without a per-store salt every row of a foreign
  // archive would clash and "the row already present wins" would import nothing
  // while reporting success.
  const a = new TrafficStore();
  const b = new TrafficStore();
  const first = a.record({ method: 'GET', url: 'https://api.example.com/a', status: 200 });
  const second = b.record({ method: 'GET', url: 'https://api.example.com/b', status: 200 });
  assert.notEqual(first.id, second.id);
});

test('a clashing id that names a different exchange is reported, not swallowed', () => {
  const store = new TrafficStore();
  const local = store.record({ method: 'GET', url: 'https://api.example.com/local', status: 200 });
  const result = store.adopt([
    { ...local, url: 'https://api.example.com/something-else' },
    { ...local, url: 'https://api.example.com/local' },
  ]);
  assert.equal(result.added, 0);
  assert.equal(result.skipped, 2);
  assert.equal(result.conflicted, 1, 'the repeat is not a conflict; the different exchange is');
});

test('imported rows merge by time rather than being appended', () => {
  const dir = scratch();
  try {
    const older = new TrafficStore({ now: () => 1_000 });
    older.record({ method: 'GET', url: 'https://api.example.com/old', status: 200 });
    exportTraffic(older, ['api.example.com'], dir);

    const newer = new TrafficStore({ now: () => 9_000_000 });
    newer.record({ method: 'GET', url: 'https://api.example.com/new', status: 200 });
    importTraffic(newer, dir);

    const urls = newer.list().map((row) => row.url);
    assert.deepEqual(urls, ['https://api.example.com/new', 'https://api.example.com/old'],
      'list returns the tail as "newest", so an older import must not land on top');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an archive that was edited after it was written is refused', () => {
  const dir = scratch();
  try {
    exportTraffic(seeded(), ['api.example.com'], dir);
    const file = join(dir, ARCHIVE_FILE);
    const archive = JSON.parse(readFileSync(file, 'utf8'));
    archive.exchanges[0].responseBody = '{"ok":false}';
    writeFileSync(file, JSON.stringify(archive), 'utf8');

    assert.throws(() => readArchive(dir), /does not match its digest/);
    assert.throws(() => importTraffic(new TrafficStore(), dir), /does not match its digest/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an archive that lost a row is refused, not silently half-imported', () => {
  const dir = scratch();
  try {
    exportTraffic(seeded(), ['api.example.com'], dir);
    const file = join(dir, ARCHIVE_FILE);
    const archive = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(archive.exchanges.length, 2);
    archive.exchanges.pop();
    writeFileSync(file, JSON.stringify(archive), 'utf8');

    const target = new TrafficStore();
    assert.throws(() => importTraffic(target, dir), /truncated/);
    assert.equal(target.all().length, 0, 'nothing was imported before the refusal');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a wrong version or a malformed row is named rather than guessed at', () => {
  const dir = scratch();
  try {
    writeFileSync(join(dir, ARCHIVE_FILE), JSON.stringify({ version: 99, exchanges: [] }), 'utf8');
    assert.throws(() => readArchive(dir), /unsupported traffic archive version 99/);

    writeFileSync(join(dir, ARCHIVE_FILE), JSON.stringify({ version: ARCHIVE_VERSION, exchanges: [{ at: 1, url: 'x' }] }), 'utf8');
    assert.throws(() => readArchive(dir), /exchange 0 in the archive has no id/);

    writeFileSync(join(dir, ARCHIVE_FILE), 'not json', 'utf8');
    assert.throws(() => readArchive(dir), /is not JSON/);

    assert.throws(() => readArchive(join(dir, 'nowhere')), /no traffic archive at/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an export with no hosts is refused rather than writing the whole ledger', () => {
  const dir = scratch();
  try {
    assert.throws(() => exportTraffic(seeded(), [], dir), /at least one host/);
    assert.throws(() => exportTraffic(seeded(), ['   '], dir), /at least one host/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host order and casing cannot change the bytes of the archive', () => {
  assert.deepEqual(uniqueHosts(['B.example.com', 'a.example.com', 'B.EXAMPLE.COM', '  ']), ['a.example.com', 'b.example.com']);
  const dirA = scratch();
  const dirB = scratch();
  try {
    const source = seeded();
    exportTraffic(source, ['api.example.com', 'www.example.com'], dirA, () => 42);
    exportTraffic(source, ['WWW.example.com', ' api.example.com '], dirB, () => 42);
    assert.equal(readFileSync(join(dirA, ARCHIVE_FILE), 'utf8'), readFileSync(join(dirB, ARCHIVE_FILE), 'utf8'));
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('imported rows reach the append-only mirror, so a restart keeps them', () => {
  const dir = scratch();
  const mirrorDir = scratch();
  try {
    exportTraffic(seeded(), ['api.example.com'], dir);
    const mirror = join(mirrorDir, 'traffic.jsonl');
    const target = new TrafficStore({ file: mirror });
    importTraffic(target, dir);
    const lines = readFileSync(mirror, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]).url, 'https://api.example.com/users');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(mirrorDir, { recursive: true, force: true });
  }
});
