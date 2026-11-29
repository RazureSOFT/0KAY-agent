import test from 'node:test';
import assert from 'node:assert/strict';
import { Context, createRoot, type Plugin } from './context.js';

// The three rules the kernel exists to enforce, plus the scope isolation that
// makes a plugin unload mean something.

test('rule 1: disposers run in reverse order', () => {
  // A dependent must be undone before what it depended on, or its disposer runs
  // against something that is already gone.
  const root = createRoot();
  const order: string[] = [];
  root.effect('first', () => order.push('first'));
  root.effect('second', () => order.push('second'));
  root.effect('third', () => order.push('third'));
  root.dispose();
  assert.deepEqual(order, ['third', 'second', 'first']);
});

test('rule 2: dispose is idempotent', () => {
  // A `finally` and an explicit dispose both fire on the failure path. Running
  // every disposer twice is how a plugin removes a file that is already gone.
  const root = createRoot();
  let runs = 0;
  root.effect('once', () => { runs += 1 });
  root.dispose();
  root.dispose();
  root.dispose();
  assert.equal(runs, 1);
});

test('rule 3: one throwing disposer does not stop the rest', () => {
  // A broken plugin must not leave the other nine half-unloaded — that is the
  // state where the prompt says a tool exists and the tool does not.
  const root = createRoot();
  const order: string[] = [];
  root.effect('a', () => order.push('a'));
  root.effect('boom', () => { throw new Error('broken') });
  root.effect('c', () => order.push('c'));
  root.dispose();
  assert.deepEqual(order, ['c', 'a']);
});

test('a single effect can be undone without disposing the scope', () => {
  const root = createRoot();
  let runs = 0;
  const off = root.effect('temp', () => { runs += 1 });
  off();
  assert.equal(runs, 1);
  // A second call must not run it again, and the scope must not run it later.
  off();
  root.dispose();
  assert.equal(runs, 1);
});

test('a disposed context refuses new effects', () => {
  // Silently accepting one is how a plugin leaks: the effect would never be
  // undone because the scope it went into has already been swept.
  const root = createRoot();
  root.dispose();
  assert.throws(() => root.effect('late', () => {}), /disposed context/);
});

test('isDisposed reports the state', () => {
  const root = createRoot();
  assert.equal(root.isDisposed, false);
  root.dispose();
  assert.equal(root.isDisposed, true);
});

// --- services -------------------------------------------------------------

test('a provided service is readable by the scope that provided it', () => {
  const root = createRoot();
  root.provide('sandbox', { mode: 'none' });
  assert.deepEqual(root.get('sandbox'), { mode: 'none' });
});

test('a child reads a parent service', () => {
  const root = createRoot();
  root.provide('provider', 'mocr');
  const child = root.fork();
  assert.equal(child.get('provider'), 'mocr');
});

test('a child cannot see a sibling\'s service', () => {
  // This is the property that makes an unload meaningful. A shared table would
  // make one plugin's service visible to every other plugin in the process.
  const root = createRoot();
  const a = root.fork();
  const b = root.fork();
  a.provide('private', 'from-a');
  assert.equal(a.get('private'), 'from-a');
  assert.equal(b.get('private'), undefined);
  assert.equal(root.get('private'), undefined);
});

test('disposing a child removes only its own services', () => {
  const root = createRoot();
  root.provide('shared', 'root-value');
  const child = root.fork();
  child.provide('shared', 'child-override');
  assert.equal(child.get('shared'), 'child-override');
  child.dispose();
  assert.equal(root.get('shared'), 'root-value');
});

test('an override restores the previous value rather than deleting it', () => {
  // Deleting would leave the next task with a missing service instead of the
  // default it should have fallen back to.
  const root = createRoot();
  root.provide('gate', 'default');
  const off = root.provide('gate', 'override');
  assert.equal(root.get('gate'), 'override');
  off();
  assert.equal(root.get('gate'), 'default');
});

test('require names the service it could not find', () => {
  const root = createRoot();
  assert.throws(() => root.require('nonexistent'), /missing service: nonexistent/);
});

test('a lookup does not allocate a table for a scope that never provided', () => {
  // Every read walks the chain; allocating an empty Map per scope per read would
  // turn a hot path into a garbage generator.
  const root = createRoot();
  const child = root.fork();
  child.get('nothing');
  assert.deepEqual((child.state as any).__services, undefined);
});

