import test from 'node:test';
import assert from 'node:assert/strict';
import { preroll, type PrerollDeps } from './preroll.js';
import type { SimuResult } from '../simuloop.js';

const prompts = { planSystem: 'PLAN-S', planUser: 'PLAN-U', implementUser: 'IMPL-U' };

function deps(over: Partial<PrerollDeps> = {}): PrerollDeps {
  const base: PrerollDeps = {
    taskId: 't1',
    sessionId: 's1',
    prompt: 'do the thing',
    cwd: '/tmp',
    depth: 0,
    options: {},
    settings: { duet_mode: false, simuloop: false, simuloop_rounds: 1, model_id: '' },
    minimalMode: false,
    requireThinking: true,
    difficultyHint: 0.5,
    maxTokens: 4096,
    signal: new AbortController().signal,
    chooseModelPair: async () => ({ thinkModel: 'think', outputModel: 'out' }),
    generateText: async () => '<implementation_prompt>do it</implementation_prompt>',
    runSimu: async () => ({ used: false } as SimuResult),
    recordSimuRound: () => {},
    simuBlock: () => 'SIMU-BLOCK',
    prompts,
    warn: () => {},
  };
  return { ...base, ...over };
}

test('duet off means nothing happens at all', async () => {
  const outcome = await preroll(deps());
  assert.deepEqual(outcome, { duetOutputModel: '', append: [], simuBlock: '' });
});

test('duet folds the plan and the implementation prompt into history, in that order', async () => {
  const outcome = await preroll(deps({ options: { duet_mode: '1' }, settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: '' } }));

  assert.equal(outcome.append.length, 2);
  assert.equal(outcome.append[0].role, 'assistant');
  assert.equal(outcome.append[1].role, 'user');
  assert.equal(outcome.append[1].content, 'IMPL-U');
  assert.equal(outcome.duetOutputModel, 'out');
});

test('a user-pinned model skips duet entirely: there is no pair to choose', async () => {
  let chosen = 0;
  const outcome = await preroll(deps({
    options: { duet_mode: '1', model_id: 'glm-5.3' },
    settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: '' },
    chooseModelPair: async () => { chosen += 1; return { thinkModel: 'a', outputModel: 'b' } },
  }));

  assert.equal(chosen, 0);
  assert.deepEqual(outcome.append, []);
});

test('a configured model also skips duet', async () => {
  let chosen = 0;
  const outcome = await preroll(deps({
    options: { duet_mode: '1' },
    settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: 'pinned' },
    chooseModelPair: async () => { chosen += 1; return { thinkModel: 'a', outputModel: 'b' } },
  }));
  assert.equal(chosen, 0);
  assert.equal(outcome.duetOutputModel, '');
});

test('a plan that returned no implementation prompt is refused, and the loop runs anyway', async () => {
  const warnings: string[] = [];
  const outcome = await preroll(deps({
    options: { duet_mode: '1' },
    settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: '' },
    generateText: async () => '   ',
    warn: (message) => { warnings.push(message) },
  }));

  assert.deepEqual(outcome.append, []);
  assert.equal(outcome.duetOutputModel, '');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /duet plan phase failed/);
});

test('a plan without the tag still folds when it has content', async () => {
  const outcome = await preroll(deps({
    options: { duet_mode: '1' },
    settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: '' },
    generateText: async () => 'just prose, no tag',
  }));
  assert.equal(outcome.append.length, 2);
});

test('an aborted signal rethrows instead of being swallowed as an enhancement failure', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    preroll(deps({
      options: { duet_mode: '1' },
      settings: { duet_mode: true, simuloop: false, simuloop_rounds: 1, model_id: '' },
      signal: controller.signal,
      chooseModelPair: async () => { throw new Error('aborted') },
    })),
    /aborted/,
  );
});

test('simuloop runs only at depth zero', async () => {
  let ran = 0;
  await preroll(deps({
    depth: 1,
    options: { simuloop: '1' },
    settings: { duet_mode: false, simuloop: true, simuloop_rounds: 1, model_id: '' },
    runSimu: async () => { ran += 1; return { used: true } as SimuResult },
  }));
  assert.equal(ran, 0, 'a sub-agent is already inside someone else\'s reasoning');
});

test('a used simuloop contributes its block', async () => {
  const outcome = await preroll(deps({
    options: { simuloop: '1' },
    settings: { duet_mode: false, simuloop: true, simuloop_rounds: 1, model_id: '' },
    runSimu: async () => ({ used: true }) as SimuResult,
  }));
  assert.equal(outcome.simuBlock, 'SIMU-BLOCK');
});

test('an unused simuloop contributes no block', async () => {
  const outcome = await preroll(deps({
    options: { simuloop: '1' },
    settings: { duet_mode: false, simuloop: true, simuloop_rounds: 1, model_id: '' },
    runSimu: async () => ({ used: false }) as SimuResult,
  }));
  assert.equal(outcome.simuBlock, '');
});

test('a simuloop failure warns and leaves the task as it would have been', async () => {
  const warnings: string[] = [];
  const outcome = await preroll(deps({
    options: { simuloop: '1' },
    settings: { duet_mode: false, simuloop: true, simuloop_rounds: 1, model_id: '' },
    runSimu: async () => { throw new Error('model offline') },
    warn: (message) => { warnings.push(message) },
  }));
  assert.equal(outcome.simuBlock, '');
  assert.match(warnings[0], /simuloop failed/);
});

test('both prerolls can run in one task', async () => {
  const outcome = await preroll(deps({
    options: { duet_mode: '1', simuloop: '1' },
    settings: { duet_mode: true, simuloop: true, simuloop_rounds: 2, model_id: '' },
    runSimu: async () => ({ used: true }) as SimuResult,
  }));
  assert.equal(outcome.append.length, 2);
  assert.equal(outcome.simuBlock, 'SIMU-BLOCK');
});
