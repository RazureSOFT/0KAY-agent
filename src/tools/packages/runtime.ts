/**
 * The assessment runtime as tools: recorded traffic, evidence, interception
 * rules, notices, model failover, side questions, enrichment and reports.
 *
 * State is per session and lives outside the model. Every tool takes an
 * `action` and returns data; nothing here writes into the conversation, which
 * is what keeps a long assessment from growing its own context.
 */
import * as path from 'node:path';
import { Tool } from '../types.js';
import type { ToolContext, ToolResult, LlmCaller } from '../types.js';
import { success, failure, egressOrDirect } from '../helpers.js';
import { ensureDataDir } from '../deps.js';
import { TrafficStore, EvidenceStore } from '../../analysis/runtime/records.js';
import { EvidenceBlobStore } from '../../analysis/runtime/evidence_store.js';
import { exportTraffic, importTraffic } from '../../analysis/runtime/archive.js';
import type { TrafficExchange } from '../../analysis/runtime/records.js';
import { RecordingProxy } from '../../analysis/runtime/proxy.js';
import { RuleSet, Notifier } from '../../analysis/runtime/policy.js';
import { LlmPool, SideQuestionBus } from '../../analysis/runtime/llm.js';
import { enrichAsset, buildReport } from '../../analysis/runtime/report.js';
import { Enricher } from '../../analysis/runtime/enrich.js';
import { buildDelivery, needsUrl, parseReply, type ChannelKind } from '../../analysis/runtime/channels.js';
import { describeFilter, type NoticeFilter } from '../../analysis/runtime/filter.js';
import type { Observation, ReportFinding } from '../../analysis/runtime/report.js';
import type { InterceptAction, RuleMatch, Notice } from '../../analysis/runtime/policy.js';

interface RuntimeState {
  traffic: TrafficStore;
  evidence: EvidenceStore;
  rules: RuleSet;
  notices: Notifier;
  pool: LlmPool;
  questions: SideQuestionBus;
  enriched: Map<string, ReturnType<typeof enrichAsset>>;
  /**
   * The raw observations behind `enriched`, per asset key.
   *
   * Kept because `enrichAsset` is a fold: the folded result cannot be unfolded
   * back into observations, so a second probe (DNS then HTTP) would otherwise
   * have to re-derive what the first one saw. Observations are small, and this
   * is what makes "merge, do not replace" possible at all.
   */
  observed: Map<string, Observation[]>;
  /** Engine-side probes for assets that entered the graph. Lazily built. */
  enricher?: Enricher;
  trafficFile?: string;
  providersBound: boolean;
  proxy?: RecordingProxy;
}

const states = new Map<string, RuntimeState>();

export function resetRuntime(key?: string): void {
  if (key) states.delete(key);
  else states.clear();
}

function stateKey(context: ToolContext): string {
  return context.sessionId || context.taskId || 'default';
}

/**
 * Where this session's evidence bodies live.
 *
 * Under the workspace's own `.0kay-agent/` directory, next to the architecture
 * map and the code index, so one place holds everything the agent persists. The
 * key is sanitised because it comes from a session or task id: a separator in it
 * would move the directory, and `..` would move it further than that.
 */
function evidenceDirFor(context: ToolContext): string {
  const key = stateKey(context).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+$/, 'default');
  return path.join(context.cwd || process.cwd(), '.0kay-agent', 'evidence', key);
}

function getState(context: ToolContext): RuntimeState {
  const key = stateKey(context);
  let state = states.get(key);
  if (!state) {
    state = {
      traffic: new TrafficStore(),
      // Evidence is the one part of this state that is written to disk as it is
      // created: a finding cites it, and a citation that only lives in the
      // process that made it is gone after a restart or a ledger prune. The index
      // beside the bodies is what makes the reload know which finding they
      // belong to — durable bytes with a volatile index is not durability.
      evidence: new EvidenceStore(
        Date.now,
        new EvidenceBlobStore(evidenceDirFor(context)),
        path.join(evidenceDirFor(context), 'index.json'),
      ),
      rules: new RuleSet(),
      notices: new Notifier(),
      pool: new LlmPool(),
      questions: new SideQuestionBus(),
      enriched: new Map(),
      observed: new Map(),
      providersBound: false,
    };
    states.set(key, state);
  }
  return state;
}

