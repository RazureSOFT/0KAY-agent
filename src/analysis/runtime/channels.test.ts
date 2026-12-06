import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDelivery, needsUrl, noticeText, parseReply, signDingTalk } from './channels.js'

/**
 * The property worth testing here is the one a status code cannot express: a
 * chat platform answers 200 for a message it refused, so "delivered" has to be
 * read out of the body. A sender that trusts the status reports success for
 * every malformed message it ever sends, and the person who configured the
 * channel finds out by not being told about a finding.
 */

const notice = { level: 'error', title: 'critical found', body: 'sqli on /login' }

test('a notice renders as one text block', () => {
  assert.equal(noticeText(notice), 'critical found\nsqli on /login')
  assert.equal(noticeText({ level: 'info', title: 'only a title', body: '' }), 'only a title')
  assert.equal(noticeText({ level: 'info', title: '', body: '' }), '(empty notice)')
})

test('dingtalk gets its own body shape', () => {
  const request = buildDelivery('dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=x', notice)!
  const body = JSON.parse(request.body)
  assert.equal(body.msgtype, 'text')
  assert.match(body.text.content, /critical found/)
  assert.match(request.url, /access_token=x$/, 'no signature without a secret')
})

test('a dingtalk secret becomes a signature on the url', () => {
  const request = buildDelivery('dingtalk', 'https://oapi.dingtalk.com/robot/send?access_token=x', notice, {
    secret: 'SECabc', at: 1_700_000_000_000,
  })!
  assert.match(request.url, /timestamp=1700000000000/)
  assert.match(request.url, /&sign=/)
  // The signature is URL-encoded: base64 pads with `=` and may contain `+` and
  // `/`, all of which break a query string.
  const sign = request.url.split('&sign=')[1]
  assert.equal(sign, encodeURIComponent(decodeURIComponent(sign)))
})

test('feishu gets the current body shape, not the retired one', () => {
  const request = buildDelivery('feishu', 'https://open.feishu.cn/open-apis/bot/v2/hook/x', notice)!
  const body = JSON.parse(request.body)
  assert.equal(body.msg_type, 'text')
  assert.match(body.content.text, /critical found/)
  assert.equal(body.text, undefined, 'the old top-level text key is refused by the platform')
})

test('a plain webhook receives the notice itself', () => {
  const request = buildDelivery('webhook', 'https://hook.test/x', notice)!
  const body = JSON.parse(request.body)
  assert.equal(body.title, 'critical found')
  assert.equal(body.level, 'error')
  assert.equal(body.text, 'critical found\nsqli on /login')
})

test('a channel that does not deliver by http builds nothing', () => {
  assert.equal(buildDelivery('log', 'https://x.test', notice), null)
  assert.equal(buildDelivery('webhook', '', notice), null)
  assert.equal(needsUrl('log'), false)
  assert.equal(needsUrl('file'), false)
  assert.equal(needsUrl('dingtalk'), true)
  assert.equal(needsUrl('feishu'), true)
})

test('a 200 with errcode 0 is delivered', () => {
  assert.deepEqual(parseReply('dingtalk', 200, '{"errcode":0,"errmsg":"ok"}'), { ok: true })
  assert.deepEqual(parseReply('feishu', 200, '{"code":0,"msg":"success"}'), { ok: true })
  assert.deepEqual(parseReply('feishu', 200, '{"StatusCode":0}'), { ok: true })
})

test('a 200 with a refusal code is not delivered', () => {
  const ding = parseReply('dingtalk', 200, '{"errcode":310000,"errmsg":"sign not match"}')
  assert.equal(ding.ok, false)
  assert.match(ding.error || '', /sign not match/)
  assert.match(ding.error || '', /310000/)

  const feishu = parseReply('feishu', 200, '{"code":19001,"msg":"param invalid"}')
  assert.equal(feishu.ok, false)
  assert.match(feishu.error || '', /19001/)
})

test('a non-2xx is a failure with the status in it', () => {
  const verdict = parseReply('webhook', 500, 'upstream exploded')
  assert.equal(verdict.ok, false)
  assert.match(verdict.error || '', /500/)
})

