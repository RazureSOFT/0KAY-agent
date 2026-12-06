// Findings, rendered for someone who is not looking at this screen.
//
// The report tool already produces a Markdown deliverable for one assessment.
// This is the other direction: a set of findings across assessments, handed to
// a person as files — one summary, one row per finding in a spreadsheet, one
// document per finding.
//
// Three things here are not formatting, and each has a way of going wrong:
//
//   * **Order.** A report is read top-down by whoever has to act, so the order
//     is a claim about what matters. There is no severity field in this model,
//     so the closest honest proxy is how far each finding has been challenged:
//     reproduced first, then never retested, then retested without a
//     conclusion, then fixed. Putting unretested findings above ambiguous ones
//     is deliberate — a claim nobody has tested is the weakest evidence in the
//     set, and a report that buries it is hiding its own gaps.
//
//   * **Filenames.** One file per finding means a finding's own text chooses a
//     path component. Anything that can walk out of the directory, collide with
//     another name, or exceed the filesystem's limit has to be removed before
//     the name is used, not after the write fails.
//
//   * **Whether the citations still hold.** A finding is a claim with evidence
//     attached, and evidence is only worth citing if it still hashes to what it
//     hashed when it was recorded. An export that lists a citation without
//     checking it is repeating a claim it did not verify, so a broken snapshot
//     is marked in the document rather than left to look fine.

import { basename } from 'node:path';

import type { FindingRecord, RetestRecord } from './findings.js';
import type { EvidenceRecord } from '../runtime/records.js';

/** How far a finding has been challenged, which is what the ordering is based on. */
export type ExportStatus = 'reproduced' | 'untested' | 'inconclusive' | 'fixed';

/** Lower sorts first. Reproduced is known-bad; fixed is known-good. */
const STATUS_RANK: Record<ExportStatus, number> = {
  reproduced: 0,
  untested: 1,
  inconclusive: 2,
  fixed: 3,
};

export interface ExportRow {
  finding: FindingRecord;
  evidence: EvidenceRecord[];
  retests: RetestRecord[];
  /** Evidence ids whose snapshot no longer matches the hash recorded with it. */
  brokenEvidence: string[];
  status: ExportStatus;
}

/**
 * The status a finding reports, from its most recent concluded retest.
 *
 * Only a concluded retest counts: a retest still running says nothing yet, and
 * treating "in progress" as a status would make the export disagree with itself
 * between two runs a minute apart.
 */
export function findingStatus(retests: RetestRecord[]): ExportStatus {
  const concluded = (retests || [])
    .filter((retest) => retest.verdict)
    .sort((a, b) => stamp(b) - stamp(a));
  const latest = concluded[0];
  if (!latest) return 'untested';
  if (latest.verdict === 'reproduced') return 'reproduced';
  if (latest.verdict === 'fixed') return 'fixed';
  return 'inconclusive';
}

function stamp(retest: RetestRecord): number {
  const when = Date.parse(String(retest.finishedAt || retest.createdAt || ''));
  return Number.isFinite(when) ? when : 0;
}

/** Title: the named class, else the claim, else a placeholder — never empty. */
export function findingTitle(finding: FindingRecord): string {
  const vulnclass = String(finding?.vulnclass || '').trim();
  if (vulnclass) return vulnclass;
  const text = String(finding?.text || '').trim().split('\n')[0].trim();
  if (!text) return 'untitled finding';
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/**
 * A filename that cannot leave the directory it is written into.
 *
 * Letters (including Han), digits, dot, dash and underscore survive; every
 * other run of characters collapses to one underscore. `basename` afterwards is
 * belt and braces: even if the pattern were wrong, a name with a separator in
 * it cannot become a path.
 */
export function findingFilename(finding: FindingRecord): string {
  const title = findingTitle(finding);
  const raw = `${title}_${finding.id}`;
  // `..` never has a legitimate reason to appear in a name, and once separators
  // are gone it is only confusing; collapsing it costs nothing.
  let name = raw
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[._]+|[._]+$/g, '');
  name = basename(name).slice(0, 120);
  if (!name) name = `finding_${String(finding?.id || 'unknown').replace(/[^\p{L}\p{N}._-]+/gu, '_')}`;
  return `${name}.md`;
}

