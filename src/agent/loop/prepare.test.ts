import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { prepareTask, type PrepareTaskDeps } from './prepare.js';

const signal = () => new AbortController().signal;

type Probe = PrepareTaskDeps & { roots: string[]; attached: string[]; workspaces: string[] };

function deps(over: Partial<PrepareTaskDeps> = {}): Probe {
  const roots: string[] = [];
  const attached: string[] = [];
  const workspaces: string[] = [];
  const base: PrepareTaskDeps = {
    taskId: 't1',
    prompt: 'do the thing',
    type: 'general',
    forceSkill: '',
    depth: 0,
    options: {},
    signal: signal(),
    resolveWorkspacePath: async (selector) => selector,
    allowRoot: (root) => { roots.push(root) },
    collectAttachments: async () => ({ text: '', images: [] }),
    attachSession: async (_root, id) => { attached.push(id) },
    ensureWorkspace: async (root) => { workspaces.push(root) },
  };
  return Object.assign(base, over, { roots, attached, workspaces });
}

async function workspace(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'prepare-'));
}

test('the workspace root is registered before the directory check', async () => {
  const order: string[] = [];
  const d = deps({
    allowRoot: () => { order.push('allow') },
    ensureWorkspace: async () => { order.push('ensure') },
  });
  await prepareTask(d);
  assert.equal(order[0], 'allow', 'the root has to be allowed before anything checks paths against it');
});

test('a workspace pointed at a file fails before any model call', async () => {
  const dir = await workspace();
  const file = path.join(dir, 'a.txt');
  await fs.writeFile(file, 'x');
  await assert.rejects(
    prepareTask(deps({ options: { workdir: file } })),
    /Workspace is not a directory/,
  );
});

test('a missing workspace also fails up front', async () => {
  await assert.rejects(
    prepareTask(deps({ options: { workspace: path.join(os.tmpdir(), 'no-such-dir-0kay') } })),
    /Workspace is not a directory/,
  );
});

test('attachments are appended to the prompt and become multimodal parts', async () => {
  const dir = await workspace();
  const d = deps({
    depth: 0,
    options: { workdir: dir, attachments: 'spec' },
    collectAttachments: async () => ({ text: 'EXTRACTED', images: [{ type: 'image', imageUrl: 'data:x', mimeType: 'image/png' }] }),
  });
  const { context, prompt } = await prepareTask(d);

  assert.match(prompt, /EXTRACTED/);
  assert.match(prompt, /Attachments: the user uploaded these files/);
  assert.equal(context.history[0].parts?.length, 2, 'text part plus the image');
});

test('text-only attachments go into the prompt literal, not the parts array', async () => {
  const dir = await workspace();
  const d = deps({
    options: { workdir: dir, attachments: 'spec' },
    collectAttachments: async () => ({ text: 'ONLY-TEXT', images: [] }),
  });
  const { context } = await prepareTask(d);
  assert.equal(context.history[0].parts, undefined);
  assert.match(String(context.history[0].content), /ONLY-TEXT/);
});

test('a read-only role turns off the writing tools in the context, not just the prompt', async () => {
  const dir = await workspace();
  const { context } = await prepareTask(deps({ options: { workdir: dir, agent_role: 'planner' } }));
  // The planner role is read-only by contract; if the flag were not set it would
  // be handed a writable sandbox and refused at the tool gate instead.
  assert.equal(context.options.read_only_tools, '1');
});

test('the role brief lands on the first user message, not the system prompt', async () => {
  const dir = await workspace();
  const { context } = await prepareTask(deps({ options: { workdir: dir, agent_role: 'planner' } }));
  assert.equal(context.history.length, 1);
  assert.equal(context.history[0].role, 'user');
  assert.match(String(context.history[0].content), /do the thing/);
});

test('a subtask does not create the workspace directory', async () => {
  const dir = await workspace();
  const d = deps({ depth: 1, options: { workdir: dir } });
  await prepareTask(d);
  assert.deepEqual(d.workspaces, [], 'only the task that owns the workspace creates its agent directory');
});

test('a session is attached to the workspace that owns the path', async () => {
  const dir = await workspace();
  const d = deps({ options: { workdir: dir, session_id: 's9' } });
  const { context } = await prepareTask(d);
  assert.deepEqual(d.attached, ['s9']);
  assert.equal(context.sessionId, 's9');
});

test('a failing session attach does not fail the task', async () => {
  const dir = await workspace();
  const d = deps({
    options: { workdir: dir, session_id: 's9' },
    attachSession: async () => { throw new Error('registry wrote nothing') },
  });
  const { context } = await prepareTask(d);
  assert.equal(context.sessionId, 's9');
});

test('no session id means no attach, and no workdir means the process cwd', async () => {
  const d = deps({ options: {} });
  const { context, cwd } = await prepareTask(d);
  assert.deepEqual(d.attached, []);
  assert.equal(cwd, process.cwd());
  assert.ok(context.signal, 'the signal travels with the context');
});
