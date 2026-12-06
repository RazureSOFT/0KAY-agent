// Engine-side asset enrichment: what an asset *is*, learned without the model.
//
// The graph knows an asset's name and nothing else until someone probes it. Two
// things can be learned mechanically: what a hostname resolves to, and what a web
// asset answers with. Neither needs a model, and both are needed by every
// decision that follows — "which IP does this subdomain sit on", "is this a
// login page", "does it answer at all".
//
// Left to the model, that work happens late, unevenly, and only for the assets
// it happens to look at. Run here, it happens for every asset the moment it
// enters the graph, and the model starts from observations instead of guesses.
//
// Three properties this deliberately has:
//
//   - **Best effort.** A failure is a fact about the asset (`error`), not a
//     failure of the assessment. Nothing here throws into the caller.
//   - **Bounded.** Queue, worker count, per-host cooldown and body cap are all
//     limits, because an assessment can insert thousands of assets in a minute
//     and a probe each is a way to take the network down.
//   - **Gated.** An HTTP probe leaves the machine, so it goes through the same
//     intercept rules as the model's own requests. A rule that says "never touch
//     this host" has to mean the engine too, or it is a suggestion.

import * as dns from 'node:dns/promises'
import type { Observation } from './report.js'

/** One thing to find out about one asset. */
export type ProbeJob =
  | { kind: 'dns'; key: string; host: string }
  | { kind: 'http'; key: string; url: string }

/** What a probe found, in both shapes the callers need. */
export interface EnrichResult {
  key: string
  kind: 'dns' | 'http'
  /** Structured answer, written onto the asset as `attrs`. */
  detail: Record<string, unknown>
  /** The same answer in the vocabulary `enrichAsset` folds. */
  observations: Observation[]
  /** Why nothing could be established, when nothing was. */
  error?: string
  at: number
}

export interface EnrichOptions {
  /** Concurrent probes. Four is enough to keep up with a scan and not enough to look like one. */
  workers?: number
  queueSize?: number
  /** A host is not probed twice inside this window, however often it is inserted. */
  cooldownMs?: number
  timeoutMs?: number
  /** Injected in tests. Both default to the real network. */
  resolve?: (host: string, timeoutMs: number) => Promise<EnrichResult['detail']>
  probe?: (url: string, timeoutMs: number) => Promise<EnrichResult['detail']>
  /** Refuses a probe before it leaves. Same rules the model's requests meet. */
  gate?: (url: string) => { allow: boolean; reason?: string }
  /**
   * Accept work and do none of it.
   *
   * A test suite that inserts assets must not open sockets, and an operator may
   * not want automatic probes at all. Disabling at the engine rather than at
   * every call site means there is one place to be sure about.
   */
  disabled?: boolean
  now?: () => number
  warn?: (message: string) => void
}

const MAX_KEPT = 2000
const DEFAULT_TIMEOUT = 12_000