/**
 * Order for reading: reproduced, untested, inconclusive, fixed; newest first
 * inside a status. Stable, so two exports of unchanged data are identical.
 */
export function orderForExport(rows: ExportRow[]): ExportRow[] {
  return rows.slice().sort((a, b) => {
    const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
    if (rank !== 0) return rank;
    const at = Date.parse(String(b.finding.createdAt || '')) - Date.parse(String(a.finding.createdAt || ''));
    if (Number.isFinite(at) && at !== 0) return at;
    return String(a.finding.id).localeCompare(String(b.finding.id));
  });
}

/**
 * Gather what the export needs, checking every citation as it goes.
 *
 * `verify` is injected rather than reaching into the evidence store so this
 * module stays a pure function of its inputs, and so a caller that has no store
 * (a test, a re-import) can still render a document.
 */
export function collectForExport(input: {
  findings: FindingRecord[];
  evidence?: EvidenceRecord[];
  retests?: RetestRecord[];
  verify?: (evidenceId: string) => boolean;
}): ExportRow[] {
  const evidence = input.evidence || [];
  const retests = input.retests || [];
  const rows = (input.findings || []).map((finding) => {
    const owned = evidence.filter((row) => row.findingId === finding.id);
    return {
      finding,
      evidence: owned,
      retests: retests.filter((row) => row.findingId === finding.id),
      brokenEvidence: input.verify
        ? owned.filter((row) => !input.verify!(row.id)).map((row) => row.id)
        : [],
      status: findingStatus(retests.filter((row) => row.findingId === finding.id)),
    };
  });
  return orderForExport(rows);
}

function countBy(rows: ExportRow[], status: ExportStatus): number {
  return rows.filter((row) => row.status === status).length;
}

function retestLines(retests: RetestRecord[]): string[] {
  const lines: string[] = [];
  for (const retest of retests.slice().sort((a, b) => stamp(b) - stamp(a))) {
    const when = retest.finishedAt || retest.createdAt || '';
    const verdict = retest.verdict || retest.status;
    lines.push(`- ${verdict}${when ? ` (${when})` : ''}${retest.id ? ` · ${retest.id}` : ''}`);
    if (retest.summary) lines.push(`  ${retest.summary.replace(/\n/g, '\n  ')}`);
  }
  return lines;
}

function evidenceLines(row: ExportRow): string[] {
  if (!row.evidence.length) return ['- no evidence snapshot is attached'];
  return row.evidence.map((record) => {
    const broken = row.brokenEvidence.includes(record.id);
    const where = record.exchangeId ? ` · exchange ${record.exchangeId}` : '';
    const state = broken ? ' — **the snapshot no longer matches its recorded hash**' : '';
    return `- ${record.id} (${record.kind})${where}${state}`;
  });
}

/** One document per finding, for the "a finding is a file" pack. */
export function findingMarkdown(row: ExportRow, generatedAt: Date = new Date()): string {
  const { finding } = row;
  const lines: string[] = [`# ${findingTitle(finding)}`, ''];
  lines.push(`- id: ${finding.id}`);
  lines.push(`- status: ${row.status}`);
  if (finding.vulnclass) lines.push(`- class: ${finding.vulnclass}`);
  if (finding.assets?.length) lines.push(`- assets: ${finding.assets.join(', ')}`);
  if (finding.taskId) lines.push(`- assessment: ${finding.taskId}`);
  lines.push(`- found: ${finding.createdAt}`);
  lines.push(`- generated: ${generatedAt.toISOString()}`);
  lines.push('', '## Claim', '', finding.text, '');
  if (row.brokenEvidence.length) {
    // Said before the evidence list rather than after it: a reader who stops at
    // the citations must still know some of them do not hold.
    lines.push(`> ${row.brokenEvidence.length} attached snapshot(s) no longer match the hash recorded with them (${row.brokenEvidence.join(', ')}). The claims below are not verified by this document.`, '');
  }
  lines.push('## Evidence', '', ...evidenceLines(row), '');
  if (row.retests.length) lines.push('## Retests', '', ...retestLines(row.retests), '');
  return `${lines.join('\n').trimEnd()}\n`;
}

