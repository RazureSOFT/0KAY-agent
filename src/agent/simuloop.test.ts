import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEdits,
  checkConvergence,
  emptyState,
  isEmptyRound,
  parseRound,
  renderState,
  runSimuLoop,
  seedConstraints,
  statePromptBlock,
  STRONG,
  type SimuEdit,
  type SimuState,
} from './simuloop.js';

function edit(patch: Partial<SimuEdit>): SimuEdit {
  return { op: 'add', target: 'established', key: '', write_strength: 0.8, ...patch };
}

function stateWith(patch: Partial<SimuState>): SimuState {
  const base = emptyState('');
  return { ...base, ...patch, meta: { ...base.meta, ...(patch.meta || {}) } };
}

test('seedConstraints keeps stated requirements and drops prose', () => {
  const seeded = seedConstraints([
    'Build a short-link service.',
    '- must survive a million concurrent reads',
    'It would be interesting to think about caching',
    '不要使用单机数据库',
  ].join('\n'));
  assert.deepEqual(seeded, ['must survive a million concurrent reads', '不要使用单机数据库']);
});

test('seedConstraints caps the seed instead of copying the request', () => {
  const seeded = seedConstraints(Array.from({ length: 40 }, (_, i) => `- must handle case ${i}`).join('\n'));
  assert.equal(seeded.length, 8);
});

test('a weak edit becomes a note instead of a conclusion', () => {
  const result = applyEdits(emptyState(''), [edit({ key: 'use a KV store', write_strength: 0.1 })]);
  assert.equal(result.state.established.length, 0);
  assert.match(result.state.uncertainties.join(' '), /use a KV store/);
  assert.equal(result.applied, 1);
});

test('an edit below the strong line cannot replace an established claim', () => {
  const start = stateWith({ established: [{ claim: 'use Postgres', confidence: 0.9 }] });
  const result = applyEdits(start, [edit({
    op: 'set',
    key: 'use Postgres',
    value: { claim: 'use Postgres', confidence: 0.2 },
    write_strength: 0.5,
  })]);
  assert.equal(result.state.established[0].confidence, 0.9);
  assert.match(result.state.uncertainties.join(' '), /disagrees with established/);
});

test('a strong edit may replace it', () => {
  const start = stateWith({ established: [{ claim: 'use Postgres', confidence: 0.9 }] });
  const result = applyEdits(start, [edit({
    op: 'set',
    key: 'use Postgres',
    value: { claim: 'use Postgres', confidence: 0.4 },
    write_strength: 0.8,
  })]);
  assert.equal(result.state.established[0].confidence, 0.4);
});

test('confidence is capped by the strength that carried it', () => {
  const result = applyEdits(emptyState(''), [edit({
    key: 'shard by hash',
    value: { claim: 'shard by hash', confidence: 0.95 },
    write_strength: 0.5,
  })]);
  assert.equal(result.state.established[0].confidence, 0.5);
});

test('deleting needs the strong line', () => {
  const start = stateWith({ established: [{ claim: 'a', confidence: 0.8 }] });
  assert.equal(applyEdits(start, [edit({ op: 'remove', key: 'a', write_strength: 0.4 })]).state.established.length, 1);
  assert.equal(applyEdits(start, [edit({ op: 'remove', key: 'a', write_strength: STRONG })]).state.established.length, 0);
});

test('a hypothesis may be settled at any strength above weak', () => {
  const start = stateWith({ open_hypotheses: [{ hypothesis: 'ids collide', status: 'unresolved', priority: 'high' }] });
  const result = applyEdits(start, [edit({
    target: 'open_hypotheses',
    key: 'ids collide',
    value: { hypothesis: 'ids collide', status: 'refuted', priority: 'high' },
    write_strength: 0.35,
  })]);
  assert.equal(result.state.open_hypotheses[0].status, 'refuted');
});

test('an edit with no key is reported, not given a made-up target', () => {
  const result = applyEdits(emptyState(''), [edit({ key: '   ' })]);
  assert.equal(result.applied, 0);
  assert.match(result.rejected[0].reason, /no key/);
});

test('convergence stops on the round cap even with open work', () => {
  const state = stateWith({ open_hypotheses: [{ hypothesis: 'x', status: 'unresolved', priority: 'high' }] });
  assert.equal(checkConvergence(state, { emptyStreak: 0, hintStreak: 0, round: 4, maxRounds: 4 }).converged, true);
});

test('convergence stops when every hypothesis is settled', () => {
  const state = stateWith({
    established: [{ claim: 'a', confidence: 0.8 }],
    open_hypotheses: [{ hypothesis: 'x', status: 'confirmed', priority: 'high' }],
  });
  assert.equal(checkConvergence(state, { emptyStreak: 0, hintStreak: 0, round: 2, maxRounds: 4 }).converged, true);
});

