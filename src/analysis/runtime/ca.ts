/**
 * The certificate authority behind HTTPS recording.
 *
 * A recording proxy can only read an encrypted request if it terminates TLS,
 * and terminating TLS means presenting a certificate the client will accept.
 * That is what this file makes: one local CA, kept on disk, and a leaf
 * certificate per host signed by it. Pointing `SSL_CERT_FILE` (and its four
 * aliases) at the CA is what makes `curl`, Python, git and Node trust the
 * interception without the model having to configure each of them.
 *
 * Three deliberate constraints:
 *
 *   - **It is a real CA on the local disk.** That is a credential: anyone who
 *     can read `ca.key` can impersonate any host to anything that trusts it.
 *     The key is written `0600` where the platform honours it, and the directory
 *     is the agent's own data dir rather than a shared location.
 *   - **`openssl` is required.** Node cannot mint an X.509 certificate, and a
 *     hand-rolled one would be a security-critical blob maintained by hand. When
 *     the binary is missing, `ensure()` returns null and the proxy keeps its
 *     tunnel-only behaviour — degraded and *said to be* degraded, never a
 *     half-working interception that fails closed in a confusing way.
 *   - **Leaf certificates are generated on demand and cached by host.** A CA
 *     signing a certificate per request would spend 200ms per TLS handshake.
 */

import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

export interface CaBundle {
  /** Absolute path to the CA certificate, PEM. This is what clients must trust. */
  certPath: string
  /** Absolute path to the CA private key, PEM. Never hand this to a client. */
  keyPath: string
}

export interface LeafCertificate {
  key: string
  cert: string
}

/** Where `openssl` might be, in the order worth trying. */
function opensslCandidates(): string[] {
  const out: string[] = []
  const configured = (process.env.OKAY_OPENSSL || '').trim()
  if (configured) out.push(configured)
  out.push('openssl')
  if (process.platform === 'win32') {
    const programFiles = process.env.ProgramFiles || 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const localAppData = process.env.LOCALAPPDATA || ''
    out.push(
      path.join(programFiles, 'Git', 'usr', 'bin', 'openssl.exe'),
      path.join(programFilesX86, 'Git', 'usr', 'bin', 'openssl.exe'),
      ...(localAppData ? [path.join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'openssl.exe')] : []),
      path.join(programFiles, 'OpenSSL-Win64', 'bin', 'openssl.exe'),
    )
  } else {
    out.push('/usr/bin/openssl', '/usr/local/bin/openssl', '/opt/homebrew/bin/openssl')
  }
  return out
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stderr: String(stderr || '') }))
        return
      }
      resolve(String(stdout || ''))
    })
  })
}

/** True when the host is an address rather than a name; changes the SAN form. */
function isAddress(host: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')
}

export class CertificateAuthority {
  private bundle: CaBundle | null = null
  private unavailable: string | null = null
  private binary: string | null = null
  private readonly leaves = new Map<string, LeafCertificate>()
  /** Serialises openssl calls: two leaves signed at once race on the serial file. */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly dir: string) {}

  /** Why interception is off, or null when it is available. */
  get reason(): string | null {
    return this.unavailable
  }

  /** The CA certificate path, once `ensure()` has succeeded. */
  get certPath(): string | null {
    return this.bundle?.certPath ?? null
  }

  /**
   * Resolve `openssl` and materialise the CA, or explain why it cannot.
   *
   * Idempotent and safe to call on every proxy start: an existing CA is reused
   * rather than regenerated, because regenerating it would invalidate every
   * client that already trusted the previous one.
   */
  async ensure(): Promise<CaBundle | null> {
    if (this.bundle) return this.bundle
    if (this.unavailable) return null
    try {
      await fs.mkdir(this.dir, { recursive: true })
      this.binary = await this.resolveBinary()
      const keyPath = path.join(this.dir, 'ca.key')
      const certPath = path.join(this.dir, 'ca.crt')
      if (!(await exists(keyPath)) || !(await exists(certPath))) {
        await this.mintCa(keyPath, certPath)
      }
      this.bundle = { keyPath, certPath }
      return this.bundle
    } catch (error: any) {
      this.unavailable = `HTTPS interception is off: ${error?.message || error}`
      return null
    }
  }

  private async resolveBinary(): Promise<string> {
    for (const candidate of opensslCandidates()) {
      try {
        await run(candidate, ['version'])
        return candidate
      } catch {
        continue
      }
    }
    throw new Error('openssl was not found; install it or set OKAY_OPENSSL')
  }

  private async mintCa(keyPath: string, certPath: string): Promise<void> {
    await run(this.binary!, [
      'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '3650', '-nodes',
      '-keyout', keyPath, '-out', certPath,
      '-subj', '/CN=0KAY Recording CA/O=0KAY',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ])
    // A CA private key readable by every account on the machine is the whole
    // risk of this feature; restrict it where the filesystem supports it.
    try {
      await fs.chmod(keyPath, 0o600)
    } catch {
      // Windows ignores the mode; the file inherits the data dir's ACL.
    }
  }

  /**
   * A leaf certificate for one host, signed by the CA.
   *
   * Cached in memory for the process lifetime. The certificate is deliberately
   * long-lived (825 days, the current browser ceiling) so a session does not
   * spend a handshake's worth of time re-signing the same host.
   */
  async leafFor(host: string): Promise<LeafCertificate | null> {
    const bundle = await this.ensure()
    if (!bundle) return null
    const clean = String(host || '').trim().toLowerCase()
    if (!clean) return null
    const cached = this.leaves.get(clean)
    if (cached) return cached

    const operation = this.queue.then(async () => {
      const again = this.leaves.get(clean)
      if (again) return again
      const safe = clean.replace(/[^a-z0-9.-]/g, '_')
      const keyPath = path.join(this.dir, `${safe}.key`)
      const csrPath = path.join(this.dir, `${safe}.csr`)
      const certPath = path.join(this.dir, `${safe}.crt`)
      const extPath = path.join(this.dir, `${safe}.ext`)
      const san = isAddress(clean) ? `IP:${clean}` : `DNS:${clean}`
      await fs.writeFile(extPath, [
        `subjectAltName=${san}`,
        'basicConstraints=CA:FALSE',
        'keyUsage=critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage=serverAuth',
      ].join('\n'), 'utf8')
      await run(this.binary!, [
        'req', '-new', '-newkey', 'rsa:2048', '-sha256', '-nodes',
        '-keyout', keyPath, '-out', csrPath, '-subj', `/CN=${clean}`,
      ])
      await run(this.binary!, [
        'x509', '-req', '-in', csrPath,
        '-CA', bundle.certPath, '-CAkey', bundle.keyPath, '-CAcreateserial',
        '-out', certPath, '-days', '825', '-sha256', '-extfile', extPath,
      ])
      const leaf: LeafCertificate = {
        key: await fs.readFile(keyPath, 'utf8'),
        cert: await fs.readFile(certPath, 'utf8'),
      }
      // The signing request and the extension file are scaffolding: openssl
      // needs them on disk, nothing needs them afterwards. Left behind they
      // accumulate one pair per host in a directory that is otherwise a
      // credential store, which makes "what is in here" harder to answer.
      await Promise.all([csrPath, extPath].map((file) => fs.unlink(file).catch(() => undefined)))
      this.leaves.set(clean, leaf)
      return leaf
    })
    // Keep the chain alive even when this one fails, or every later call inherits
    // a rejected promise and interception stays off for the rest of the session.
    this.queue = operation.catch(() => undefined)
    return operation
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file)
    return true
  } catch {
    return false
  }
}
