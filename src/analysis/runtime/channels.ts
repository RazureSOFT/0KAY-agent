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

export type ChannelKind = 'log' | 'webhook' | 'file' | 'dingtalk' | 'feishu' | 'wecom' | 'telegram'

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
  options: { secret?: string; at?: number; to?: string } = {},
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
  if (kind === 'wecom') {
    // The group-robot webhook: same `msgtype`/`text.content` shape and the same
    // `errcode` verdict as DingTalk, which is why one reply reader covers both.
    // The key lives in the url the user was given, so nothing else is needed.
    return { url: target, body: JSON.stringify({ msgtype: 'text', text: { content: text } }) }
  }
  if (kind === 'telegram') {
    // Telegram is the one channel where the recipient is not part of the
    // endpoint: the url names the bot, and the chat has to be in the body. A
    // request without it is refused by Telegram with a message that does not
    // say which field was missing, so it is refused here instead.
    const chat = String(options.to || '').trim()
    if (!chat) throw new Error('the telegram channel needs a chat id: pass `to`')
    return {
      url: target,
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    }
  }
  // A plain webhook gets the notice itself: the receiver is code we do not
  // control, and inventing a platform shape for it would be a guess.
  return { url: target, body: JSON.stringify({ ...notice, text }) }
}

/**
 * Did the platform take it?
 *
 * A 2xx is necessary and not sufficient for the chat platforms. Anything
 * unparseable counts as failure, because "we cannot tell" is not "delivered".
 */
export function parseReply(kind: ChannelKind, status: number, raw: string): { ok: boolean; error?: string } {
  const body = String(raw || '')
  if (kind === 'telegram') {
    // Telegram puts the reason in the body on 4xx too, so the status alone
    // would throw away the only useful part. And `ok` is the verdict even on a
    // 200, which is why the status is not read as the answer here.
    let parsed: any
    try {
      parsed = JSON.parse(body)
    } catch {
      parsed = null
    }
    if (parsed && parsed.ok === true && status >= 200 && status < 300) return { ok: true }
    const reason = parsed?.description || (parsed ? JSON.stringify(parsed).slice(0, 200) : body.slice(0, 200))
    return { ok: false, error: `telegram refused it (HTTP ${status}): ${reason}` }
  }
  if (status < 200 || status >= 300) {
    return { ok: false, error: `HTTP ${status}: ${body.slice(0, 200)}` }
  }
  if (kind !== 'dingtalk' && kind !== 'feishu' && kind !== 'wecom') return { ok: true }
  let parsed: any
  try {
    parsed = JSON.parse(body)
  } catch {
    return { ok: false, error: `the platform answered ${status} with something that is not JSON: ${body.slice(0, 200)}` }
  }
  // DingTalk and WeCom: {errcode, errmsg}. Feishu: {code, msg} on the current
  // webhook, {StatusCode, StatusMessage} on the older one.
  const code = parsed.errcode ?? parsed.code ?? parsed.StatusCode
  if (code === 0 || code === '0') return { ok: true }
  const message = parsed.errmsg || parsed.msg || parsed.StatusMessage || JSON.stringify(parsed).slice(0, 200)
  return { ok: false, error: `the platform refused it (code ${code}): ${message}` }
}

/** Which kinds need a url before the notice can be delivered. */
export function needsUrl(kind: ChannelKind): boolean {
  return kind === 'webhook' || kind === 'dingtalk' || kind === 'feishu' || kind === 'wecom' || kind === 'telegram'
}
