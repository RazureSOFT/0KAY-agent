// Which notices a channel is willing to take.
//
// A channel filter is a decision the operator made once, so it is applied by
// the engine on the way in rather than passed by whoever is sending. A filter
// the caller supplies per call is not a filter — it is an argument, and an
// argument can be argued with.
//
// The failure semantics are the whole point of this file, and they run in two
// directions that look contradictory until you separate the two questions:
//
//   * **Uncertain configuration resolves toward delivery.** A filter that does
//     not parse, or a field that does not coerce, becomes "no filter" — the
//     notice goes out. A channel that looks configured and delivers nothing is
//     the worst failure a notification system can have, because nobody finds
//     out. Silence is not a conservative default here; it is a hidden outage.
//
//   * **Uncertain content resolves toward the gate.** A notice whose level the
//     filter cannot rank does not pass a level gate. The operator asked for
//     "warn and above"; something with no recognised level is not known to be
//     warn and above, so it is not what they asked for.
//
// The difference is whose uncertainty it is. A broken filter is the operator's
// own configuration going wrong, and the safe reading of "I cannot tell what
// you meant" is "send it and let them see". An unrankable notice is content the
// filter cannot evaluate, and the safe reading is "it does not meet a criterion
// you set". Getting these backwards produces either a hidden outage or a
// firehose.

/** Ordered so a minimum means something. Unknown levels rank 0. */
const LEVEL_RANK: Record<string, number> = { info: 1, warn: 2, error: 3 };

export function levelRank(level: string): number {
  return LEVEL_RANK[String(level || '').trim().toLowerCase()] || 0;
}

/**
 * Does `level` reach `min`?
 *
 * An empty `min` is no gate. An unrecognised `min` is also no gate: the gate is
 * unreadable, so the safe reading is that it was never set. An unrecognised
 * `level` ranks 0 and therefore fails any real gate.
 */
export function levelAtLeast(level: string, min: string): boolean {
  const floor = String(min || '').trim();
  if (!floor) return true;
  return levelRank(level) >= levelRank(floor);
}

/** The fields a filter can match on. Everything but `level` is optional. */
export interface FilterableNotice {
  level: string;
  taskId?: string;
  vulnclass?: string;
  assets?: string[];
}

/**
 * A channel's filter. Every field is optional, and an absent field means "no
 * constraint" — which is also what a field that failed to parse becomes.
 */
export interface NoticeFilter {
  /** `info` / `warn` / `error`. Empty or unrecognised means no gate. */
  minLevel: string;
  /** Empty means every task; non-empty requires the notice to name one of them. */
  taskIds: string[];
  /** Empty means every asset; non-empty requires an intersection. */
  assets: string[];
  /** Case-insensitive substrings of the vulnerability class. Empty means all. */
  vulnclassInclude: string[];
  /** Any match excludes, and exclusion beats inclusion. */
  vulnclassExclude: string[];
}

export const EMPTY_FILTER: NoticeFilter = Object.freeze({
  minLevel: '',
  taskIds: [],
  assets: [],
  vulnclassInclude: [],
  vulnclassExclude: [],
});

function strings(value: unknown): string[] {
  if (typeof value === 'string') {
    const one = value.trim();
    return one ? [one] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? '').trim()).filter(Boolean);
}

function pick(raw: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null) return raw[key];
  }
  return undefined;
}

/**
 * Read a stored filter. Never throws, and never fails closed.
 *
 * Accepts either the parsed object or the JSON text of one, because the two
 * callers differ: the tool takes a string from the model, settings take an
 * object.
 *
 * Coercion is per field rather than all-or-nothing. A single bad field drops
 * that field and keeps the rest, so a typo in `task_ids` does not also throw
 * away the level gate the operator did write correctly. Each dropped field
 * widens the filter, which is the direction that cannot hide a notice.
 */
export function parseFilter(raw: unknown): NoticeFilter {
  let source: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ...EMPTY_FILTER };
    try { source = JSON.parse(text); } catch { return { ...EMPTY_FILTER }; }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { ...EMPTY_FILTER };
  const record = source as Record<string, unknown>;
  return {
    minLevel: String(pick(record, 'min_level', 'minLevel') ?? '').trim().toLowerCase(),
    taskIds: strings(pick(record, 'task_ids', 'taskIds')),
    assets: strings(pick(record, 'assets', 'asset_ids', 'assetIds')),
    vulnclassInclude: strings(pick(record, 'vulnclass_include', 'vulnclassInclude')),
    vulnclassExclude: strings(pick(record, 'vulnclass_exclude', 'vulnclassExclude')),
  };
}

/**
 * Check a filter on the way in, where the operator is still present to be told.
 *
 * This exists for one case. `min_level` with a typo does not fail — it degrades
 * to "no gate", so the channel keeps working and quietly becomes a firehose.
 * The operator believes they are grading by severity and is in fact forwarding
 * everything, and nothing anywhere says otherwise. That is worth refusing at
 * the point of configuration, where saying so costs nothing.
 *
 * Only the write path validates. Reading stays tolerant, so a value that is
 * already stored badly cannot make the channel unreadable.
 */
export function validateFilter(filter: NoticeFilter): string | null {
  const min = filter.minLevel;
  if (min && !LEVEL_RANK[min]) {
    return `min_level ${JSON.stringify(min)} is not a level; use info, warn or error, or leave it empty for no gate`;
  }
  return null;
}

function containsAnyFold(haystack: string, needles: string[]): boolean {
  const text = String(haystack || '').toLowerCase();
  return needles.some((needle) => {
    const key = needle.trim().toLowerCase();
    return !!key && text.includes(key);
  });
}

/**
 * Would this channel take this notice?
 *
 * Never throws, and an internal surprise means "yes": the caller is deciding
 * whether to stay silent, so anything unreadable has to resolve toward speaking.
 *
 * Order: level gate, then task scope, then asset scope, then vulnerability
 * class. Exclusions are checked before inclusions, because someone who wrote
 * both for the same class meant to exclude it.
 */
export function matchesFilter(filter: NoticeFilter | undefined | null, notice: FilterableNotice): boolean {
  if (!filter) return true;
  try {
    if (!levelAtLeast(notice.level, filter.minLevel)) return false;
    const taskId = String(notice.taskId || '');
    if (filter.taskIds.length && !filter.taskIds.includes(taskId)) return false;
    if (filter.assets.length) {
      const owned = Array.isArray(notice.assets) ? notice.assets.map(String) : [];
      if (!owned.some((asset) => filter.assets.includes(asset))) return false;
    }
    const vulnclass = String(notice.vulnclass || '');
    if (filter.vulnclassExclude.length && containsAnyFold(vulnclass, filter.vulnclassExclude)) return false;
    if (filter.vulnclassInclude.length && !containsAnyFold(vulnclass, filter.vulnclassInclude)) return false;
    return true;
  } catch {
    return true;
  }
}

/** For the tool's own output: what this channel currently accepts. */
export function describeFilter(filter: NoticeFilter): Record<string, unknown> {
  return {
    min_level: filter.minLevel || null,
    task_ids: filter.taskIds,
    assets: filter.assets,
    vulnclass_include: filter.vulnclassInclude,
    vulnclass_exclude: filter.vulnclassExclude,
    unrestricted: !filter.minLevel && !filter.taskIds.length && !filter.assets.length
      && !filter.vulnclassInclude.length && !filter.vulnclassExclude.length,
  };
}