/** The set as one document, which is what most readers actually open. */
export function findingsMarkdown(rows: ExportRow[], generatedAt: Date = new Date()): string {
  const lines: string[] = [
    '# Findings',
    '',
    `Generated: ${generatedAt.toISOString()}`,
    `Total: ${rows.length}`,
    '',
    '## Summary',
    '',
    '| status | count |',
    '| --- | --- |',
    `| reproduced | ${countBy(rows, 'reproduced')} |`,
    `| untested | ${countBy(rows, 'untested')} |`,
    `| inconclusive | ${countBy(rows, 'inconclusive')} |`,
    `| fixed | ${countBy(rows, 'fixed')} |`,
    '',
  ];
  if (!rows.length) {
    lines.push('_No findings matched._');
    return `${lines.join('\n')}\n`;
  }
  const broken = rows.reduce((total, row) => total + row.brokenEvidence.length, 0);
  if (broken) lines.push(`> ${broken} attached snapshot(s) no longer match their recorded hash; those findings are marked below.`, '');
  rows.forEach((row, index) => {
    lines.push(`### ${index + 1}. [${row.status}] ${findingTitle(row.finding)}`, '');
    lines.push(`- id: ${row.finding.id}`);
    if (row.finding.vulnclass) lines.push(`- class: ${row.finding.vulnclass}`);
    if (row.finding.assets?.length) lines.push(`- assets: ${row.finding.assets.join(', ')}`);
    if (row.finding.taskId) lines.push(`- assessment: ${row.finding.taskId}`);
    lines.push(`- found: ${row.finding.createdAt}`, '');
    lines.push(row.finding.text, '');
    if (row.evidence.length || row.brokenEvidence.length) lines.push(...evidenceLines(row), '');
    if (row.retests.length) lines.push(...retestLines(row.retests), '');
    lines.push('---', '');
  });
  return `${lines.join('\n').trimEnd()}\n`;
}

/** One CSV field. Quoted when it has to be, with its own quotes doubled. */
function field(value: unknown): string {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/**
 * The set as CSV, with a UTF-8 BOM.
 *
 * The BOM is the whole reason this is not just `join(',')`: without it Excel
 * reads the file as the system code page and every non-ASCII character becomes
 * mojibake, which looks like the export is broken rather than like the
 * spreadsheet guessed an encoding.
 */
export function findingsCsv(rows: ExportRow[]): string {
  const header = [
    'id', 'title', 'class', 'assets', 'status', 'evidence', 'broken_evidence',
    'retests', 'assessment', 'found', 'claim',
  ];
  const lines = [header.join(',')];
  for (const row of rows) {
    lines.push([
      row.finding.id,
      findingTitle(row.finding),
      row.finding.vulnclass || '',
      (row.finding.assets || []).join(' '),
      row.status,
      row.evidence.length,
      row.brokenEvidence.length,
      row.retests.length,
      row.finding.taskId || '',
      row.finding.createdAt || '',
      row.finding.text,
    ].map(field).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

/** Every file the bundle contains, as name → content. Written by the caller. */
export function findingsBundle(rows: ExportRow[], generatedAt: Date = new Date()): {
  summary: string;
  csv: string;
  files: Array<{ name: string; content: string }>;
} {
  const used = new Set<string>();
  const files = rows.map((row) => {
    // Two findings can share a title and, after sanitising, a name. A duplicate
    // name would silently overwrite the first file, so the second gets a
    // suffix rather than replacing it.
    let name = findingFilename(row.finding);
    if (used.has(name)) {
      const stem = name.replace(/\.md$/, '');
      let n = 2;
      while (used.has(`${stem}_${n}.md`)) n += 1;
      name = `${stem}_${n}.md`;
    }
    used.add(name);
    return { name, content: findingMarkdown(row, generatedAt) };
  });
  return { summary: findingsMarkdown(rows, generatedAt), csv: findingsCsv(rows), files };
}
