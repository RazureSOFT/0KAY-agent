/**
 * A loopback recording proxy: traffic goes through it, and what went through
 * is written to the ledger and, optionally, to an evidence snapshot.
 *
 * Plain HTTP is recorded in full. HTTPS arrives as a CONNECT tunnel, which is
 * terminated and decrypted when a certificate authority is available — see
 * `ca.ts` for why that needs `openssl`. When it is not available the tunnel is
 * recorded as one opaque entry naming the host and port, and the entry says the
 * contents were not inspected. Claiming to have captured an encrypted request
 * would be worse than not capturing it, so the two cases are distinguishable in
 * the ledger rather than silently identical.
 */
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import * as tls from 'node:tls';
import type { Socket } from 'node:net';
import type { EvidenceStore, TrafficExchange, TrafficStore } from './records.js';
import { CertificateAuthority } from './ca.js';

export interface ProxyOptions {
  store: TrafficStore;
  evidence?: EvidenceStore;
  host?: string;
  port?: number;
  /** Bodies beyond this many bytes are truncated in the ledger. */
  maxBody?: number;
  /**
   * Where the CA lives. Defaults to the agent's data dir, never the working
   * directory: a CA private key dropped into whatever directory the agent was
   * started from would end up inside a repository.
   */
  caDir?: string;
  /** Set false to keep HTTPS as an opaque tunnel even when openssl exists. */
  interceptHttps?: boolean;
  /**
   * Extra PEM bundle to trust when connecting *upstream*.
   *
   * The proxy verifies the server it talks to, which is the right default — it
   * catches a real interception of the operator's own traffic. But an internal
   * PKI or a target with a self-signed certificate fails that check, and those
   * are exactly the hosts worth recording. A path here adds trust; it does not
   * remove it.
   */
  upstreamCa?: string;
  /**
   * Accept any upstream certificate.
   *
   * The blunt version of the above, for a target whose certificate is simply
   * wrong (expired, wrong hostname, self-signed with no CA to add). Off by
   * default because it also hides a genuine MITM, and a ledger that cannot tell
   * "the target is misconfigured" from "someone is intercepting me" is worse
   * evidence than none.
   */
  allowInsecureUpstream?: boolean;
}

interface Tunnel {
  socket: Socket;
  upstream: Socket;
}

export class RecordingProxy {
  private server: http.Server | null = null;
  private tunnels = new Set<Tunnel>();
  private address = { host: '127.0.0.1', port: 0 };
  private recorded = 0;
  private tunnelled = 0;
  private failures = 0;
  private readonly ca: CertificateAuthority;
  private inner: http.Server | null = null;
  /** Handshakes in flight, so `stop()` can drop them with the rest. */
  private readonly handshakes = new Set<Socket>();
  /** The `upstreamCa` bundle, read once at start. */
  private upstreamCaPem: string | null = null;

  constructor(private readonly options: ProxyOptions) {
    this.ca = new CertificateAuthority(options.caDir || path.join(process.env.AGENT_DATA_DIR || './data/agent', 'proxy-ca'));
  }

  /** The CA a client must trust to have its HTTPS read, or null when off. */
  caCertPath(): string | null {
    return this.ca.certPath;
  }

