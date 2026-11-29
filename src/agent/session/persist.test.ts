import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { appendEvent, replaySession, sessionPath } from './persist.js';
import type { SessionEvent } from './log.js';

/** A fresh data directory per test, so sessions cannot leak between them. */
async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'okay-session-'));
  const previous = process.env.AGENT_DATA_DIR;
  process.env.AGENT_DATA_DIR = dir;
  try {
    await run(dir);
  } finally {
    if (previous === undefined) delete process.env.AGENT_DATA_DIR;
    else process.env.AGENT_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

const userEvent = (content: string): SessionEvent => ({ type: 'user/message', at: 1, content });

test('a session is written one event per line', async () => {
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('first'));
    await appendEvent('s1', userEvent('second'));
    const raw = await readFile(sessionPath('s1'), 'utf8');
    assert.equal(raw.split('\n').filter(Boolean).length, 2);
    assert.ok(raw.endsWith('\n'), 'each event ends its line, or the next append corrupts it');
  });
});

test('appending twice does not rewrite the first event', async () => {
  // Append-only is the property; a rewrite would be quadratic in session length
  // and would lose everything on a crash mid-write.
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('first'));
    const first = await readFile(sessionPath('s1'), 'utf8');
    await appendEvent('s1', userEvent('second'));
    const second = await readFile(sessionPath('s1'), 'utf8');
    assert.ok(second.startsWith(first), 'the earlier bytes must be untouched');
  });
});

test('a missing session replays as empty, not as an error', async () => {
  await withTempDir(async () => {
    const result = await replaySession('never-written');
    assert.deepEqual(result, { events: [], skipped: 0 });
  });
});

test('a truncated final line costs that event, not the session', async () => {
  // This is what a crash mid-write looks like. Losing the whole transcript
  // because the last write was cut is the failure this reader exists to avoid.
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('kept'));
    await writeFile(sessionPath('s1'), `${await readFile(sessionPath('s1'), 'utf8')}{"type":"user/mess`, 'utf8');
    const result = await replaySession('s1');
    assert.equal(result.events.length, 1);
    assert.equal((result.events[0] as any).content, 'kept');
    assert.equal(result.skipped, 1);
  });
});

test('a line that parses but is not an event counts as skipped', async () => {
  // Reporting it as an event would put a message with no role into the
  // projection, which fails much later and much less clearly.
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('ok'));
    await writeFile(sessionPath('s1'), `${await readFile(sessionPath('s1'), 'utf8')}{"hello":"world"}\n`, 'utf8');
    const result = await replaySession('s1');
    assert.equal(result.events.length, 1);
    assert.equal(result.skipped, 1);
  });
});

test('blank lines are not counted as skipped', async () => {
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('ok'));
    await writeFile(sessionPath('s1'), `${await readFile(sessionPath('s1'), 'utf8')}\n\n`, 'utf8');
    const result = await replaySession('s1');
    assert.equal(result.events.length, 1);
    assert.equal(result.skipped, 0);
  });
});

test('a session id cannot escape the sessions directory', async () => {
  // The id comes from the caller, and `../../etc/passwd` is the obvious thing to
  // try. Slugs are not cosmetic here.
  const escaped = sessionPath('../../evil');
  assert.equal(path.basename(escaped), '.._.._evil.jsonl');
  assert.equal(path.dirname(escaped).endsWith('sessions'), true);
});

test('a round-trip preserves every event field', async () => {
  await withTempDir(async () => {
    const events: SessionEvent[] = [
      { type: 'turn/start', at: 1, turn: 1 },
      { type: 'system/message', at: 2, content: 'sys', hash: 'h' },
      { type: 'assistant/message', at: 3, content: 'a', reasoning: 'r', toolCalls: [{ id: 'c1', name: 'n', arguments: '{}' }] },
      { type: 'tool/result', at: 4, id: 'c1', ok: true, content: 'out' },
      { type: 'compaction/summary', at: 5, summary: 's', replaced: 2 },
      { type: 'turn/end', at: 6, turn: 1, status: 'done' },
    ];
    for (const event of events) await appendEvent('s1', event);
    const result = await replaySession('s1');
    assert.deepEqual(result.events, events);
    assert.equal(result.skipped, 0);
  });
});

test('unicode content survives the round trip', async () => {
  // Session text is Chinese as often as not, and a JSONL writer that mangles it
  // would only be noticed by a reader.
  await withTempDir(async () => {
    await appendEvent('s1', userEvent('把 agent 的循环拆开'));
    const result = await replaySession('s1');
    assert.equal((result.events[0] as any).content, '把 agent 的循环拆开');
  });
});

test('two sessions do not share a file', async () => {
  await withTempDir(async () => {
    await appendEvent('a', userEvent('from a'));
    await appendEvent('b', userEvent('from b'));
    assert.notEqual(sessionPath('a'), sessionPath('b'));
    assert.equal((await replaySession('a')).events.length, 1);
    assert.equal((await replaySession('b')).events.length, 1);
  });
});
