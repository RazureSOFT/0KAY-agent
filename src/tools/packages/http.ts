import { Tool } from '../types.js'
import type { ToolContext, ToolResult } from '../types.js'
import { success, failure, egressOrDirect } from '../helpers.js'
import { interceptFor, recordExchange } from './runtime.js'
import { coreHttpBase } from '../../connection.js'
import { compactOutput } from '../compact.js'
import { platformBlock } from '../../agent/guard.js'

// An HTTP request tool, reduced to what an agent actually needs from
// one: send exactly the request you meant to send, and see exactly what came
// back — status, headers, and a compacted body.
//
// The difference from webfetch is control. webfetch fetches a page and turns it
// into text; this one lets you set the method, the headers and the body, and
// choose whether a redirect is followed. That is the difference between reading a
// site and testing one.

const MAX_BODY = 200_000

export class HttpRequestTool extends Tool {
  get name(): string { return 'http_request'; }
  get description(): string {
    return [
      'Send one HTTP request and get status, headers and body back.',
      'Unlike webfetch this does not convert to text: set method, headers and body, and choose followRedirects (default false, so a 302 is a result).',
      'Body is compacted; the full text is saved to disk when large. Use it to reproduce a finding, not to read documentation.',
    ].join(' ')
  }
  get parameters(): Record<string, any> {
    return {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string' },
        method: { type: 'string', description: 'Default GET.' },
        headers: { type: 'object', description: 'Request headers.' },
        body: { type: 'string' },
        followRedirects: { type: 'boolean', description: 'Default false: a redirect is reported, not followed.' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
        maxBodyChars: { type: 'integer', minimum: 200, maximum: 200000 },
      },
    }
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    const url = String(args.url || '').trim()
    if (!url) return failure('url is required')
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return failure(`not a valid URL: ${url}`)
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return failure(`only http and https are allowed, got ${parsed.protocol}`)
    }
    // This tool sends an arbitrary method, headers and body to an arbitrary URL.
    // Pointed at Core's own gateway it can install a plugin (npm lifecycle
    // scripts), rewrite a file, or flip a setting — privilege the model does not
    // get to grant itself. Core's loopback address is refused by name, and the
    // request then goes through egress so a redirect cannot reach it either.
    if (isCoreAddress(parsed)) {
      return failure(`refused: ${parsed.host} is this machine's Core API, which agents may not call directly`)
    }

    const method = args.method ? String(args.method).toUpperCase() : 'GET'
    const requestHeaders = args.headers && typeof args.headers === 'object'
      ? args.headers as Record<string, string>
      : undefined
    const requestBody = args.body != null ? String(args.body) : undefined

    // Rules decide before the request leaves: a rule that only answers a query
    // is a suggestion. An unmatched request keeps the normal approval flow.
    const decision = interceptFor(context, { method, url, headers: requestHeaders, body: requestBody })
    if (decision.verdict === 'block') {
      recordExchange(context, {
        method, url, requestHeaders, requestBody,
        status: 0, responseBody: `blocked by interception rule ${decision.ruleId}`,
        tags: ['blocked'],
      })
      // Framed as a platform decision. The ledger row above keeps the plain
      // reason; what the model reads must not look like the target's WAF, or it
      // spends the next turns trying to get around a rule instead of the target.
      return failure(platformBlock(`interception rule ${decision.ruleId}: ${decision.note}`))
    }
    const outbound = decision.request
      ? { method: decision.request.method, url: decision.request.url, headers: decision.request.headers, body: decision.request.body }
      : { method, url, headers: requestHeaders, body: requestBody }