/**
 * The session's enrichment engine, built on first use.
 *
 * Gated by the same rules as the model's own requests: an intercept rule that
 * says "never touch this host" has to bind the engine too, or the engine is a
 * way around the rule. The gate reads the live rule set on every probe rather
 * than capturing it, because rules are added while an assessment runs.
 */
export function enricherFor(context: ToolContext): Enricher {
  const state = getState(context);
  if (!state.enricher) {
    state.enricher = new Enricher({
      // `OKAY_ENRICH=off` is the whole-suite switch: a test that inserts assets
      // must not open sockets, and a future test that forgets is covered by this
      // rather than by remembering.
      disabled: (process.env.OKAY_ENRICH || '').trim().toLowerCase() === 'off',
      gate: (url) => {
        const decision = interceptFor(context, { method: 'GET', url });
        // Only an explicit block refuses. The `prompt` verdict means "a human
        // should decide", and there is no human to ask from a background probe —
        // so the probe proceeds, which is what the model's own request would do
        // with approval granted. Refusing here instead would make enrichment
        // silently skip every host no rule mentions, which is all of them.
        return decision.verdict === 'block'
          ? { allow: false, reason: `${decision.ruleId || 'a rule'}: ${decision.note}` }
          : { allow: true };
      },
    });
  }
  return state.enricher;
}

/**
 * Add observations for one asset and refold its summary.
 *
 * Append-and-refold rather than mutate the summary, because the summary is a
 * view: a second probe that only learned the title must not erase the address
 * the first one found. Duplicates are dropped so a host probed twice does not
 * grow the list it is folded from.
 */
export function recordObservations(context: ToolContext, key: string, observations: Observation[]): void {
  if (!observations.length) return
  const state = getState(context)
  const known = state.observed.get(key) || []
  const seen = new Set(known.map((entry) => `${entry.kind}:${entry.name || ''}:${entry.value}`))
  const added = observations.filter((entry) => {
    const identity = `${entry.kind}:${entry.name || ''}:${entry.value}`
    if (seen.has(identity)) return false
    seen.add(identity)
    return true
  })
  if (!added.length) return
  const merged = [...known, ...added]
  state.observed.set(key, merged)
  state.enriched.set(key, enrichAsset(key, merged))
}

/**
 * Install a specific engine for this session.
 *
 * The assessment runner may want its own worker count, and a test wants an
 * engine with the network injected out — asserting that a probe was *queued*
 * requires being able to see the queue.
 */
export function installEnricher(context: ToolContext, enricher: Enricher): void {
  getState(context).enricher = enricher;
}

/**
 * The session's evidence store.
 *
 * Exposed for the same reason `enricherFor` is: the findings export has to
 * check that a citation still hashes to what it hashed when it was recorded,
 * and that check lives with the store rather than in the renderer.
 */
export function evidenceFor(context: ToolContext): EvidenceStore {
  return getState(context).evidence;
}

export interface OutboundRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}
/**
 * Apply this session's interception rules to an outbound request. Exported so
 * the HTTP tool goes through the same rules the model sees: a rule that only
 * answers a query is a suggestion, not a rule.
 */
export function interceptFor(context: ToolContext, request: OutboundRequest) {
  return getState(context).rules.evaluate({
    method: String(request.method || 'GET'),
    url: String(request.url || ''),
    headers: request.headers,
    body: request.body,
  });
}

/**
 * The transport returns the reply body as well as the status.
 *
 * Not a convenience: DingTalk and Feishu answer 200 for a message they refused,
 * so the body is where their verdict lives. A transport that dropped it would
 * make every malformed message look delivered.
 */
type NotifyPost = (url: string, body: string) => Promise<{ ok: boolean; status: number; body?: string }>;

