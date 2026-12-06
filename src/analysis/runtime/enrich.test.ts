import test from 'node:test'
import assert from 'node:assert/strict'
import { Enricher, extractTitle, type EnrichResult } from './enrich.js'

/**
 * The engine is tested with the network injected out, which is the only way to
 * assert anything about *when* it probes: a test that opens sockets is testing
 * the resolver, not the queue, the cooldown or the gate.
 */

function harness(over: Partial<ConstructorParameters<typeof Enricher>[0]> = {}) {
  const asked: string[] = []
  const results: EnrichResult[] = []
  const enricher = new Enricher({
    resolve: async (host) => {
      asked.push(`dns:${host}`)
      return { a: ['10.0.0.1'], aaaa: [], cname: [] }
    },
    probe: async (url) => {
      asked.push(`http:${url}`)
      return { status: 200, title: 'Login', contentLength: 120, server: 'nginx' }
    },
    ...over,
  })
  const sink = (result: EnrichResult) => { results.push(result) }
  return { enricher, asked, results, sink }
}

test('a hostname is resolved and an address is an observation', async () => {
  const { enricher, asked, results, sink } = harness()
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a1', host: 'api.example.test' }, sink), true)
  await enricher.drain()

  assert.deepEqual(asked, ['dns:api.example.test'])
  assert.equal(results.length, 1)
  assert.equal(results[0].kind, 'dns')
  assert.deepEqual(results[0].detail.a, ['10.0.0.1'])
  assert.deepEqual(results[0].observations, [{ kind: 'dns', value: '10.0.0.1' }])
})

test('a web asset reports status, title and server', async () => {
  const { enricher, results, sink } = harness()
  enricher.enqueue({ kind: 'http', key: 'a2', url: 'https://app.example.test/' }, sink)
  await enricher.drain()

  assert.equal(results.length, 1)
  assert.equal(results[0].detail.status, 200)
  assert.equal(results[0].detail.title, 'Login')
  assert.deepEqual(results[0].observations, [
    { kind: 'http', name: 'title', value: 'Login' },
    { kind: 'header', name: 'server', value: 'nginx' },
  ])
})

test('the same asset is not probed twice inside the cooldown', async () => {
  const { enricher, asked, sink } = harness({ cooldownMs: 60_000, now: () => 1_000 })
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a1', host: 'x.test' }, sink), true)
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a1', host: 'x.test' }, sink), false)
  await enricher.drain()
  assert.deepEqual(asked, ['dns:x.test'])
  assert.equal(enricher.stats().skipped, 1)
})

test('the cooldown expires', async () => {
  let clock = 0
  const { enricher, asked, sink } = harness({ cooldownMs: 1000, now: () => clock })
  enricher.enqueue({ kind: 'dns', key: 'a1', host: 'x.test' }, sink)
  await enricher.drain()
  clock = 1001
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a1', host: 'x.test' }, sink), true)
  await enricher.drain()
  assert.deepEqual(asked, ['dns:x.test', 'dns:x.test'])
})

test('an intercept rule stops the probe before it leaves', async () => {
  const { enricher, asked, results, sink } = harness({
    gate: () => ({ allow: false, reason: 'r1: host is out of scope' }),
  })
  enricher.enqueue({ kind: 'http', key: 'a3', url: 'https://blocked.test/' }, sink)
  await enricher.drain()

  assert.deepEqual(asked, [], 'the gate runs before the network, not after')
  assert.equal(results.length, 1)
  assert.match(results[0].error || '', /out of scope/)
  assert.equal(enricher.stats().failed, 1)
})

test('a probe that throws becomes an error result, not a rejected queue', async () => {
  const { enricher, results, sink } = harness({
    probe: async () => { throw new Error('ECONNREFUSED') },
  })
  enricher.enqueue({ kind: 'http', key: 'a4', url: 'http://down.test/' }, sink)
  await enricher.drain()

  assert.equal(results.length, 1)
  assert.match(results[0].error || '', /ECONNREFUSED/)
  // And the engine is still usable: one dead host must not stop the next probe.
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a5', host: 'ok.test' }, sink), true)
  await enricher.drain()
  assert.equal(results.length, 2)
})

test('a sink that throws does not take the worker down', async () => {
  const warnings: string[] = []
  const { enricher } = harness({ warn: (message) => warnings.push(message) })
  enricher.enqueue({ kind: 'dns', key: 'a6', host: 'x.test' }, () => { throw new Error('sink bug') })
  await enricher.drain()
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /write-back failed/)
})

test('concurrency is capped, and every job still runs', async () => {
  let live = 0
  let peak = 0
  const seen: string[] = []
  const enricher = new Enricher({
    workers: 2,
    resolve: async (host) => {
      live += 1
      peak = Math.max(peak, live)
      await new Promise((resolve) => setTimeout(resolve, 5))
      seen.push(host)
      live -= 1
      return { a: [], aaaa: [], cname: [] }
    },
  })
  for (let index = 0; index < 6; index++) {
    enricher.enqueue({ kind: 'dns', key: `a${index}`, host: `h${index}.test` }, () => {})
  }
  await enricher.drain()
  assert.equal(seen.length, 6)
  assert.ok(peak <= 2, `peak concurrency was ${peak}`)
})

test('a full queue drops rather than growing without bound', async () => {
  const warnings: string[] = []
  let release: () => void = () => {}
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const enricher = new Enricher({
    workers: 1,
    queueSize: 1,
    resolve: async () => { await blocked; return { a: [], aaaa: [], cname: [] } },
    warn: (message) => warnings.push(message),
  })
  // The first job occupies the worker, the second fills the queue, the third has
  // nowhere to go.
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a1', host: 'a.test' }, () => {}), true)
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a2', host: 'b.test' }, () => {}), true)
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a3', host: 'c.test' }, () => {}), false)
  assert.equal(enricher.stats().pending, 1)
  release()
  await enricher.drain()
  assert.ok(warnings.some((message) => /queue is full/.test(message)))
})

test('a url that is not http is not probed', async () => {
  const { enricher, asked, sink } = harness()
  assert.equal(enricher.enqueue({ kind: 'http', key: 'a7', url: 'file:///etc/passwd' }, sink), false)
  assert.equal(enricher.enqueue({ kind: 'http', key: 'a8', url: 'gopher://x/' }, sink), false)
  assert.deepEqual(asked, [])
})

test('stop takes no new work and lets the queue go', async () => {
  const { enricher, sink } = harness()
  enricher.stop()
  assert.equal(enricher.enqueue({ kind: 'dns', key: 'a9', host: 'x.test' }, sink), false)
})

test('a title is extracted and its entities decoded', () => {
  assert.equal(extractTitle('<html><head><TITLE>  A &amp; B </TITLE></head>'), 'A & B')
  assert.equal(extractTitle('<html><title\n  class="x">Hi</title>'), 'Hi')
  assert.equal(extractTitle('<html>no title</html>'), '')
  // A title longer than a title is clipped rather than carried around.
  assert.equal(extractTitle(`<title>${'x'.repeat(500)}</title>`).length, 200)
})