    const started = Date.now()
    try {
      // egressOrDirect, not fetch: the same SSRF guard every other outbound call
      // uses. A raw fetch here let a model reach 169.254.169.254 and the LAN
      // without netguard ever seeing the request.
      const response = await egressOrDirect(outbound.url, {
        method: outbound.method,
        headers: outbound.headers,
        body: outbound.body,
        redirect: args.followRedirects === true ? 'follow' : 'manual',
        signal: AbortSignal.timeout(Number(args.timeoutMs) || 30_000),
      }, Number(args.timeoutMs) || 30_000)

      const raw = await response.text().catch(() => '')
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => { headers[key] = value })
      const compacted = compactOutput(raw, { maxChars: Number(args.maxBodyChars) || 20_000 })
      recordExchange(context, {
        method: outbound.method, url: outbound.url,
        requestHeaders: outbound.headers, requestBody: outbound.body,
        status: response.status, responseHeaders: headers, responseBody: compacted.text,
        durationMs: Date.now() - started, tags: ['http_request'],
      })

      return success({
        url,
        finalUrl: response.url || url,
        status: response.status,
        statusText: response.statusText,
        headers,
        body: compacted.text,
        bytes: raw.length,
        ...(compacted.changed ? { bodyNote: 'body compacted; re-run with a higher maxBodyChars for more' } : {}),
        elapsedMs: Date.now() - started,
        ...(response.status >= 300 && response.status < 400 && args.followRedirects !== true
          ? { note: `redirect to ${headers.location || '(no location header)'} not followed` }
          : {}),
      })
    } catch (error: any) {
      const reason = error?.name === 'TimeoutError' ? 'timed out' : error?.message || String(error)
      recordExchange(context, {
        method: outbound.method, url: outbound.url,
        requestHeaders: outbound.headers, requestBody: outbound.body,
        status: 0, responseBody: reason,
        durationMs: Date.now() - started, tags: ['http_request', 'error'],
      })
      return failure(`${args.method || 'GET'} ${url} failed: ${reason}`)
    }
  }
}

/** Trim a body down to something a report can quote. */
export function bodyExcerpt(body: string, limit = 500): string {
  return compactOutput(body, { maxChars: limit, maxLines: 12, maxLineLength: 200 }).text
}

/**
 * Is this URL this machine's own Core?
 *
 * The rule being enforced is narrow and deliberate: an agent must not be able
 * to drive Core's own gateway, because that can install a plugin (and run npm
 * lifecycle scripts), rewrite a file, or flip a setting — privilege the model
 * does not get to grant itself. See the guard in execute() above.
 *
 * What it is NOT is "the agent may never touch loopback". That reading was the
 * old implementation, and it was too wide in a way that broke legitimate work:
 * a service the user is running on their own machine — a dev server, a local
 * API they are testing, anything on 127.0.0.1 that is not Core — was refused by
 * hostname alone, with a message claiming it was "this machine's Core API" when
 * it was nothing of the sort.
 *
 * Core's address is knowable exactly (`coreHttpBase()`), so the check is made
 * against that: the same host AND the same port. A request to a different port
 * on loopback is a different service and is allowed through — where the egress
 * guard (strict by default for plugin traffic) still applies to it.
 */
function isCoreAddress(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0';
  if (!isLoopback) return false;

  // Parse Core's own base rather than assuming a port: it is configurable, and
  // guessing it wrong would either block the wrong service or miss Core.
  let core: URL;
  try {
    core = new URL(coreHttpBase());
  } catch {
    // If Core's address cannot be parsed, fall back to refusing all loopback.
    // Failing closed is right here: the alternative is letting a malformed
    // config turn off the guard entirely.
    return true;
  }
  const coreHost = core.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const corePort = core.port || (core.protocol === 'https:' ? '443' : '80');
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');

  // `localhost` and `127.0.0.1` are the same machine and must resolve to the
  // same decision, so a loopback pair counts as a host match.
  const bothLoopback = (h: string) => h === 'localhost' || h === '127.0.0.1' || h === '::1';
  const hostMatches = host === coreHost || (bothLoopback(host) && bothLoopback(coreHost));
  return hostMatches && port === corePort;
}
