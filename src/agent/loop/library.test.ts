import test from 'node:test';
import assert from 'node:assert/strict';
import { libraryBlock, type LibraryStageDeps } from './library.js';

type Verdict = { kind: 'chat' | 'task'; reason: string; rules: Array<{ text: string }>; injection: string; learned?: { text: string } | null };

const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  kind: 'task',
  reason: 'matched a rule',
  rules: [{ text: 'always run the tests' }],
  injection: 'LIBRARY-INJECTION',
  learned: null,
  ...over,
});

function deps(over: Partial<LibraryStageDeps> = {}): LibraryStageDeps & { started: any[] } {
  const started: any[] = [];
  const base: LibraryStageDeps = {
    cwd: '/tmp/ws',
    prompt: 'do the thing',
    depth: 0,
    options: {},
    prepareTurn: async () => verdict(),
    attachLibrary: () => {},
    emitStarted: (data) => { started.push(data) },
    warn: () => {},
  };
  return Object.assign(base, over, { started });
}

test('a task turn gets the matched rules', async () => {
  assert.equal(await libraryBlock(deps()), 'LIBRARY-INJECTION');
});

test('plugin text lands after the matched rules, never before', async () => {
  const block = await libraryBlock(deps({
    alwaysRules: () => ['always run the tests'],
    libraryInjection: async () => ['no new dependencies'],
  }));

  const injectionAt = block.indexOf('LIBRARY-INJECTION');
  const pluginAt = block.indexOf('Plugin policy for this workspace:');
  assert.ok(injectionAt >= 0 && pluginAt >= 0);
  assert.ok(injectionAt < pluginAt, 'a plugin paragraph is policy, not a correction, so it comes second');
  assert.match(block, /- no new dependencies/);
});

test('a chat turn gets no plugin policy, however much a plugin wants to say it', async () => {
  const block = await libraryBlock(deps({
    prepareTurn: async () => verdict({ kind: 'chat' }),
    alwaysRules: () => ['a rule'],
  }));
  assert.equal(block, 'LIBRARY-INJECTION');
  assert.equal(block.includes('Plugin policy'), false);
});

test('a sub-agent inherits its parent block instead of re-classifying', async () => {
  let classified = 0;
  const block = await libraryBlock(deps({
    depth: 1,
    options: { library_block: 'PARENT-BLOCK' },
    prepareTurn: async () => { classified += 1; return verdict() },
  }));

  assert.equal(block, 'PARENT-BLOCK');
  assert.equal(classified, 0, 'the parent already did this for the same message');
});

test('a sub-agent with no inherited block gets nothing, not a fresh classification', async () => {
  let classified = 0;
  const block = await libraryBlock(deps({
    depth: 1,
    prepareTurn: async () => { classified += 1; return verdict() },
  }));
  assert.equal(block, '');
  assert.equal(classified, 0);
});

test('a failure warns and injects nothing rather than failing the task', async () => {
  const warnings: string[] = [];
  const block = await libraryBlock(deps({
    prepareTurn: async () => { throw new Error('rules file is corrupt') },
    warn: (message) => { warnings.push(message) },
  }));

  assert.equal(block, '');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /library stage failed/);
});

test('the classification is reported on the task stream', async () => {
  const d = deps({ prepareTurn: async () => verdict({ kind: 'task', reason: 'a correction', learned: { text: 'use pnpm' } }) });
  await libraryBlock(d);

  assert.equal(d.started.length, 1);
  assert.equal(d.started[0].kind, 'task');
  assert.equal(d.started[0].reason, 'a correction');
  assert.equal(d.started[0].learned, 'use pnpm');
  assert.deepEqual(d.started[0].rules, ['always run the tests']);
});

test('the workspace library is attached even when there is nothing to inject', async () => {
  let attached: string[] = [];
  await libraryBlock(deps({
    prepareTurn: async () => verdict({ injection: '' }),
    attachLibrary: (cwd) => { attached.push(cwd) },
  }));
  assert.deepEqual(attached, ['/tmp/ws']);
});

test('the session title travels with the classification context', async () => {
  const seen: string[][] = [];
  await libraryBlock(deps({
    options: { session_title: 'refactor the loop' },
    prepareTurn: async (_cwd, _prompt, context) => { seen.push(context); return verdict() },
  }));
  assert.ok(seen[0].includes('Session: refactor the loop'));
});

test('a failed classification does not report a start event', async () => {
  const d = deps({ prepareTurn: async () => { throw new Error('nope') } });
  await libraryBlock(d);
  assert.equal(d.started.length, 0, 'a task.started for a classification that never happened would be a lie');
});