test('an empty state is not converged', () => {
  assert.equal(checkConvergence(emptyState(''), { emptyStreak: 0, hintStreak: 0, round: 1, maxRounds: 4 }).converged, false);
});

test('parseRound reads a fenced object with edits and a hint', () => {
  const parsed = parseRound('```json\n{"edits":[{"op":"add","target":"established","key":"a","value":{"claim":"a","confidence":0.9},"write_strength":0.8}],"convergence_hint":"high"}\n```');
  assert.equal(parsed.edits.length, 1);
  assert.equal(parsed.convergence_hint, 'high');
});

test('parseRound reads a bare array', () => {
  assert.equal(parseRound('[{"op":"add","target":"uncertainties","key":"b","write_strength":0.1}]').edits.length, 1);
});

test('parseRound drops an unknown target instead of writing it through', () => {
  assert.equal(parseRound('[{"op":"add","target":"answer","key":"x","write_strength":0.9}]').edits.length, 0);
});

test('parseRound returns nothing for prose', () => {
  assert.equal(parseRound('I think we should use a KV store.').edits.length, 0);
});

test('the loop stops when two rounds produce nothing', async () => {
  let calls = 0;
  const result = await runSimuLoop('question', async () => {
    calls += 1;
    return '{"edits":[],"convergence_hint":"low"}';
  });
  assert.equal(calls, 2);
  assert.match(result.stopped, /no edits/);
});

test('the loop stops on the first round that settles everything', async () => {
  let calls = 0;
  const result = await runSimuLoop('question', async () => {
    calls += 1;
    return JSON.stringify({
      edits: [
        { op: 'add', target: 'established', key: 'use a KV store', value: { claim: 'use a KV store', confidence: 0.9 }, write_strength: 0.9 },
        { op: 'add', target: 'open_hypotheses', key: 'ids collide', value: { hypothesis: 'ids collide', status: 'confirmed', priority: 'high' }, write_strength: 0.8 },
      ],
      convergence_hint: 'medium',
    });
  });
  assert.equal(calls, 1);
  assert.equal(result.state.established.length, 1);
  assert.match(result.stopped, /hypothesis is settled/);
});

test('a failed model call leaves no state', async () => {
  const result = await runSimuLoop('question', async () => { throw new Error('upstream down'); });
  assert.equal(result.rounds.length, 0);
  assert.equal(result.stopped, 'model call failed');
  assert.equal(statePromptBlock(result), '');
});

test('a prose reply leaves no state', async () => {
  const result = await runSimuLoop('question', async () => 'Use a KV store, obviously.');
  assert.equal(result.state.established.length, 0);
  assert.equal(result.used, false);
});

test('the loop never exceeds the hard cap', async () => {
  let calls = 0;
  const result = await runSimuLoop('question', async () => {
    calls += 1;
    return JSON.stringify({
      edits: [{ op: 'add', target: 'uncertainties', key: `note ${calls}`, write_strength: 0.5 }],
      convergence_hint: 'low',
    });
  }, { maxRounds: 99 });
  assert.ok(calls <= 8, `expected at most 8 rounds, got ${calls}`);
  assert.match(result.stopped, /round cap/);
});

test('the prompt block marks open hypotheses and hides settled ones', () => {
  const result = {
    state: stateWith({
      constraints: ['million concurrent reads'],
      established: [{ claim: 'use a KV store', confidence: 0.8 }],
      open_hypotheses: [
        { hypothesis: 'ids collide', status: 'unresolved', priority: 'high' },
        { hypothesis: 'cold start hurts', status: 'refuted', priority: 'low' },
      ],
      rejected: ['single-node database'],
      meta: { round: 2, convergence_hint: 'high', stop_reason: 'two rounds with no edits' },
    }),
    rounds: [],
    stopped: 'two rounds with no edits',
    used: true,
  };
  const block = statePromptBlock(result);
  assert.match(block, /use a KV store/);
  assert.match(block, /ids collide/);
  assert.doesNotMatch(block, /cold start hurts/);
  assert.match(block, /single-node database/);
  assert.match(block, /million concurrent reads/);
});

test('a refused edit still counts as the model having said something', () => {
  assert.equal(isEmptyRound(applyEdits(emptyState(''), [edit({ key: '' })])), false);
});

test('renderState puts established before open hypotheses', () => {
  const text = renderState(stateWith({
    established: [{ claim: 'a', confidence: 0.7 }],
    open_hypotheses: [{ hypothesis: 'b', status: 'unresolved', priority: 'high' }],
  }));
  assert.ok(text.indexOf('established') < text.indexOf('open hypotheses'));
});