  /** Why HTTPS is still opaque, or null when it is being decrypted. */
  interceptionGap(): string | null {
    return this.ca.reason;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) return this.address;
    if (this.options.upstreamCa) {
      // Read here rather than per request, and fail loudly: an operator who
      // named a bundle and got an unreadable one should not discover it as a
      // series of 502s that look like the target's fault.
      try {
        this.upstreamCaPem = await fs.readFile(this.options.upstreamCa, 'utf8');
      } catch (error: any) {
        throw new Error(`upstreamCa could not be read (${this.options.upstreamCa}): ${error?.message || error}`);
      }
    }
    if (this.options.interceptHttps !== false) {
      // Best effort and awaited: the CA must exist before the first CONNECT
      // arrives, or the first HTTPS request of a session is the one that is not
      // recorded. A failure here is not a start failure — see `ca.ts`.
      await this.ca.ensure();
    }
    const server = http.createServer((req, res) => { void this.forward(req, res, 'http'); });
    server.on('connect', (req, socket, head) => {
      const target = String(req.url || '');
      const host = target.split(':')[0];
      if (this.ca.certPath && host) {
        void this.mitm(req, socket as Socket, head, host, target);
        return;
      }
      this.tunnel(req, socket as Socket, head);
    });
    server.on('clientError', (_error, socket) => {
      if (!socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? 0, this.options.host ?? '127.0.0.1', () => resolve());
    });
    const info = server.address();
    if (!info || typeof info === 'string') throw new Error('proxy did not bind a TCP address');
    this.address = { host: info.address, port: info.port };
    this.server = server;
    // One parser for every decrypted connection. `emit('connection')` hands it a
    // socket that is already a TLSSocket, so the request that comes out is the
    // real one, with its real headers — the alternative, parsing HTTP by hand
    // over the decrypted stream, would reimplement chunked encoding and pipelining.
    this.inner = http.createServer((req, res) => { void this.forward(req, res, 'https'); });
    this.inner.on('clientError', (_error, socket) => {
      if (!socket.destroyed) socket.destroy();
    });
    return this.address;
  }

  async stop(): Promise<void> {
    for (const tunnel of this.tunnels) {
      tunnel.socket.destroy();
      tunnel.upstream.destroy();
    }
    this.tunnels.clear();
    for (const socket of this.handshakes) socket.destroy();
    this.handshakes.clear();
    const inner = this.inner;
    this.inner = null;
    if (inner) await new Promise<void>((resolve) => inner.close(() => resolve()));
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  status(): { running: boolean; host: string; port: number; recorded: number; tunnels: number; failures: number; httpsIntercepted: boolean; caCert: string | null } {
    return {
      running: this.server !== null,
      host: this.address.host,
      port: this.address.port,
      recorded: this.recorded,
      tunnels: this.tunnelled,
      failures: this.failures,
      // Reported rather than assumed: "the proxy is up" and "HTTPS is readable"
      // are different facts, and a caller that needs the second one should be
      // able to see which it has.
      httpsIntercepted: this.ca.certPath !== null,
      caCert: this.ca.certPath,
    };
  }


  private async forward(req: http.IncomingMessage, res: http.ServerResponse, scheme: 'http' | 'https'): Promise<void> {
    const raw = String(req.url || '');
    let target: URL;
    try {
      // A decrypted request arrives in origin form (`/path`), because the client
      // believes it is talking to the host directly. The host header is what
      // puts the authority back.
      target = scheme === 'https' ? new URL(`https://${req.headers.host || ''}${raw}`) : new URL(raw);
    } catch {
      this.fail(res, 400, `proxy needs an absolute URL, got ${raw || '(empty)'}`);
      return;
    }
    if (target.protocol !== `${scheme}:`) {
      this.fail(res, 501, `the recording proxy forwards http and https only, got ${target.protocol}`);
      return;
    }
    const limit = this.options.maxBody ?? 64 * 1024;
    const requestBody = await readBounded(req, limit);
    const headers = hopByHopFree(req.headers, target.host);
    const started = Date.now();

    const upstream = (scheme === 'https' ? https : http).request({
      host: target.hostname,
      port: target.port || (scheme === 'https' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers,
      // SNI is not optional against a shared host: without it the upstream
      // serves its default certificate and the request fails verification.
      ...(scheme === 'https'
        ? {
          servername: target.hostname,
          ...(this.upstreamCaPem ? { ca: this.upstreamCaPem } : {}),
          ...(this.options.allowInsecureUpstream ? { rejectUnauthorized: false } : {}),
        }
        : {}),
    });
    upstream.on('error', (error) => {
      this.failures += 1;
      this.record({
        method: req.method || 'GET', url: target.toString(),
        requestHeaders: req.headers as Record<string, string>, requestBody,
        status: 0, responseBody: `upstream error: ${error.message}`,
        durationMs: Date.now() - started, tags: ['proxy', 'error'],
      });
      this.fail(res, 502, `upstream error: ${error.message}`);
    });
    upstream.on('response', (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      const chunks: Buffer[] = [];
      let size = 0;
      upstreamRes.on('data', (chunk: Buffer) => {
        if (size < limit) {
          const room = limit - size;
          chunks.push(chunk.length <= room ? chunk : chunk.subarray(0, room));
          size += Math.min(chunk.length, room);
        }
        res.write(chunk);
      });
      upstreamRes.on('end', () => {
        res.end();
        this.recorded += 1;
        this.record({
          method: req.method || 'GET', url: target.toString(),
          requestHeaders: req.headers as Record<string, string>, requestBody,
          status: upstreamRes.statusCode || 0,
          responseHeaders: upstreamRes.headers as Record<string, string>,
          responseBody: Buffer.concat(chunks).toString('utf8'),
          durationMs: Date.now() - started,
          tags: scheme === 'https' ? ['proxy', 'https'] : ['proxy'],
        });
      });
    });
    upstream.end(requestBody);
  }

  /**
   * Terminate a CONNECT tunnel and read what is inside it.
   *
   * The client is told the tunnel is established, then handed a TLS handshake
   * against a certificate this proxy signed. From there the decrypted bytes go
   * to the same HTTP parser the plaintext path uses, so a recorded HTTPS request
   * is the same shape as a recorded HTTP one and nothing downstream has to know
   * which it was looking at.
   *
   * A failure *before* the handshake falls back to the opaque tunnel: a proxy
   * that cannot sign a certificate for this host should still carry the traffic,
   * or enabling recording would take the network away from the task.
   *
   * A failure *during* the handshake cannot fall back — the client hello has
   * already been consumed, so there is no plaintext left to tunnel — and the
   * connection is destroyed instead. Leaving it open would be worse than the
   * error: the client would sit waiting for bytes no one is going to send.
   */
  private async mitm(req: http.IncomingMessage, socket: Socket, head: Buffer, host: string, target: string): Promise<void> {
    const port = Number(target.split(':')[1]) || 443;
    let leaf: { key: string; cert: string } | null = null;
    try {
      leaf = await this.ca.leafFor(host);
    } catch {
      leaf = null;
    }
    if (!leaf) {
      this.tunnel(req, socket, head);
      return;
    }
    if (socket.destroyed) return;
    try {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head);
      // One `tls.Server` per connection, carrying that host's certificate.
      // A shared server would need SNI to pick a leaf, and a CONNECT to a bare
      // IP never sends SNI — the per-connection form has no such hole.
      const terminator = tls.createServer({ key: leaf.key, cert: leaf.cert }, (secure) => {
        this.tunnelled += 1;
        this.record({
          method: 'CONNECT', url: `${host}:${port}`,
          requestHeaders: req.headers as Record<string, string>,
          status: 200, tags: ['proxy', 'mitm'],
          responseBody: 'tunnel terminated and decrypted; requests inside are recorded individually',
        });
        this.inner?.emit('connection', secure);
      });
      terminator.on('tlsClientError', () => {
        this.failures += 1;
        if (!socket.destroyed) socket.destroy();
      });
      this.handshakes.add(socket);
      const forget = () => {
        this.handshakes.delete(socket);
        terminator.close();
      };
      socket.on('close', forget);
      terminator.emit('connection', socket);
    } catch (error: any) {
      this.failures += 1;
      if (!socket.destroyed) socket.destroy();
    }
  }

  private tunnel(req: http.IncomingMessage, socket: Socket, head: Buffer): void {
    const [host, portText] = String(req.url || '').split(':');
    const port = Number(portText) || 443;
    const upstream = net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      this.tunnelled += 1;
      this.record({
        method: 'CONNECT', url: `${host}:${port}`,
        requestHeaders: req.headers as Record<string, string>,
        status: 200, tags: ['proxy', 'tunnel'],
        responseBody: 'tunnel established; encrypted contents were not inspected',
      });
    });
    const entry: Tunnel = { socket, upstream };
    this.tunnels.add(entry);
    const drop = () => {
      this.tunnels.delete(entry);
      socket.destroy();
      upstream.destroy();
    };
    upstream.on('error', (error) => {
      this.failures += 1;
      if (!socket.destroyed) socket.end(`HTTP/1.1 502 Bad Gateway\r\n\r\n${error.message}`);
      drop();
    });
    socket.on('error', drop);
    upstream.on('close', drop);
    socket.on('close', drop);
  }

  private fail(res: http.ServerResponse, status: number, message: string): void {
    this.failures += 1;
    if (!res.headersSent) res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(message);
  }

  private record(input: Parameters<TrafficStore['record']>[0]): TrafficExchange {
    const exchange = this.options.store.record(input);
    if (this.options.evidence) {
      this.options.evidence.save({
        findingId: 'traffic',
        kind: 'exchange',
        exchangeId: exchange.id,
        request: { method: exchange.method, url: exchange.url, headers: exchange.requestHeaders },
        response: { status: exchange.status, headers: exchange.responseHeaders, body: exchange.responseBody },
        note: 'recorded by the loopback proxy',
      });
    }
    return exchange;
  }
}

function readBounded(stream: NodeJS.ReadableStream, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      if (size >= limit) return;
      const room = limit - size;
      chunks.push(chunk.length <= room ? chunk : chunk.subarray(0, room));
      size += Math.min(chunk.length, room);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    stream.on('error', reject);
  });
}

const HOP_BY_HOP = new Set([
  'connection', 'proxy-connection', 'keep-alive', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

function hopByHopFree(headers: http.IncomingHttpHeaders, host: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'host') continue;
    out[name] = value;
  }
  out.host = host;
  return out;
}
