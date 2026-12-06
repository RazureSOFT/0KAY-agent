// The two directions of uncertainty, and which way each has to resolve.
//
// These tests exist because both failure modes look fine from the outside: a
// filter that silently sends everything and a filter that silently sends
// nothing both leave a channel that reports no errors.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EMPTY_FILTER, describeFilter, levelAtLeast, levelRank, matchesFilter, parseFilter, validateFilter,
} from './filter.js';
import { Notifier } from './policy.js';

test('a filter that does not parse becomes no filter, not an empty channel', () => {
  for (const raw of ['not json at all', '{', '[1,2,3]', 'null', '', null, undefined, 42]) {
    const filter = parseFilter(raw);
    assert.deepEqual(filter, EMPTY_FILTER, `${JSON.stringify(raw)} should degrade to no filter`);
    assert.equal(matchesFilter(filter, { level: 'info' }), true, 'a broken filter must not silence the channel');
  }
});

test('a field that will not coerce is dropped and the rest of the filter survives', () => {
  // task_ids is a number, which cannot be a task id. Dropping only that field
  // keeps the level gate the operator did write correctly, so the filter still
  // does most of what it was asked to do.
  const filter = parseFilter({ min_level: 'warn', task_ids: 7, vulnclass_exclude: ['info'] });
  assert.equal(filter.minLevel, 'warn');
  assert.deepEqual(filter.taskIds, []);
  assert.deepEqual(filter.vulnclassExclude, ['info']);
  assert.equal(matchesFilter(filter, { level: 'info', vulnclass: 'xss' }), false, 'the level gate still holds');
  assert.equal(matchesFilter(filter, { level: 'warn', taskid: 't1' } as any), true);
});

test('a misspelled level gate passes everything, and is refused where it is written', () => {
  const filter = parseFilter({ min_level: 'hgih' });
  // The degradation itself is the safe direction — nothing is hidden — but the
  // operator now believes they are grading by severity and is not.
  assert.equal(levelRank('hgih'), 0);
  assert.equal(levelAtLeast('info', 'hgih'), true, 'an unreadable floor is no floor');
  assert.match(String(validateFilter(filter)), /not a level/);
  assert.equal(validateFilter(parseFilter({ min_level: 'warn' })), null);
  assert.equal(validateFilter(parseFilter({})), null, 'no gate is a valid gate');
});

test('the level gate orders info < warn < error', () => {
  assert.equal(levelRank('info') < levelRank('warn'), true);
  assert.equal(levelRank('warn') < levelRank('error'), true);
  assert.equal(levelAtLeast('warn', 'warn'), true);
  assert.equal(levelAtLeast('info', 'warn'), false);
  assert.equal(levelAtLeast('error', 'warn'), true);
  assert.equal(levelAtLeast('warn', ''), true, 'no floor takes everything');
});

test('a level the filter cannot rank does not pass a real gate', () => {
  // This is the other direction: the operator asked for warn and above, and
  // something with no recognised level is not known to be warn and above.
  const gated = parseFilter({ min_level: 'warn' });
  assert.equal(matchesFilter(gated, { level: 'trace' }), false);
  assert.equal(matchesFilter(parseFilter({}), { level: 'trace' }), true, 'with no gate there is nothing to fail');
});

test('task and asset scope intersect rather than require containment', () => {
  const byTask = parseFilter({ task_ids: ['a', 'b'] });
  assert.equal(matchesFilter(byTask, { level: 'info', taskId: 'b' }), true);
  assert.equal(matchesFilter(byTask, { level: 'info', taskId: 'c' }), false);
  assert.equal(matchesFilter(byTask, { level: 'info' }), false, 'a notice with no task cannot satisfy a task scope');

  const byAsset = parseFilter({ assets: ['api.example.com'] });
  assert.equal(matchesFilter(byAsset, { level: 'info', assets: ['www.example.com', 'api.example.com'] }), true);
  assert.equal(matchesFilter(byAsset, { level: 'info', assets: ['www.example.com'] }), false);
  assert.equal(matchesFilter(byAsset, { level: 'info', assets: [] }), false, 'no assets cannot satisfy an asset scope');

  // Both scopes at once means both have to hold, not either.
  const both = parseFilter({ task_ids: ['b'], assets: ['api.example.com'] });
  assert.equal(matchesFilter(both, { level: 'info', taskId: 'b', assets: ['api.example.com'] }), true);
  assert.equal(matchesFilter(both, { level: 'info', taskId: 'b' }), false);
  assert.equal(matchesFilter(both, { level: 'info', assets: ['api.example.com'] }), false);
});

