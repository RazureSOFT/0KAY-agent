// Platform adapters for the notice channels.
//
// A webhook is a webhook until it is not. DingTalk and Feishu both accept a POST
// and both answer 200 for a message they refused: the verdict is in the body
// (`errcode` / `code`), not in the status. A sender that only looks at the status
// reports "delivered" for every malformed message it ever sends, and the person
// who configured the channel finds out by not being told about a finding.
//
// So a channel here has two jobs, and they are separate on purpose: shape the
// body the platform expects, and read the platform's own verdict back. Neither
// is a transport concern.

import { createHmac } from 'node:crypto'

export type ChannelKind = 'log' | 'webhook' | 'file' | 'dingtalk' | 'feishu'

export interface NoticeLike {
  level: string
  title: string
  body: string
}

export interface DeliveryRequest {
  url: string
  /** The JSON body, already serialised. */
  body: string
}

/** The one-line text both chat platforms render. */
export function noticeText(notice: NoticeLike): string {
  const title = String(notice.title || '').trim()
  const body = String(notice.body || '').trim()
  if (title && body) return `${title}\n${body}`
  return title || body || '(empty notice)'
}

/**
 * DingTalk's signature: HMAC-SHA256 over `timestamp\nsecret`, base64, then
 * URL-encoded into the query string.
 *
 * The timestamp must be the same one sent in the request, so the caller passes
 * it in rather than this reading the clock — a signature that disagrees with the
 * request by a millisecond is a signature the platform rejects.
 */
export function signDingTalk(secret: string, atMs: number): { timestamp: string; sign: string } {
  const timestamp = String(atMs)
  const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64')
  return { timestamp, sign: encodeURIComponent(sign) }
}

/**
 * The request for one notice, or null when the channel does not deliver by HTTP
 * (log and file are handled where the notice is recorded).
 */
export function buildDelivery(
  kind: ChannelKind,
  url: string,
  notice: NoticeLike,
  options: { secret?: string; at?: number } = {},
): DeliveryRequest | null {
  const target = String(url || '').trim()
  if (!target) return null
  // `log` and `file` are recorded where the notice is recorded; they have no
  // request to build. Falling through to the plain-webhook shape for them would
  // invent one.
  if (!needsUrl(kind)) return null
  const text = noticeText(notice)
  if (kind === 'dingtalk') {
    let destination = target
    const secret = String(options.secret || '').trim()
    if (secret) {
      const { timestamp, sign } = signDingTalk(secret, options.at ?? Date.now())
      destination += `${destination.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${sign}`
    }
    return { url: destination, body: JSON.stringify({ msgtype: 'text', text: { content: text } }) }
  }
  if (kind === 'feishu') {
    // `msg_type` / `content.text` is the shape the current webhook accepts; the
    // older `text` key is gone, so sending it returns a 200 with code 19001.
    return { url: target, body: JSON.stringify({ msg_type: 'text', content: { text } }) }
  }
  // A plain webhook gets the notice itself: the receiver is code we do not
  // control, and inventing a platform shape for it would be a guess.
  return { url: target, body: JSON.stringify({ ...notice, text }) }
}

/**
 * Did the platform take it?
 *
 * A 2xx is necessary and not sufficient for the two chat platforms. Anything
 * unparseable counts as failure, because "we cannot tell" is not "delivered".
 */
export function parseReply(kind: ChannelKind, status: number, raw: string): { ok: boolean; error?: string } {
  if (status < 200 || status >= 300) {
    return { ok: false, error: `HTTP ${status}: ${String(raw || '').slice(0, 200)}` }
  }
  if (kind !== 'dingtalk' && kind !== 'feishu') return { ok: true }
  let parsed: any
  try {
    parsed = JSON.parse(String(raw || ''))
  } catch {
    return { ok: false, error: `the platform answered ${status} with something that is not JSON: ${String(raw || '').slice(0, 200)}` }
  }
  // DingTalk: {errcode, errmsg}. Feishu: {code, msg} on the current webhook,
  // {StatusCode, StatusMessage} on the older one.
  const code = parsed.errcode ?? parsed.code ?? parsed.StatusCode
  if (code === 0 || code === '0') return { ok: true }
  const message = parsed.errmsg || parsed.msg || parsed.StatusMessage || JSON.stringify(parsed).slice(0, 200)
  return { ok: false, error: `the platform refused it (code ${code}): ${message}` }
}

/** Which kinds need a url before the notice can be delivered. */
export function needsUrl(kind: ChannelKind): boolean {
  return kind === 'webhook' || kind === 'dingtalk' || kind === 'feishu'
}
