import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { CertificateAuthority } from './ca.js'

/**
 * The CA either exists or says why not — never half of one.
 *
 * `openssl` is an external binary, so this suite has to tolerate its absence.
 * The contract that matters is the same in both cases: a caller can tell which
 * situation it is in *before* it starts routing traffic, because a proxy that
 * quietly claims to intercept and then fails every TLS handshake takes the
 * network away from the task it was supposed to record.
 */
test('the certificate authority mints a CA or reports the gap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0kay-ca-'))
  const ca = new CertificateAuthority(dir)
  try {
    const bundle = await ca.ensure()
    if (!bundle) {
      assert.match(String(ca.reason), /HTTPS interception is off/)
      assert.equal(ca.certPath, null)
      return
    }
    assert.equal(ca.certPath, bundle.certPath)
    assert.ok(fs.existsSync(bundle.certPath), 'the CA certificate must be on disk')
    assert.ok(fs.existsSync(bundle.keyPath), 'the CA key must be on disk')
    assert.match(fs.readFileSync(bundle.certPath, 'utf8'), /BEGIN CERTIFICATE/)
    assert.equal(ca.reason, null, 'a working CA reports no gap')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('a leaf certificate is issued per host and cached', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0kay-ca-'))
  const ca = new CertificateAuthority(dir)
  try {
    const bundle = await ca.ensure()
    if (!bundle) return // openssl unavailable; the previous test pins that case.
    const first = await ca.leafFor('example.test')
    assert.ok(first, 'a CA that exists must be able to sign')
    assert.match(first!.cert, /BEGIN CERTIFICATE/)
    assert.match(first!.key, /BEGIN .*PRIVATE KEY/)
    const second = await ca.leafFor('example.test')
    // Same object, not an equivalent one: re-signing per handshake would cost
    // an openssl invocation on every request.
    assert.equal(second, first)
    const other = await ca.leafFor('other.test')
    assert.notEqual(other!.cert, first!.cert, 'a different host gets a different certificate')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