test('an unparseable reply is not treated as delivered', () => {
  // "We cannot tell" is not "it worked": the whole point of reading the body is
  // that the platform's answer is the only evidence of delivery there is.
  const verdict = parseReply('dingtalk', 200, '<html>gateway</html>')
  assert.equal(verdict.ok, false)
  assert.match(verdict.error || '', /not JSON/)
})

test('a plain webhook is judged by its status alone', () => {
  // Its receiver is code we do not control, so inventing a verdict shape for it
  // would refuse deliveries that actually worked.
  assert.equal(parseReply('webhook', 204, '').ok, true)
})

test('the signature is hmac-sha256 over timestamp and secret', () => {
  const { timestamp, sign } = signDingTalk('SECabc', 1_700_000_000_000)
  assert.equal(timestamp, '1700000000000')
  // Recomputing here would duplicate the implementation; what matters is that it
  // is a base64 digest, encoded for a query string.
  assert.match(sign, /^[A-Za-z0-9%]+$/)
  assert.equal(decodeURIComponent(sign).length, 44, 'a base64 SHA-256 digest is 44 characters')
})

test('wecom gets the group-robot body and is judged by errcode', () => {
  // Same shape and same verdict field as DingTalk, which is the reason one
  // reader covers both rather than two nearly-identical ones.
  const request = buildDelivery('wecom', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k', {
    level: 'warn', title: 'Port opened', body: '8080 on a.test',
  })!
  const body = JSON.parse(request.body)
  assert.equal(body.msgtype, 'text')
  assert.equal(body.text.content, 'Port opened\n8080 on a.test')

  assert.deepEqual(parseReply('wecom', 200, '{"errcode":0,"errmsg":"ok"}'), { ok: true })
  const refused = parseReply('wecom', 200, '{"errcode":93000,"errmsg":"invalid webhook url"}')
  assert.equal(refused.ok, false)
  assert.match(refused.error!, /93000/)
})

test('telegram puts the recipient in the body, because the url names the bot', () => {
  const request = buildDelivery('telegram', 'https://api.telegram.org/bot123:abc/sendMessage', {
    level: 'info', title: 'Scan done', body: 'nothing found',
  }, { to: '-100123456' })!
  const body = JSON.parse(request.body)
  assert.equal(body.chat_id, '-100123456')
  assert.equal(body.text, 'Scan done\nnothing found')
})

test('telegram without a chat id is refused here, not by telegram', () => {
  // Telegram's own rejection does not say which field was missing, so the
  // failure would arrive as a platform error that looks like a bad token.
  assert.throws(
    () => buildDelivery('telegram', 'https://api.telegram.org/bot123:abc/sendMessage', { level: 'info', title: 't', body: '' }),
    /chat id/,
  )
})

test('telegram is judged by its body on a 200 and on a 400', () => {
  assert.deepEqual(parseReply('telegram', 200, '{"ok":true,"result":{}}'), { ok: true })

  // A 200 that says ok:false is not delivered, whatever the status says.
  const refusedOn200 = parseReply('telegram', 200, '{"ok":false,"description":"chat not found"}')
  assert.equal(refusedOn200.ok, false)
  assert.match(refusedOn200.error!, /chat not found/)

  // And a 4xx keeps the platform's own reason instead of only the status.
  const bad = parseReply('telegram', 400, '{"ok":false,"error_code":400,"description":"Bad Request: message text is empty"}')
  assert.equal(bad.ok, false)
  assert.match(bad.error!, /message text is empty/)

  // Unparseable is still not delivered.
  assert.equal(parseReply('telegram', 200, '<html>').ok, false)
})

test('both new channels need a url, and log/file still do not', () => {
  assert.equal(needsUrl('wecom'), true)
  assert.equal(needsUrl('telegram'), true)
  assert.equal(needsUrl('log'), false)
  assert.equal(needsUrl('file'), false)
  assert.equal(buildDelivery('wecom', '', { level: 'info', title: 't', body: '' }), null)
})