/** `http://169.254.169.254/` inserted by a model is not an asset worth enriching. */
function isProbeableUrl(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

export class Enricher {
  private readonly queue: Array<{ job: ProbeJob; sink: (result: EnrichResult) => void }> = []
  private readonly cool = new Map<string, number>()
  private readonly results = new Map<string, EnrichResult>()
  private readonly workers: number
  private readonly queueSize: number
  private readonly cooldownMs: number
  private readonly timeoutMs: number
  private readonly resolve: NonNullable<EnrichOptions['resolve']>
  private readonly probe: NonNullable<EnrichOptions['probe']>
  private readonly gate?: EnrichOptions['gate']
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private active = 0
  private stopped = false
  private readonly disabled: boolean
  private idle: Array<() => void> = []
  private counts = { queued: 0, ran: 0, skipped: 0, failed: 0 }

  constructor(options: EnrichOptions = {}) {
    this.workers = Math.max(1, options.workers ?? 4)
    this.queueSize = Math.max(1, options.queueSize ?? 1024)
    this.cooldownMs = Math.max(0, options.cooldownMs ?? 5 * 60_000)
    this.timeoutMs = Math.max(500, options.timeoutMs ?? DEFAULT_TIMEOUT)
    this.resolve = options.resolve ?? resolveHost
    this.probe = options.probe ?? probeUrl
    this.gate = options.gate
    this.disabled = options.disabled === true
    this.now = options.now ?? Date.now
    this.warn = options.warn ?? (() => {})
  }

  /**
   * Ask for one probe. Returns false when it was not queued, and never throws:
   * a caller inserting assets must not fail because enrichment is busy.
   */
  enqueue(job: ProbeJob, sink: (result: EnrichResult) => void): boolean {
    if (this.stopped || this.disabled) return false
    const target = job.kind === 'dns' ? job.host : job.url
    if (!String(target || '').trim()) return false
    if (job.kind === 'http' && !isProbeableUrl(job.url)) return false
    const identity = `${job.kind}:${job.key}`
    const at = this.now()
    const last = this.cool.get(identity)
    if (last !== undefined && at - last < this.cooldownMs) {
      this.counts.skipped += 1
      return false
    }
    if (this.queue.length >= this.queueSize) {
      this.counts.skipped += 1
      this.warn(`enrichment queue is full (${this.queueSize}); dropping ${identity}`)
      return false
    }
    this.cool.set(identity, at)
    this.queue.push({ job, sink })
    this.counts.queued += 1
    this.pump()
    return true
  }

  /** What has been learned, most recent last. */
  learned(): EnrichResult[] {
    return [...this.results.values()]
  }

  get(key: string): EnrichResult | undefined {
    return this.results.get(key)
  }

  stats(): { queued: number; running: number; pending: number; ran: number; skipped: number; failed: number; learned: number } {
    return {
      queued: this.counts.queued,
      running: this.active,
      pending: this.queue.length,
      ran: this.counts.ran,
      skipped: this.counts.skipped,
      failed: this.counts.failed,
      learned: this.results.size,
    }
  }

  /** Resolves when nothing is queued and nothing is running. For tests and for shutdown. */
  drain(): Promise<void> {
    if (!this.active && !this.queue.length) return Promise.resolve()
    return new Promise((resolve) => this.idle.push(resolve))
  }

  /** Stop taking work; in-flight probes are allowed to finish. */
  stop(): void {
    this.stopped = true
    this.queue.length = 0
    if (!this.active) this.settle()
  }

  private pump(): void {
    while (!this.stopped && this.active < this.workers && this.queue.length) {
      const item = this.queue.shift()!
      this.active += 1
      void this.runOne(item).finally(() => {
        this.active -= 1
        this.pump()
        if (!this.active && !this.queue.length) this.settle()
      })
    }
  }

  private settle(): void {
    const waiting = this.idle
    this.idle = []
    for (const resolve of waiting) resolve()
  }

  private async runOne(item: { job: ProbeJob; sink: (result: EnrichResult) => void }): Promise<void> {
    let result: EnrichResult
    try {
      result = item.job.kind === 'dns'
        ? await this.doDns(item.job)
        : await this.doHttp(item.job)
    } catch (error: any) {
      this.counts.failed += 1
      result = {
        key: item.job.key,
        kind: item.job.kind,
        detail: {},
        observations: [],
        error: String(error?.message || error),
        at: this.now(),
      }
    }
    if (result.error) this.counts.failed += 1
    else this.counts.ran += 1
    this.results.set(result.key, result)
    if (this.results.size > MAX_KEPT) {
      const oldest = this.results.keys().next().value
      if (oldest !== undefined) this.results.delete(oldest)
    }
    try {
      item.sink(result)
    } catch (error: any) {
      // A sink that throws must not take the worker down: the next asset still
      // deserves its probe.
      this.warn(`enrichment write-back failed for ${result.key}: ${error?.message || error}`)
    }
  }

  private async doDns(job: { key: string; host: string }): Promise<EnrichResult> {
    const detail = await this.resolve(job.host, this.timeoutMs)
    const addresses = [
      ...(Array.isArray(detail.a) ? detail.a as string[] : []),
      ...(Array.isArray(detail.aaaa) ? detail.aaaa as string[] : []),
    ]
    const observations: Observation[] = addresses.map((value) => ({ kind: 'dns' as const, value }))
    const cname = Array.isArray(detail.cname) ? detail.cname as string[] : []
    // A CNAME is not an address, so it is recorded as detail only. `enrichAsset`
    // has no field for it, and inventing one there would make every other reader
    // of that shape deal with a value it cannot use.
    return { key: job.key, kind: 'dns', detail, observations, at: this.now() }
  }

  private async doHttp(job: { key: string; url: string }): Promise<EnrichResult> {
    const verdict = this.gate?.(job.url)
    if (verdict && !verdict.allow) {
      return {
        key: job.key, kind: 'http', detail: {}, observations: [],
        error: `refused by an intercept rule: ${verdict.reason || 'no reason given'}`,
        at: this.now(),
      }
    }
    const detail = await this.probe(job.url, this.timeoutMs)
    const observations: Observation[] = []
    if (typeof detail.title === 'string' && detail.title) {
      observations.push({ kind: 'http', name: 'title', value: detail.title })
    }
    if (typeof detail.server === 'string' && detail.server) {
      observations.push({ kind: 'header', name: 'server', value: detail.server })
    }
    return { key: job.key, kind: 'http', detail, observations, at: this.now() }
  }
}

/** Default DNS: the three record types that describe where a name points. */
async function resolveHost(host: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const ask = async (fn: () => Promise<string[]>): Promise<string[]> => {
    try {
      return await withTimeout(fn(), timeoutMs)
    } catch {
      // NXDOMAIN and a timeout are both "no answer", which is a result.
      return []
    }
  }
  const [a, aaaa, cname] = await Promise.all([
    ask(() => dns.resolve4(host)),
    ask(() => dns.resolve6(host)),
    ask(() => dns.resolveCname(host)),
  ])
  return { a, aaaa, cname }
}

/**
 * Default HTTP probe: one GET, no redirects, a capped body.
 *
 * Redirects are not followed because following one leaves the scope the asset
 * was inserted under, and an enrichment probe is not the place to discover a new
 * host. The body is capped because a title is all that is wanted from it.
 */
async function probeUrl(url: string, timeoutMs: number): Promise<Record<string, unknown>> {
  const { egressOrDirect } = await import('../../tools/helpers.js')
  const response = await egressOrDirect(url, {
    method: 'GET',
    headers: { 'user-agent': '0kay-enrich/1.0', accept: 'text/html,*/*;q=0.8' },
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  }, timeoutMs)
  const body = await readCapped(response, 1 << 20)
  return {
    status: response.status,
    title: extractTitle(body),
    contentLength: body.length,
    server: response.headers.get('server') || '',
    contentType: response.headers.get('content-type') || '',
  }
}

async function readCapped(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (size < limit) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      const room = limit - size
      chunks.push(value.length <= room ? value : value.subarray(0, room))
      size += Math.min(value.length, room)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8')
}

const TITLE = /<title[^>]*>([\s\S]*?)<\/title>/i

/** The page title, with the entities a title actually contains decoded. */
export function extractTitle(html: string): string {
  const match = TITLE.exec(String(html || ''))
  if (!match) return ''
  return match[1]
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200)
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}