let notifyPost: NotifyPost = async (url, body) => {
  const response = await egressOrDirect(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  }, 15_000);
  return { ok: response.ok, status: response.status, body: await response.text().catch(() => '') };
};

/** Replace the webhook transport (tests use this; production goes through egress). */
export function setNotifyTransport(fn: NotifyPost | null): void {
  notifyPost = fn || (async (url, body) => {
    const response = await egressOrDirect(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, 15_000);
    return { ok: response.ok, status: response.status, body: await response.text().catch(() => '') };
  });
}

/** Append one exchange to the session ledger (and its file mirror, if any). */
export function recordExchange(context: ToolContext, input: Parameters<TrafficStore['record']>[0]): TrafficExchange {
  return getState(context).traffic.record(input);
}

/**
 * Proxy variables for a child process, or `null` when no proxy is recording.
 *
 * Gated on the proxy actually running rather than on the feature being enabled:
 * an `HTTP_PROXY` pointing at a closed port turns every command that touches the
 * network into a timeout, which reads as a broken tool rather than as a
 * recording decision. The caller merges this into the child's environment; it
 * never replaces it, because `PATH` and the user's own exports still matter.
 *
 * Both spellings are set. `curl` and `wget` read the upper-case ones, most
 * Python and Node clients read the lower-case ones, and `ALL_PROXY` is what a
 * socks5 client looks for — setting only one of the three silently records part
 * of the traffic and leaves the rest looking like it never happened.
 */
export function proxyEnvFor(context: ToolContext): Record<string, string> | null {
  const proxy = getState(context).proxy;
  if (!proxy) return null;
  const status = proxy.status();
  if (!status.running || !status.port) return null;
  const address = `http://${status.host}:${status.port}`;
  const env: Record<string, string> = {
    HTTP_PROXY: address, HTTPS_PROXY: address,
    http_proxy: address, https_proxy: address,
    ALL_PROXY: address, all_proxy: address,
    // Node 24+ honours these in the built-in fetch/http client; without it a
    // Node script the model writes goes direct and never reaches the ledger.
    NODE_USE_ENV_PROXY: '1',
    // Set so a client that asks "am I behind a proxy" does not have to guess.
    OKAY_RECORDING_PROXY: address,
  };
  const ca = proxy.caCertPath();
  if (ca) {
    // Every runtime spells this differently and none of them share a variable.
    // Setting them all is what makes one CA file work for curl, Python, git and
    // Node without the model having to be told which client it is driving.
    Object.assign(env, {
      SSL_CERT_FILE: ca,
      CURL_CA_BUNDLE: ca,
      REQUESTS_CA_BUNDLE: ca,
      GIT_SSL_CAINFO: ca,
      NODE_EXTRA_CA_CERTS: ca,
    });
  }
  return env;
}

async function withTrafficMirror(context: ToolContext): Promise<RuntimeState> {
  const state = getState(context);
  if (state.trafficFile) return state;
  try {
    const dir = await ensureDataDir('traffic');
    const safe = stateKey(context).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 80);
    state.trafficFile = path.join(dir, `${safe}.jsonl`);
    state.traffic.setFile(state.trafficFile);
  } catch {
    // A read-only workspace still gets the in-memory ledger.
  }
  return state;
}

function asCaller(call: LlmCaller | undefined, label: string): ((prompt: string) => Promise<string | null>) | null {
  if (!call) return null;
  return async (prompt: string) => {
    const text = await call({ messages: [{ role: 'user', content: prompt }] });
    return text && text.trim() ? text : Promise.reject(new Error(`${label} returned no completion`));
  };
}

function bindProviders(state: RuntimeState, context: ToolContext): void {
  if (state.providersBound) return;
  const primary = asCaller(context.llm, 'primary model');
  const backup = asCaller(context.backgroundLlm, 'background model');
  if (primary) state.pool.register({ id: 'primary', label: 'primary model', call: primary });
  if (backup) state.pool.register({ id: 'background', label: 'background model', call: backup });
  state.providersBound = true;
}