// --- plugins --------------------------------------------------------------

test('a plugin installs into its own scope and is undone on dispose', () => {
  const root = createRoot();
  const installed: string[] = [];
  const removed: string[] = [];
  const plugin: Plugin = (ctx) => {
    installed.push('tool');
    ctx.effect('tool', () => removed.push('tool'));
    ctx.provide('plugin-service', 'value');
  };
  const scope = root.plugin('demo', plugin);
  assert.deepEqual(installed, ['tool']);
  assert.equal(scope.get('plugin-service'), 'value');

  scope.dispose();
  assert.deepEqual(removed, ['tool']);
  assert.equal(root.get('plugin-service'), undefined);
});

test('a plugin that returns a disposer has it run on dispose', () => {
  // The `register(api) => () => cleanup` shape, which the existing plugin
  // modules already use.
  const root = createRoot();
  let cleaned = 0;
  const scope = root.plugin('register-style', () => () => { cleaned += 1 });
  scope.dispose();
  assert.equal(cleaned, 1);
});

test('a plugin that throws leaves nothing behind', () => {
  // Installing half a plugin is worse than installing none: the surviving half
  // is what makes the failure look like a bug in the host.
  const root = createRoot();
  const plugin: Plugin = (ctx) => {
    ctx.effect('half', () => {});
    ctx.provide('half-service', true);
    throw new Error('nope');
  };
  assert.throws(() => root.plugin('broken', plugin), /broken failed to install: nope/);
  assert.equal(root.get('half-service'), undefined);
});

test('disposing the root disposes every plugin scope', () => {
  const root = createRoot();
  const removed: string[] = [];
  root.plugin('a', (ctx) => { ctx.effect('a', () => removed.push('a')) });
  root.plugin('b', (ctx) => { ctx.effect('b', () => removed.push('b')) });
  root.dispose();
  assert.deepEqual(removed.sort(), ['a', 'b']);
});

test('disposing a parent disposes children before its own effects', () => {
  // A child may hold a service the parent is about to remove.
  const root = createRoot();
  const order: string[] = [];
  root.effect('parent', () => order.push('parent'));
  root.plugin('child', (ctx) => { ctx.effect('child', () => order.push('child')) });
  root.dispose();
  assert.deepEqual(order, ['child', 'parent']);
});

test('unloading one plugin leaves the others running', () => {
  // This is the whole point of the step: a reload is not an unload. Removing one
  // plugin must not reset the ones that were fine.
  const root = createRoot();
  const removed: string[] = [];
  const a = root.plugin('a', (ctx) => { ctx.effect('a', () => removed.push('a')) });
  root.plugin('b', (ctx) => { ctx.effect('b', () => removed.push('b')) });

  a.dispose();
  assert.deepEqual(removed, ['a']);

  // b is still installed and still disposed exactly once, at the end.
  root.dispose();
  assert.deepEqual(removed, ['a', 'b']);
});

test('two roots do not share a service table', () => {
  // Two agents in one process must not see each other's services.
  const one = createRoot();
  const two = createRoot();
  one.provide('secret', 'one');
  assert.equal(two.get('secret'), undefined);
});

// --- event scoping --------------------------------------------------------

test('a listener registered through the scope is removed with it', () => {
  // The `listen` function is injected so the kernel does not depend on the loop
  // bus; this test uses a trivial one with the same contract.
  const root = createRoot();
  const handlers: Array<() => void> = [];
  let active = 0;
  const listen = (_name: string, _fn: any) => {
    active += 1;
    let live = true;
    const off = () => { if (live) { live = false; active -= 1 } };
    handlers.push(off);
    return off;
  };

  const scope = root.plugin('listener', (ctx) => {
    ctx.on('step/start', () => {}, listen);
  });
  assert.equal(active, 1);
  scope.dispose();
  assert.equal(active, 0);
});

test('the same context disposes in a stable order across runs', () => {
  // Order is the contract; an unstable order makes a failing test a coin flip.
  const build = () => {
    const root = createRoot();
    const order: string[] = [];
    for (const name of ['a', 'b', 'c', 'd']) root.effect(name, () => order.push(name));
    root.dispose();
    return order;
  };
  assert.deepEqual(build(), build());
});
