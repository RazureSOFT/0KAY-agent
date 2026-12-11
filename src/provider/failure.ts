export type FailureReason =
  | 'cancelled'
  | 'timeout'
  | 'idle-timeout'
  | 'rate-limited'
  | 'overloaded'
  | 'server'
  | 'network'
  | 'auth'
  | 'not-found'
  | 'invalid-request'
  | 'context-exceeded'
  | 'empty-completion'
  /**
   * The account is out of balance, credit or hard quota.
   *
   * Distinct from `rate-limited` on purpose, and the distinction is the whole
   * point of this value: a rate limit recovers with time, and an exhausted
   * balance never does. Several providers return the second as a 429, so
   * without this they retry until the attempt budget runs out, on an account
   * that will not answer until somebody pays.
   */
  | 'quota-exhausted'
  | 'unknown'

export interface ClassifiedFailure {
  reason: FailureReason
  retryable: boolean
  message: string
  statusCode?: number
  retryAfterMs?: number
}

const CONTEXT_EXCEEDED = /context length|context window|maximum context|exceeded.*token|too many tokens|context_exceeded|reduce the length|prompt is too long/i
const NETWORK = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|connection refused|connection reset|network error|fetch failed|TLS|certificate/i

/**
 * Phrases that mean "there is no money left", as opposed to "slow down".
 *
 * Only explicit balance, billing, credit and hard-quota wording belongs here.
 * The Chinese forms are included because the upstream this talks to reports
 * exhaustion in Chinese, and an English-only list would classify it as unknown.
 */
const QUOTA_MARKERS = [
  'insufficient_quota', 'quota_exceeded', 'quota exceeded', 'quota exhausted',
  'exceeded your current quota', 'billing_hard_limit_reached', 'billing hard limit',
  'billing_not_active', 'credit balance', 'insufficient credit', 'insufficient balance',
  'balance is too low', 'payment required',
  '余额不足', '额度不足', '额度已用尽', '欠费',
]

/**
 * Failures that must never be read as quota, whatever else the body says.
 *
 * A gateway that echoes a quota-looking phrase alongside a 401 or a 5xx is
 * reporting the status, and rotating providers on an authentication failure
 * just spends the same credentials somewhere else.
 */
const NEVER_QUOTA = /(?:status(?:\s+code)?|http(?:\s+status)?)\s*[=:]?\s*(?:401|403|5\d\d)\b/

/**
 * Per-minute and per-second metrics, which mean a rate limit whatever else the
 * body says.
 *
 * "Too many requests" is deliberately NOT in this list. It is the generic phrase
 * every 429 carries, including the ones that are really an exhausted balance, so
 * treating it as decisive would hide exactly the case this classifier exists for.
 * On its own it still leads to `rate-limited`, because no hard marker matched.
 */
const RATE_METRIC = /(?:\b(?:rpm|tpm|rpd|qps)\b|quota[_\s-]*metric|rate[_\s-]*limit|(?:requests?|tokens?)\s+(?:per|\/)\s*(?:second|minute)|(?:per|\/)\s*(?:second|minute)\s+(?:requests?|tokens?)|generate[_\s-]*requests[_\s-]*per[_\s-]*(?:minute|second)|tokens?[_\s-]*per[_\s-]*(?:minute|second))/i

/**
 * Does this message report an exhausted balance rather than a rate limit?
 *
 * Exported because the answer is useful beyond retry policy: a caller deciding
 * whether to rotate to another provider needs exactly this distinction, and a
 * second copy of these rules would drift from this one.
 */
export function isQuotaExhausted(message: string): boolean {
  const text = String(message || '').toLowerCase()
  if (!text) return false
  if (NEVER_QUOTA.test(text)) return false
  if (RATE_METRIC.test(text)) return false
  return QUOTA_MARKERS.some((marker) => text.includes(marker))
}

function classifyGrpcCode(code: number): Omit<ClassifiedFailure, 'message'> | null {
  switch (code) {
    case 1:
      return { reason: 'cancelled', retryable: false }
    case 4:
      return { reason: 'timeout', retryable: true }
    case 8:
      return { reason: 'rate-limited', retryable: true }
    case 10:
      return { reason: 'server', retryable: true }
    case 13:
    case 15:
      return { reason: 'server', retryable: true }
    case 14:
      return { reason: 'network', retryable: true }
    default:
      return null
  }
}