test('vulnclass keywords are case-insensitive substrings, and exclusion wins', () => {
  const excluded = parseFilter({ vulnclass_exclude: ['inject'] });
  assert.equal(matchesFilter(excluded, { level: 'info', vulnclass: 'SQL-Injection' }), false);
  assert.equal(matchesFilter(excluded, { level: 'info', vulnclass: 'XSS' }), true);

  const both = parseFilter({ vulnclass_include: ['sql'], vulnclass_exclude: ['blind'] });
  assert.equal(matchesFilter(both, { level: 'info', vulnclass: 'SQL Injection' }), true);
  assert.equal(matchesFilter(both, { level: 'info', vulnclass: 'Blind SQL Injection' }), false, 'exclusion beats inclusion');
  assert.equal(matchesFilter(both, { level: 'info', vulnclass: 'XSS' }), false, 'an include list excludes everything else');

  // An empty keyword would match every string, so it is not a keyword.
  assert.equal(matchesFilter(parseFilter({ vulnclass_include: ['  '] }), { level: 'info' }), true);
});

test('a filtered notice is recorded as filtered, and is neither sent nor failed', async () => {
  const notices = new Notifier();
  assert.equal(notices.setFilter('webhook', { min_level: 'warn' }), null);
  let sent = 0;
  const deliver = async () => { sent += 1 };

  const quiet = await notices.send({ level: 'info', title: 'scan started', channel: 'webhook' }, deliver);
  assert.equal(quiet.filtered, true);
  assert.equal(quiet.delivered, false);
  assert.equal(sent, 0);
  assert.match(String(quiet.error), /channel filter/);

  const loud = await notices.send({ level: 'error', title: 'critical found', channel: 'webhook' }, deliver);
  assert.equal(loud.delivered, true);
  assert.equal(sent, 1);

  const stats = notices.stats();
  assert.equal(stats.filtered, 1);
  assert.equal(stats.delivered, 1);
  assert.equal(stats.failed, 0, 'a filtered notice is not a delivery failure');
});

test('a filtered notice does not consume the deduplication slot', async () => {
  const notices = new Notifier();
  let sent = 0;
  const deliver = async () => { sent += 1 };

  // Same title and body both times, so only the filter stands between the first
  // send and the second being read as a duplicate.
  assert.equal(notices.setFilter('webhook', { min_level: 'warn' }), null);
  const dropped = await notices.send({ level: 'info', title: 'same', body: 'same', channel: 'webhook' }, deliver);
  assert.equal(dropped.filtered, true);

  assert.equal(notices.setFilter('webhook', {}), null, 'an empty filter clears it');
  const delivered = await notices.send({ level: 'info', title: 'same', body: 'same', channel: 'webhook' }, deliver);
  assert.equal(delivered.delivered, true, 'the filtered send must not have claimed the deduplication slot');
  assert.equal(sent, 1);
});

test('the filter is per channel, and clearing it is a valid write', async () => {
  const notices = new Notifier();
  assert.equal(notices.setFilter('dingtalk', { min_level: 'error' }), null);
  let sent = 0;
  const deliver = async () => { sent += 1 };

  await notices.send({ level: 'info', title: 'a', channel: 'dingtalk' }, deliver);
  await notices.send({ level: 'info', title: 'b', channel: 'log' }, deliver);
  assert.equal(sent, 1, 'the log channel has no filter');

  assert.equal(notices.setFilter('dingtalk', {}), null);
  await notices.send({ level: 'info', title: 'c', channel: 'dingtalk' }, deliver);
  assert.equal(sent, 2);
});

test('a refused filter is not stored, so the channel keeps its previous one', async () => {
  const notices = new Notifier();
  assert.equal(notices.setFilter('feishu', { min_level: 'warn' }), null);
  const problem = notices.setFilter('feishu', { min_level: 'severe' });
  assert.match(String(problem), /not a level/);
  assert.equal(notices.filterFor('feishu').minLevel, 'warn', 'the bad write changed nothing');
});

test('describeFilter says plainly whether the channel is unrestricted', () => {
  assert.equal(describeFilter(parseFilter({})).unrestricted, true);
  const scoped = describeFilter(parseFilter({ min_level: 'warn' }));
  assert.equal(scoped.unrestricted, false);
  assert.equal(scoped.min_level, 'warn');
  assert.equal(describeFilter(parseFilter({})).min_level, null);
});
