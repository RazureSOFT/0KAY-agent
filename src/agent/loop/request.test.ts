import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleRequest, type StepFragments } from './request.js';
import { requestPrefix } from '../../context/prefix.js';
import type { Message } from '../../provider/mocr.js';

const history: Message[] = [
  { role: 'user', content: 'count the files' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"ls"}' }] },
  { role: 'tool', toolCallId: 'c1', content: '{"success":true}' },
];

const fragments = (over: Partial<StepFragments> = {}): StepFragments => ({
  baseSystem: 'You are an agent.',
  minimalMode: false,
  iteration: 1,
  ...over,
});

const assemble = (over: Partial<StepFragments> = {}, hist = history) =>
  assembleRequest(hist, fragments(over), 'Preferred UI language: English.', 'MINIMAL', 'THINK HARD');

test('the system prompt is identical across steps even as the volatile tail changes', () => {
  const first = assemble({ iteration: 1, todoBlock: '- [ ] a', intentBlock: 'Intents: 0%' });
  const second = assemble({ iteration: 2, todoBlock: '- [x] a', intentBlock: 'Intents: 100%' });

  assert.equal(first.stableSystem, second.stableSystem);
  assert.notEqual(first.volatileSuffix, second.volatileSuffix);
});

test('every volatile fragment lands in the message list, never in the system prompt', () => {
  const { stableSystem, volatileSuffix } = assemble({
    iteration: 3,
    todoBlock: 'TODO-ONLY-HERE',
    intentBlock: 'INTENT-ONLY-HERE',
    gateDirective: 'GATE-ONLY-HERE',
    factBlock: 'FACT-ONLY-HERE',
    extensionBlock: 'PLUGIN-ONLY-HERE',
    turnExtension: 'TURN-ONLY-HERE',
    simuBlock: 'SIMU-ONLY-HERE',
    workspaceNote: 'NOTE-ONLY-HERE',
  });

  for (const marker of ['TODO-ONLY-HERE', 'INTENT-ONLY-HERE', 'GATE-ONLY-HERE', 'FACT-ONLY-HERE', 'PLUGIN-ONLY-HERE', 'TURN-ONLY-HERE', 'SIMU-ONLY-HERE', 'NOTE-ONLY-HERE']) {
    assert.equal(stableSystem.includes(marker), false, `${marker} must not be in the system prompt`);
    assert.equal(volatileSuffix.includes(marker), true, `${marker} must be in the volatile tail`);
  }
  assert.match(volatileSuffix, /^Iteration 3\./);
});

test('stable text a task computes once does belong in the prefix', () => {
  const { stableSystem } = assemble({ runtimeDirectives: 'DIRECTIVE', libraryBlock: 'LIBRARY' });
  assert.match(stableSystem, /DIRECTIVE/);
  assert.match(stableSystem, /LIBRARY/);
});

test('the tail is appended as a new message and the history is not mutated', () => {
  const before = JSON.parse(JSON.stringify(history));
  const { messages, volatileSuffix } = assemble({ iteration: 2, todoBlock: 'todo' });

  assert.equal(messages.length, history.length + 1);
  assert.deepEqual(messages.slice(0, history.length), history);
  assert.equal(messages[messages.length - 1].content, volatileSuffix);
  assert.equal(messages[messages.length - 1].role, 'user');
  assert.deepEqual(history, before, 'the caller owns the history; assembly must not write to it');
});

test('nothing volatile means no extra message at all', () => {
  const { messages, volatileSuffix } = assembleRequest(
    history, fragments({ iteration: 0 }), 'note', 'minimal', 'think',
  );
  // `Iteration 0.` is still a fragment, so this documents the one case where a
  // tail is unavoidable: the counter is always present.
  assert.equal(messages.length, history.length + 1);
  assert.equal(volatileSuffix, 'Iteration 0.');
});

test('the prefix hash covers the system prompt and the tool list only, so a growing history keeps its cache', () => {
  const grown: Message[] = [...history, { role: 'user', content: 'and now the second half' }, { role: 'assistant', content: 'working on it' }];
  const tools = [{ name: 'bash' }, { name: 'read' }];

  const a = assemble({ iteration: 1 }, history);
  const b = assemble({ iteration: 4 }, grown);

  const prefixA = requestPrefix({ system: a.stableSystem, tools, volatile: a.volatileSuffix });
  const prefixB = requestPrefix({ system: b.stableSystem, tools, volatile: b.volatileSuffix });

  assert.equal(prefixA.hash, prefixB.hash, 'a longer conversation must not change the cache key');
});

test('a changed tool list does change the prefix hash', () => {
  const request = assemble();
  const before = requestPrefix({ system: request.stableSystem, tools: [{ name: 'bash' }] });
  const after = requestPrefix({ system: request.stableSystem, tools: [{ name: 'bash' }, { name: 'read' }] });
  assert.notEqual(before.hash, after.hash);
});

test('minimal mode picks the minimal tail without disturbing the base', () => {
  const full = assemble({ minimalMode: false });
  const minimal = assemble({ minimalMode: true });

  // The minimal directive is only for minimal mode; the shared language note and
  // thinking directive are in both, which is what keeps the two paths from
  // drifting apart in behaviour.
  assert.equal(full.stableSystem.includes('MINIMAL'), false);
  assert.match(minimal.stableSystem, /MINIMAL/);
  for (const text of [full.stableSystem, minimal.stableSystem]) {
    assert.match(text, /^You are an agent\./);
    assert.match(text, /Preferred UI language: English\./);
    assert.match(text, /THINK HARD/);
  }
});