export class TrafficLogTool extends Tool {
  get name(): string { return 'traffic_log'; }
  get description(): string {
    return [
      'Append-only HTTP exchange ledger, scoped to the session.',
      'action=record stores one request/response pair (secret headers are redacted, bodies are bounded); action=list filters by host/method/status/tag; action=get reads one id; action=search looks through URL and bodies; action=stats counts by status and host.',
      'action=export writes the exchanges for the given hosts to a portable archive; action=import merges one back. Import is additive and idempotent — rows already in the ledger win — and the archive carries a digest that is checked, so an edited or truncated archive is refused rather than half-imported.',
      'action=delete removes exchanges for the exact hosts given, or the whole ledger when all=true. It is irreversible and the hosts must match exactly — "example.com" does not match "notexample.com". Deleting rewrites the on-disk mirror too, so a deleted exchange does not come back through a later import.',
      'Use it to keep the wire evidence behind a finding without pasting raw traffic into the conversation.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['record', 'list', 'get', 'search', 'stats', 'export', 'import', 'delete'] },
      id: { type: 'string' }, method: { type: 'string' }, url: { type: 'string' },
      requestHeaders: { type: 'object' }, requestBody: { type: 'string' },
      status: { type: 'integer' }, responseHeaders: { type: 'object' }, responseBody: { type: 'string' },
      durationMs: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } },
      host: { type: 'string' }, tag: { type: 'string' }, since: { type: 'number' },
      query: { type: 'string', description: 'search: substring to look for.' },
      limit: { type: 'integer', minimum: 1, maximum: 2000 },
      hosts: { type: 'array', items: { type: 'string' }, description: 'export/delete: exact hosts.' },
      all: { type: 'boolean', description: 'delete: remove the entire ledger. Say so explicitly; there is no undo.' },
      dir: { type: 'string', description: 'export/import: the archive directory; defaults to the data dir under traffic-archives.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = await withTrafficMirror(context);
      switch (args.action) {
        case 'record': {
          if (!args.url) return failure('record needs a url');
          const row = state.traffic.record({
            method: args.method, url: args.url,
            requestHeaders: args.requestHeaders, requestBody: args.requestBody,
            status: args.status, responseHeaders: args.responseHeaders, responseBody: args.responseBody,
            durationMs: args.durationMs, tags: args.tags,
          });
          return success(row);
        }
        case 'list': return success(state.traffic.list({ host: args.host, method: args.method, status: args.status, since: args.since, tag: args.tag, limit: args.limit }));
        case 'get': return success(state.traffic.get(String(args.id || '')) || null);
        case 'search': return success(state.traffic.search(String(args.query || ''), args.limit));
        case 'stats': return success({ ...state.traffic.stats(), file: state.trafficFile || null });
        case 'export': {
          const hosts = Array.isArray(args.hosts) ? args.hosts.map(String) : [args.host].filter(Boolean).map(String);
          if (!hosts.length) return failure('export needs the hosts to include; it will not write an archive of everything');
          const dir = args.dir ? String(args.dir) : await ensureDataDir(path.join('traffic-archives', 'export'));
          return success(exportTraffic(state.traffic, hosts, dir));
        }
        case 'import': {
          const dir = args.dir ? String(args.dir) : await ensureDataDir(path.join('traffic-archives', 'export'));
          const result = importTraffic(state.traffic, dir);
          return success(result.conflicted
            // Two different exchanges answering to one id: the row already here
            // won, and the caller has to know the archive did not land whole.
            ? { ...result, warning: `${result.conflicted} archived exchange(s) share an id with a different exchange already in the ledger; those were kept as they are` }
            : result);
        }
        case 'delete': {
          // No default target. A delete that quietly means "the whole ledger"
          // when the caller forgot an argument is the one mistake here that
          // cannot be walked back, so the caller has to have said which.
          const hosts = Array.isArray(args.hosts) ? args.hosts.map(String) : [];
          if (args.all === true) return success({ removed: state.traffic.deleteAll(), all: true });
          if (!hosts.length) return failure('delete needs hosts, or all=true for the whole ledger');
          return success({ removed: state.traffic.deleteHosts(hosts), hosts });
        }
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class EvidenceTool extends Tool {
  get name(): string { return 'evidence'; }
  get description(): string {
    return [
      'Write-once evidence snapshots behind findings.',
      'action=save stores a request/response snapshot with a SHA-256 hash and keeps a durable copy on disk; action=verify recomputes the hash and re-reads that copy, so a snapshot altered after it was recorded is reported rather than reused; action=list shows snapshots for a finding; action=get reads one; action=gc deletes stored copies that no snapshot refers to any more.',
      'A finding without an attached snapshot is treated as unverified by the report tool.',
      'The copy on disk is what makes a citation survive a restart and a ledger prune — the ledger is capped, evidence is not.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['save', 'get', 'list', 'verify', 'gc'] },
      id: { type: 'string' }, findingId: { type: 'string' }, kind: { type: 'string' },
      exchangeId: { type: 'string' }, request: {}, response: {}, note: { type: 'string' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      switch (args.action) {
        case 'save': {
          if (!args.findingId) return failure('save needs a findingId');
          return success(state.evidence.save({
            findingId: args.findingId, kind: args.kind, exchangeId: args.exchangeId,
            request: args.request, response: args.response, note: args.note,
          }));
        }
        case 'get': return success(state.evidence.get(String(args.id || '')) || null);
        case 'list': return success(state.evidence.list(args.findingId ? String(args.findingId) : undefined));
        case 'verify': return success(state.evidence.verify(String(args.id || '')));
        case 'gc': return success(state.evidence.gc());
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class InterceptRuleTool extends Tool {
  get name(): string { return 'intercept_rule'; }
  get description(): string {
    return [
      'Rules that decide a request before an approval prompt is shown.',
      'action=add registers a rule (block | allow | rewrite) matching method/host/path tail/substring; action=remove deletes one; action=list shows the table; action=check evaluates a request; action=judge also asks an injected model when no rule matched.',
      'A block always wins over an allow, and an unmatched request falls back to prompt — never to a silent allow. No built-in dangerous-command table: an empty rule set means the usual approval flow.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['add', 'remove', 'list', 'check', 'judge'] },
      id: { type: 'string' }, ruleAction: { type: 'string', enum: ['block', 'allow', 'rewrite'], description: 'The rule action (named ruleAction to avoid colliding with the tool action).' },
      match: { type: 'object', description: '{method, host, pathEndsWith, contains}' },
      setHeaders: { type: 'object' }, setBody: { type: 'string' }, note: { type: 'string' },
      method: { type: 'string' }, url: { type: 'string' }, headers: { type: 'object' }, body: { type: 'string' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      switch (args.action) {
        case 'add': {
          if (!args.ruleAction) return failure('add needs ruleAction');
          const rule = state.rules.add({
            action: args.ruleAction as InterceptAction,
            match: (args.match || {}) as RuleMatch,
            setHeaders: args.setHeaders, setBody: args.setBody, note: args.note,
          });
          return success(rule);
        }
        case 'remove': return success({ removed: state.rules.remove(String(args.id || '')) });
        case 'list': return success(state.rules.list());
        case 'check': return success(state.rules.evaluate({ method: String(args.method || 'GET'), url: String(args.url || ''), headers: args.headers, body: args.body }));
        case 'judge': {
          const ask = asCaller(context.llm || context.backgroundLlm, 'judge');
          return success(await state.rules.judge(
            { method: String(args.method || 'GET'), url: String(args.url || ''), headers: args.headers, body: args.body },
            ask ? async (prompt) => { try { return await ask(prompt); } catch { return null; } } : undefined,
          ));
        }
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

/** Every channel's filter, in the shape the tool reports. */
function filtersOf(state: { notices: Notifier }): Record<string, ReturnType<typeof describeFilter>> {
  const entries = Object.entries(state.notices.listFilters()) as Array<[string, NoticeFilter]>;
  return Object.fromEntries(entries.map(([channel, filter]) => [channel, describeFilter(filter)]));
}

export class NotifyTool extends Tool {
  get name(): string { return 'notify'; }
  get description(): string {
    return [
      'Outbound notices with deduplication and a rate limit.',
      'action=send records a notice and delivers it through the configured channel; action=list shows history; action=stats reports delivered/failed/suppressed/filtered; action=filter sets what a channel is willing to accept.',
      'channel=log records locally only; file appends to the data dir; webhook POSTs the notice as JSON; dingtalk, feishu and wecom shape the body those platforms require and read their verdict — all three answer 200 for a message they refused, so the reply body decides what "delivered" means. telegram also reads its verdict from the body, and needs `to` for the chat id because its endpoint names the bot, not the recipient.',
      'A channel filter gates on min_level, task_ids, assets and vulnclass keywords. It is applied by the engine, so it holds for every notice on that channel, and a notice it refuses is recorded as filtered rather than sent.',
      'A failed or suppressed delivery is recorded on the notice instead of being reported as sent.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['send', 'list', 'stats', 'filter'] },
      level: { type: 'string', enum: ['info', 'warn', 'error'] }, title: { type: 'string' },
      body: { type: 'string' }, channel: { type: 'string', enum: ['log', 'webhook', 'dingtalk', 'feishu', 'wecom', 'telegram', 'file'] },
      url: { type: 'string', description: 'webhook/dingtalk/feishu/wecom/telegram: destination URL (goes through the egress proxy). For wecom that is the group-robot webhook url, key included.' },
      secret: { type: 'string', description: 'dingtalk: the signing secret, when the bot has one.' },
      to: { type: 'string', description: 'telegram: the chat id to send to.' },
      task_id: { type: 'string', description: 'The task this notice is about, so a channel filter can route it.' },
      vulnclass: { type: 'string', description: 'Vulnerability class, for vulnclass_include / vulnclass_exclude.' },
      assets: { type: 'array', items: { type: 'string' }, description: 'Assets this notice concerns, for asset-scoped channels.' },
      filter: { type: 'object', description: 'action=filter: {min_level, task_ids, assets, vulnclass_include, vulnclass_exclude}. Omit a field for no constraint; {} clears the filter.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      switch (args.action) {
        case 'send': {
          if (!args.title) return failure('send needs a title');
          const channel = String(args.channel || 'log') as ChannelKind;
          let deliver: ((notice: Notice) => void | Promise<void>) | undefined;
          if (needsUrl(channel)) {
            if (!args.url) return failure(`the ${channel} channel needs a url`);
            deliver = async (notice) => {
              const request = buildDelivery(channel, String(args.url), notice, { secret: args.secret, to: args.to })
              if (!request) throw new Error(`the ${channel} channel needs a url`)
              const response = await notifyPost(request.url, request.body);
              // The status is not the answer for a chat platform: it answers 200
              // for a message it refused, with the verdict in the body.
              const verdict = parseReply(channel, response.status, response.body || '')
              if (!verdict.ok) throw new Error(verdict.error)
            };
          } else if (channel === 'file') {
            deliver = async (notice) => {
              const dir = await ensureDataDir('notices');
              const { appendFile } = await import('node:fs/promises');
              await appendFile(path.join(dir, 'notices.jsonl'), `${JSON.stringify(notice)}\n`, 'utf8');
            };
          }
          const notice = await state.notices.send({
            level: args.level, title: args.title, body: args.body, channel,
            taskId: args.task_id, vulnclass: args.vulnclass, assets: args.assets,
          }, deliver);
          return success(notice);
        }
        case 'list': return success(state.notices.list(args.level));
        case 'stats': return success({ ...state.notices.stats(), filters: filtersOf(state) });
        case 'filter': {
          const channel = String(args.channel || 'log');
          // `{}` is the documented way to clear a filter, so an empty object is
          // a valid write and must not be read as "no argument given".
          const raw = args.filter === undefined ? {} : args.filter;
          const problem = state.notices.setFilter(channel, raw);
          if (problem) return failure(`the ${channel} filter was not saved: ${problem}`);
          return success({ channel, ...describeFilter(state.notices.filterFor(channel)) });
        }
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class LlmPoolTool extends Tool {
  get name(): string { return 'llm_pool'; }
  get description(): string {
    return [
      'Model failover with a per-call record.',
      'action=call completes a prompt through the available model callers, skipping providers that are cooling down after repeated failures; action=status shows each provider; action=records shows recent calls; action=reset clears a cooldown.',
      'When nothing is available it returns an error rather than an empty answer.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['call', 'status', 'records', 'reset'] },
      prompt: { type: 'string' }, id: { type: 'string' }, limit: { type: 'integer' },
      capture: { type: 'boolean', description: 'Also record the prompt and response text (bounded, off by default).' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      bindProviders(state, context);
      switch (args.action) {
        case 'call': {
          if (!args.prompt) return failure('call needs a prompt');
          return success(await state.pool.complete(String(args.prompt), args.capture === true));
        }
        case 'status': return success(state.pool.status());
        case 'records': return success(state.pool.records(args.limit));
        case 'reset': state.pool.reset(args.id ? String(args.id) : undefined); return success(state.pool.status());
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class SideQuestionTool extends Tool {
  get name(): string { return 'side_question'; }
  get description(): string {
    return [
      'Questions resolved beside the main loop, without entering its context.',
      'action=ask opens a question; action=resolve answers it through an injected model caller; action=get/list/answers read results. Only answers a caller explicitly reads reach a later round.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['ask', 'resolve', 'get', 'list', 'answers'] },
      question: { type: 'string' }, context: { type: 'string' }, id: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'answered', 'failed'] },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      switch (args.action) {
        case 'ask': {
          if (!args.question) return failure('ask needs a question');
          return success(state.questions.ask(String(args.question), String(args.context || '')));
        }
        case 'resolve': {
          const ask = asCaller(context.llm || context.backgroundLlm, 'side-question model');
          if (!ask) return failure('no model caller is available to resolve the question');
          return success(await state.questions.resolve(String(args.id || ''), ask));
        }
        case 'get': return success(state.questions.get(String(args.id || '')) || null);
        case 'list': return success(state.questions.list(args.status));
        case 'answers': return success(state.questions.answers());
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class EnrichTool extends Tool {
  get name(): string { return 'asset_enrich'; }
  get description(): string {
    return [
      'Fill in asset attributes from observations, and say what could not be established.',
      'action=apply takes a key plus observations (dns/http/tls/port/header/text) and returns host, port, scheme, IP, server, title, technologies and open ports; action=get/list read earlier results.',
      'Only what an observation actually establishes is filled in — unknown fields are listed rather than guessed.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['apply', 'get', 'list'] },
      key: { type: 'string', description: 'Asset key: URL, host:port or hostname.' },
      observations: { type: 'array', items: { type: 'object' }, description: '[{kind, value, name?}]' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      switch (args.action) {
        case 'apply': {
          if (!args.key) return failure('apply needs an asset key');
          const rows = (Array.isArray(args.observations) ? args.observations : []) as Observation[];
          const asset = enrichAsset(String(args.key), rows);
          state.enriched.set(asset.key, asset);
          return success(asset);
        }
        case 'get': return success(state.enriched.get(String(args.key || '')) || null);
        case 'list': return success([...state.enriched.values()]);
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export class AssessmentReportTool extends Tool {
  get name(): string { return 'assessment_report'; }
  get description(): string {
    return [
      'Assemble a report from findings, evidence snapshots and recorded exchanges.',
      'Findings with an attached evidence snapshot are confirmed; the rest are listed as unverified observations with the reason. Scope without a declared denominator is called out.',
      'action=build returns the markdown and a structured summary; action=write also saves it to a file inside the workspace.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['build', 'write'] },
      title: { type: 'string' }, scope: { type: 'array', items: { type: 'string' } },
      findings: { type: 'array', items: { type: 'object' }, description: '[{id, title, severity?, asset?, detail?}]' },
      out: { type: 'string', description: 'write: path for the markdown file.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = getState(context);
      const report = buildReport({
        title: String(args.title || 'Assessment report'),
        scope: Array.isArray(args.scope) ? args.scope.map(String) : [],
        findings: (Array.isArray(args.findings) ? args.findings : []) as ReportFinding[],
        evidence: state.evidence.list(),
        exchanges: state.traffic.list({ limit: 2000 }),
      });
      if (args.action === 'write') {
        if (!args.out) return failure('write needs an out path');
        const target = path.resolve(context.cwd, String(args.out));
        const root = path.resolve(context.cwd);
        if (target !== root && !target.startsWith(root + path.sep)) {
          return failure('out must stay inside the workspace');
        }
        const { writeFile, mkdir } = await import('node:fs/promises');
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, report.markdown, 'utf8');
        return success({ ...report, out: target });
      }
      return success(report);
    } catch (error) { return failure(error); }
  }
}

export class TrafficProxyTool extends Tool {
  get name(): string { return 'traffic_proxy'; }
  get dangerous(): boolean { return true; }
  get description(): string {
    return [
      'A loopback recording proxy: point a client at it and its exchanges land in the traffic ledger, with an evidence snapshot for each.',
      'action=start binds 127.0.0.1 (random port unless given); action=status reports the port, counters and the CA path; action=stop closes it and its tunnels.',
      'HTTPS is terminated and decrypted when a certificate authority could be created, and the decrypted request/response bodies are recorded individually. status.httpsIntercepted says which case you are in; when it is false the tunnel is recorded as one opaque entry that says the contents were not inspected.',
      'A client must trust status.caCert to have its HTTPS read. Shell commands started while the proxy runs inherit the proxy and CA variables automatically.',
    ].join(' ');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['start', 'stop', 'status'] },
      port: { type: 'integer', minimum: 1, maximum: 65535 },
      upstreamCa: { type: 'string', description: 'PEM bundle to trust when connecting to the server being recorded, for an internal PKI or a self-signed target. Verification stays on.' },
      allowInsecureUpstream: { type: 'boolean', description: 'Accept any certificate from the server being recorded. Only when the target certificate is simply wrong; it also hides a real interception, so the ledger stops being able to tell the two apart.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const state = await withTrafficMirror(context);
      switch (args.action) {
        case 'start': {
          if (state.proxy) return success({ ...state.proxy.status(), note: 'already running' });
          // The CA lives with the agent's own data, not in the workspace: it is a
          // credential, and a workspace is the one directory a task is invited to
          // write into.
          let caDir: string | undefined;
          try { caDir = path.join(await ensureDataDir('proxy-ca')); } catch { caDir = undefined; }
          const proxy = new RecordingProxy({
            store: state.traffic,
            evidence: state.evidence,
            port: args.port != null ? Number(args.port) : 0,
            ...(caDir ? { caDir } : {}),
            ...(typeof args.upstreamCa === 'string' && args.upstreamCa ? { upstreamCa: args.upstreamCa } : {}),
            ...(args.allowInsecureUpstream === true ? { allowInsecureUpstream: true } : {}),
          });
          const address = await proxy.start();
          state.proxy = proxy;
          return success({
            ...proxy.status(), ...address,
            note: proxy.status().httpsIntercepted
              ? 'configure this as the HTTP proxy of the client you want to record; HTTPS is decrypted, so point the client at caCert as well'
              : `configure this as the HTTP proxy of the client you want to record; HTTPS stays opaque — ${proxy.interceptionGap() || 'no certificate authority'}`,
          });
        }
        case 'status': return success(state.proxy ? state.proxy.status() : { running: false });
        case 'stop': {
          if (!state.proxy) return success({ running: false, note: 'nothing was running' });
          await state.proxy.stop();
          state.proxy = undefined;
          return success({ running: false });
        }
        default: return failure(`unknown action: ${args.action}`);
      }
    } catch (error) { return failure(error); }
  }
}

export const RUNTIME_TOOLS = [
  new TrafficLogTool(),
  new TrafficProxyTool(),
  new EvidenceTool(),
  new InterceptRuleTool(),
  new NotifyTool(),
  new LlmPoolTool(),
  new SideQuestionTool(),
  new EnrichTool(),
  new AssessmentReportTool(),
];
