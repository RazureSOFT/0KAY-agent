import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Agent } from '../agent.js';
import { sessionPath } from './persist.js';

// Resume: a session that was recorded continues from where it stopped.
//
// The claim under test is not "the file has the right bytes" — `persist.test.ts`
// covers that. It is "the messages the second run is shown equal the messages the
// first run ended with", which is the only thing a resume is for. A resume that
// loads the events but projects them differently produces an agent that believes
// it is mid-task and has the wrong idea of the task.

function scriptedAgent(turns: Array<{ calls?: any[]; text?: string }>): Agent {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, op: any) => op();
  (agent as any).settings.always_allow_tools = '*';
  agent.applySettings({ model_id: 'mock-model', max_iterations: 4 });
  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      if (request.internal) { yield { done: true, chunk: '' }; return }
      const entry = turns[turn++] || { text: 'done' };
      if (entry.calls?.length) {
        yield { done: true, role: 'assistant', toolCalls: entry.calls };
        return;
      }
      yield { done: true, chunk: entry.text ?? 'done', finishReason: 'FINISH_REASON_STOP' };
    },
    async chooseModels() { return 'mock-model' },
    async modelContextLength() { return 128000 },
  };
  return agent;
}

/** Capture the live context; `applySteering` runs on every step with it in hand. */
function captureContext(agent: Agent): () => any {
  let live: any;
  const applySteering = (agent as any).applySteering.bind(agent);
  (agent as any).applySteering = (context: any) => { live = context; return applySteering(context) };
  return () => live;
}

async function withDataDir(run: () => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'okay-resume-'));
  const previous = process.env.AGENT_DATA_DIR;
  process.env.AGENT_DATA_DIR = dir;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.AGENT_DATA_DIR;
    else process.env.AGENT_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
}

test('a resumed session starts from the messages the first run ended with', async () => {
  await withDataDir(async () => {
    process.env.OKAY_SESSION_LOG = '1';
    try {
      const sessionId = 'resume-1';

      // First run: one tool round trip, then an answer.
      const first = scriptedAgent([
        { calls: [{ id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'echo hi' }) }] },
        { text: 'first answer' },
      ]);
      const firstLive = captureContext(first);
      await first.executeTask('task-1', 'the original task', undefined, { permission_mode: 'full_access', session_id: sessionId });
      const original = firstLive().log.log.messages();
      assert.ok(original.length >= 2, `expected a recorded transcript, got ${original.length}`);

      // Second run: same session, a new task. The history it is shown has to
      // begin with the first run's transcript.
      process.env.OKAY_SESSION_RESUME = '1';
      const second = scriptedAgent([{ text: 'second answer' }]);
      const secondLive = captureContext(second);
      await second.executeTask('task-2', 'the follow-up', undefined, { permission_mode: 'full_access', session_id: sessionId });

      const resumed = secondLive().log.log.messages();
      assert.deepEqual(resumed.slice(0, original.length), original, 'the resume did not restore the recorded transcript');
    } finally {
      delete process.env.OKAY_SESSION_LOG;
      delete process.env.OKAY_SESSION_RESUME;
    }
  });
});

test('resume is off unless asked for', async () => {
  // A resume changes what the model is shown. Doing it on every task would make
  // "why did it suddenly know this" unanswerable.
  await withDataDir(async () => {
    process.env.OKAY_SESSION_LOG = '1';
    try {
      const sessionId = 'resume-2';
      const first = scriptedAgent([{ calls: [{ id: 'c1', name: 'bash', arguments: '{}' }] }, { text: 'a' }]);
      const firstLive = captureContext(first);
      await first.executeTask('task-1', 'first', undefined, { permission_mode: 'full_access', session_id: sessionId });
      assert.ok(firstLive().log.log.messages().length > 0);

      const second = scriptedAgent([{ text: 'b' }]);
      const secondLive = captureContext(second);
      await second.executeTask('task-2', 'second', undefined, { permission_mode: 'full_access', session_id: sessionId });
      // Without the flag the run starts from its own single task statement.
      assert.equal(secondLive().log.log.messages().length, 1);
    } finally {
      delete process.env.OKAY_SESSION_LOG;
    }
  });
});

test('a corrupt session logs a warning and runs anyway', async () => {
  // Losing context is bad; refusing to run is worse. A resume that throws turns
  // a truncated file into a task that never starts.
  await withDataDir(async () => {
    const file = sessionPath('resume-3');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'not json at all\n', 'utf8');

    process.env.OKAY_SESSION_LOG = '1';
    process.env.OKAY_SESSION_RESUME = '1';
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message?: any) => { warnings.push(String(message)) };
    try {
      const agent = scriptedAgent([{ text: 'still works' }]);
      const live = captureContext(agent);
      await agent.executeTask('task-3', 'go', undefined, { permission_mode: 'full_access', session_id: 'resume-3' });
      assert.equal(live().log.log.messages().length, 1, 'the task ran from its own statement');
      // The file had a line and none of it could be read. Resuming as a fresh
      // session is the right outcome; doing it silently is not, because the
      // reader cannot then tell this apart from a session that was never
      // written at all.
      assert.equal(warnings.length, 1, `expected one warning, got ${JSON.stringify(warnings)}`);
      assert.match(warnings[0], /session resume-3: 1 recorded line\(s\) could not be read/);
    } finally {
      console.warn = original;
      delete process.env.OKAY_SESSION_LOG;
      delete process.env.OKAY_SESSION_RESUME;
    }
  });
});

test('a partially unreadable session warns but still resumes what survived', async () => {
  // The dangerous case: most of the transcript is there, one line is gone. The
  // resume proceeds — refusing would throw away the rest — but the gap is
  // reported, because a model that silently lost a step redoes it, and redoing
  // a step that changed something changes it twice.
  await withDataDir(async () => {
    process.env.OKAY_SESSION_LOG = '1';
    try {
      const sessionId = 'resume-4';
      const first = scriptedAgent([
        { calls: [{ id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'echo hi' }) }] },
        { text: 'first answer' },
      ]);
      const firstLive = captureContext(first);
      await first.executeTask('task-1', 'the original task', undefined, { permission_mode: 'full_access', session_id: sessionId });
      const recorded = firstLive().log.log.messages();
      assert.ok(recorded.length >= 2);

      const file = sessionPath(sessionId);
      const body = await readFile(file, 'utf8');
      await writeFile(file, `${body}{"type":"tool/result","at":1\n`, 'utf8');

      process.env.OKAY_SESSION_RESUME = '1';
      const warnings: string[] = [];
      const original = console.warn;
      console.warn = (message?: any) => { warnings.push(String(message)) };
      try {
        const second = scriptedAgent([{ text: 'second answer' }]);
        const secondLive = captureContext(second);
        await second.executeTask('task-2', 'the follow-up', undefined, { permission_mode: 'full_access', session_id: sessionId });

        const resumed = secondLive().log.log.messages();
        assert.deepEqual(resumed.slice(0, recorded.length), recorded, 'the readable part is still restored');
        assert.equal(warnings.length, 1, `expected one warning, got ${JSON.stringify(warnings)}`);
        assert.match(warnings[0], /1 recorded line\(s\) could not be read/);
        assert.match(warnings[0], /shorter than the session that was written/);
      } finally {
        console.warn = original;
      }
    } finally {
      delete process.env.OKAY_SESSION_LOG;
      delete process.env.OKAY_SESSION_RESUME;
    }
  });
});
