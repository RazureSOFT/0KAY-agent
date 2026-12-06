// Exporting findings is three decisions dressed as formatting: the order the
// reader meets them in, the filenames a finding's own text chooses, and whether
// the citations in the document still hold.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { FindingRecord, RetestRecord } from './findings.js';
import type { EvidenceRecord } from '../runtime/records.js';
import {
  collectForExport, findingFilename, findingMarkdown, findingStatus, findingsBundle, findingsCsv,
  findingsMarkdown, findingTitle, orderForExport,
} from './findings_export.js';

function finding(over: Partial<FindingRecord> = {}): FindingRecord {
  return {
    id: 'fi_1',
    taskId: 'task_a',
    sessionId: 'sess',
    text: 'the login endpoint accepts an unauthenticated POST',
    vulnclass: 'auth-bypass',
    assets: ['api.example.com'],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function evidence(over: Partial<EvidenceRecord> = {}): EvidenceRecord {
  return {
    id: 'ev_1',
    findingId: 'fi_1',
    kind: 'observation',
    exchangeId: 'tx_1',
    at: 1,
    note: '',
    snapshot: { request: null, response: null },
    hash: 'abc',
    ...over,
  };
}

function retest(over: Partial<RetestRecord> = {}): RetestRecord {
  return {
    id: 'rt_1',
    findingId: 'fi_1',
    status: 'completed',
    createdAt: '2026-01-02T00:00:00.000Z',
    finishedAt: '2026-01-02T00:00:00.000Z',
    ...over,
  };
}

test('status comes from the most recent concluded retest, and only a concluded one', () => {
  assert.equal(findingStatus([]), 'untested');
  // A retest still running says nothing yet; treating it as a status would make
  // two exports a minute apart disagree.
  assert.equal(findingStatus([retest({ status: 'running', verdict: undefined })]), 'untested');
  assert.equal(findingStatus([retest({ verdict: 'reproduced' })]), 'reproduced');
  assert.equal(findingStatus([retest({ verdict: 'inconclusive' })]), 'inconclusive');
  assert.equal(findingStatus([retest({ verdict: 'fixed' })]), 'fixed');

  const older = retest({ id: 'rt_old', verdict: 'reproduced', finishedAt: '2026-01-01T00:00:00.000Z' });
  const newer = retest({ id: 'rt_new', verdict: 'fixed', finishedAt: '2026-03-01T00:00:00.000Z' });
  assert.equal(findingStatus([older, newer]), 'fixed', 'the latest conclusion wins regardless of argument order');
});

test('the order puts the weakest evidence where a reader will see it', () => {
  const rows = collectForExport({
    findings: [
      finding({ id: 'a_fixed' }),
      finding({ id: 'b_untested' }),
      finding({ id: 'c_inconclusive' }),
      finding({ id: 'd_reproduced' }),
    ],
    retests: [
      retest({ findingId: 'a_fixed', verdict: 'fixed' }),
      retest({ findingId: 'c_inconclusive', verdict: 'inconclusive' }),
      retest({ findingId: 'd_reproduced', verdict: 'reproduced' }),
    ],
  });
  assert.deepEqual(rows.map((row) => row.finding.id), ['d_reproduced', 'b_untested', 'c_inconclusive', 'a_fixed']);

  // Sorting twice must not shuffle anything: an export of unchanged data has to
  // be byte-identical, or two runs look like a change.
  assert.deepEqual(orderForExport(rows).map((row) => row.finding.id), rows.map((row) => row.finding.id));
});

test('a finding title is never empty and never a paragraph', () => {
  assert.equal(findingTitle(finding()), 'auth-bypass');
  assert.equal(findingTitle(finding({ vulnclass: undefined, text: 'a claim\nsecond line' })), 'a claim');
  assert.equal(findingTitle(finding({ vulnclass: '  ', text: '   ' })), 'untitled finding');
  assert.equal(findingTitle(finding({ vulnclass: undefined, text: 'x'.repeat(200) })).length, 80);
});

test('a filename cannot leave the directory it is written into', () => {
  const name = findingFilename(finding({ id: '../../etc/passwd', vulnclass: '../../etc/passwd' }));
  assert.equal(name.includes('/'), false, 'a separator must not survive');
  assert.equal(name.includes('..'), false, 'a parent reference must not survive');
  assert.equal(name.endsWith('.md'), true);

  // Han characters are kept: transliterating them produces names nobody can
  // match back to the finding.
  assert.equal(findingFilename(finding({ id: 'fi_9', vulnclass: 'SQL注入' })), 'SQL注入_fi_9.md');

  const long = findingFilename(finding({ id: 'fi_2', vulnclass: 'x'.repeat(400) }));
  assert.ok(long.length <= 124, `got ${long.length}`);
  assert.equal(findingFilename(finding({ id: '', vulnclass: '' })).endsWith('.md'), true);
});

test('a snapshot that no longer matches its hash is marked in the document', () => {
  const rows = collectForExport({
    findings: [finding()],
    evidence: [evidence({ id: 'ev_ok' }), evidence({ id: 'ev_broken' })],
    verify: (id) => id !== 'ev_broken',
  });
  assert.deepEqual(rows[0].brokenEvidence, ['ev_broken']);

  const document = findingMarkdown(rows[0], new Date('2026-02-01T00:00:00.000Z'));
  // Said before the citation list, so a reader who stops at the evidence block
  // still learns that one of them does not hold.
  assert.ok(document.indexOf('no longer match the hash') < document.indexOf('ev_ok'));
  assert.match(document, /ev_broken .*no longer matches its recorded hash/);
  assert.match(document, /generated: 2026-02-01/);

  const summary = findingsMarkdown(rows, new Date('2026-02-01T00:00:00.000Z'));
  assert.match(summary, /1 attached snapshot\(s\) no longer match/);
  // A finding with no verification hook is not accused of anything.
  const unchecked = collectForExport({ findings: [finding()], evidence: [evidence()] });
  assert.deepEqual(unchecked[0].brokenEvidence, []);
});

test('the summary reports counts and says so when nothing matched', () => {
  const empty = findingsMarkdown([], new Date('2026-02-01T00:00:00.000Z'));
  assert.match(empty, /_No findings matched\._/);
  assert.match(empty, /\| reproduced \| 0 \|/);

  const rows = collectForExport({
    findings: [finding({ id: 'fi_1' }), finding({ id: 'fi_2' })],
    retests: [retest({ findingId: 'fi_2', verdict: 'reproduced' })],
  });
  const summary = findingsMarkdown(rows, new Date('2026-02-01T00:00:00.000Z'));
  assert.match(summary, /\| reproduced \| 1 \|/);
  assert.match(summary, /\| untested \| 1 \|/);
  assert.match(summary, /Total: 2/);
});

test('the CSV is UTF-8 with a BOM, and quoting survives a comma, a quote and a newline', () => {
  const rows = collectForExport({
    findings: [finding({ text: 'says "hello", then leaves\r\nand a newline' })],
  });
  const csv = findingsCsv(rows);
  assert.equal(csv.startsWith('\uFEFF'), true, 'without the BOM a spreadsheet guesses the code page and mangles non-ASCII');
  assert.equal(csv.includes('\r\n'), true);

  // A newline inside a quoted field is legal CSV and must stay inside the
  // quotes, or the claim becomes two rows with the second one unlabelled.
  assert.ok(
    csv.includes('"says ""hello"", then leaves\r\nand a newline"'),
    'the embedded newline and the doubled quotes both have to be inside one quoted field',
  );

  // A plain field stays unquoted, and a comma alone does not add a row.
  const plain = findingsCsv(collectForExport({ findings: [finding({ text: 'no punctuation' })] }));
  assert.equal(plain.replace('\uFEFF', '').split('\r\n').filter(Boolean).length, 2);

  const comma = findingsCsv(collectForExport({ findings: [finding({ text: 'a, b' })] }));
  assert.match(comma, /"a, b"/);
  assert.equal(comma.replace('\uFEFF', '').split('\r\n').filter(Boolean).length, 2);

  // Non-ASCII survives untouched.
  const chinese = findingsCsv(collectForExport({ findings: [finding({ vulnclass: 'SQL注入' })] }));
  assert.match(chinese, /SQL注入/);
});

test('the bundle gives every finding its own file, and a name clash does not overwrite', () => {
  // Same class and, after sanitising, the same name; only the id differs, and
  // the ids here are also identical after sanitising.
  const rows = collectForExport({
    findings: [
      finding({ id: 'fi_1', vulnclass: 'same title' }),
      finding({ id: 'fi_1', vulnclass: 'same title' }),
    ],
  });
  const bundle = findingsBundle(rows, new Date('2026-02-01T00:00:00.000Z'));
  const names = bundle.files.map((file) => file.name);
  assert.equal(names.length, 2);
  assert.notEqual(names[0], names[1], 'a second file with the same name would silently replace the first');
  assert.equal(names[1].endsWith('_2.md'), true);
  assert.match(bundle.summary, /^# Findings/);
  assert.equal(bundle.csv.startsWith('\uFEFF'), true);
});
