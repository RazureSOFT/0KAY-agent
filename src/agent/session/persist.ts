// Persisting a session log as JSONL, one event per line.
//
// JSONL rather than a single JSON document because the only operation on the
// write path is append: a session is being recorded while it runs, and rewriting
// the whole file on every event turns a linear cost into a quadratic one and
// makes a crash mid-write lose the entire session instead of the last line.
//
// The read path is therefore tolerant by necessity: a truncated final line is
// what a crash looks like, and it must cost that one event rather than the
// session. Skipped lines are counted rather than swallowed, because a resume that
// silently dropped half the transcript would be indistinguishable from a session
// that was short.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { SessionEvent } from './log.js';

/** Where sessions live. Mirrors `AGENT_DATA_DIR` in `plugin.ts`. */
export function sessionDir(): string {
  const base = process.env.AGENT_DATA_DIR || './data/agent';
  return path.join(base, 'sessions');
}

/** One session's file. The id is slugged so a path separator cannot escape the directory. */
export function sessionPath(sessionId: string): string {
  const safe = String(sessionId || 'default').replace(/[^A-Za-z0-9_.-]/g, '_');
  return path.join(sessionDir(), `${safe}.jsonl`);
}

/**
 * Append one event.
 *
 * Failures are reported to the caller rather than swallowed: a log that silently
 * stops recording is the exact failure mode this whole step exists to remove.
 * The caller decides whether that is fatal (it is not — a turn must not fail
 * because telemetry could not be written).
 */
export async function appendEvent(sessionId: string, event: SessionEvent): Promise<void> {
  const file = sessionPath(sessionId);
  await mkdir(path.dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(event)}\n`, 'utf8');
}

export interface ReplayResult {
  events: SessionEvent[];
  /** Lines that could not be parsed. A crash mid-write produces exactly one. */
  skipped: number;
}

/**
 * Read a session back.
 *
 * A missing file is an empty session, not an error: every session starts that
 * way, and making the caller distinguish "first run" from "broken" is the kind
 * of thing that gets handled wrong.
 */
export async function replaySession(sessionId: string): Promise<ReplayResult> {
  const file = sessionPath(sessionId);
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') return { events: [], skipped: 0 };
    throw error;
  }

  const events: SessionEvent[] = [];
  let skipped = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      // A line that parses but is not an event is as useless as a broken one,
      // and counting it as skipped is what keeps `events.length` meaningful.
      if (parsed && typeof parsed.type === 'string') events.push(parsed as SessionEvent);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { events, skipped };
}