function parseHttpStatus(message: string): number | undefined {
  const match = message.match(/\b(400|401|402|403|404|408|409|422|429|500|502|503|504|529)\b/)
  return match ? Number(match[1]) : undefined
}

function parseRetryAfterMs(message: string): number | undefined {
  const header = message.match(/retry[-_ ]?after["':=\s]+(\d+(?:\.\d+)?)\s*(ms|s)?/i)
  if (header) {
    const value = Number(header[1])
    if (Number.isFinite(value)) return header[2] === 's' || header[2] === undefined ? value * 1000 : value
  }
  return undefined
}

function classifyStatus(status: number): Omit<ClassifiedFailure, 'message'> | null {
  switch (status) {
    case 401:
    case 403:
      return { reason: 'auth', retryable: false, statusCode: status }
    case 404:
      return { reason: 'not-found', retryable: false, statusCode: status }
    case 400:
    case 422:
      return { reason: 'invalid-request', retryable: false, statusCode: status }
    case 408:
      return { reason: 'timeout', retryable: true, statusCode: status }
    case 402:
      // Payment Required. There is nothing to wait for.
      return { reason: 'quota-exhausted', retryable: false, statusCode: status }
    case 429:
      return { reason: 'rate-limited', retryable: true, statusCode: status }
    case 529:
      return { reason: 'overloaded', retryable: true, statusCode: status }
    default:
      if (status >= 500) return { reason: 'server', retryable: true, statusCode: status }
      return null
  }
}

export function classifyFailure(error: unknown, signal?: AbortSignal): ClassifiedFailure {
  const err = error as { code?: unknown; name?: string; message?: string; statusCode?: number; details?: string } | undefined
  const message = String(err?.message || err?.details || error || 'model request failed')

  if (signal?.aborted || err?.name === 'AbortError' || (err?.code as string) === 'MODEL_STREAM_ABORTED') {
    return { reason: 'cancelled', retryable: false, message }
  }
  if ((err?.code as string) === 'MODEL_STREAM_IDLE_TIMEOUT') {
    return { reason: 'idle-timeout', retryable: true, message }
  }
  if ((err?.code as string) === 'MODEL_EMPTY_COMPLETION') {
    return { reason: 'empty-completion', retryable: true, message }
  }
  if (CONTEXT_EXCEEDED.test(message)) {
    return { reason: 'context-exceeded', retryable: false, message }
  }

  // A spent balance arrives as a 429 and as gRPC RESOURCE_EXHAUSTED, and both
  // are otherwise indistinguishable from a limit that recovers on its own. It is
  // resolved here, before those codes, but only for statuses that are ambiguous
  // about it — an explicit 401 or 5xx stays what it says, because neither
  // recovers by paying either.
  const statusHint = typeof err?.statusCode === 'number' ? err.statusCode : parseHttpStatus(message)
  if ((statusHint === undefined || statusHint === 402 || statusHint === 429) && isQuotaExhausted(message)) {
    return { reason: 'quota-exhausted', retryable: false, ...(statusHint ? { statusCode: statusHint } : {}), message }
  }

  if (typeof err?.code === 'number') {
    const classified = classifyGrpcCode(err.code)
    if (classified) return { ...classified, message }
  }

  const status = err?.statusCode || parseHttpStatus(message)
  const retryAfterMs = parseRetryAfterMs(message)
  if (status) {
    const classified = classifyStatus(status)
    if (classified) {
      if (classified.reason === 'invalid-request' && CONTEXT_EXCEEDED.test(message)) {
        return { reason: 'context-exceeded', retryable: false, statusCode: status, message }
      }
      return { ...classified, retryAfterMs, message }
    }
  }
  if (NETWORK.test(message)) {
    return { reason: 'network', retryable: true, retryAfterMs, message }
  }
  if (/timed? ?out|deadline exceeded/i.test(message)) {
    return { reason: 'timeout', retryable: true, retryAfterMs, message }
  }
  return { reason: 'unknown', retryable: false, retryAfterMs, message }
}
