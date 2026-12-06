import test from 'node:test';
import assert from 'node:assert/strict';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as tls from 'node:tls';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { once } from 'node:events';
import { TrafficStore, EvidenceStore } from './records.js';
import { RecordingProxy } from './proxy.js';
import { CertificateAuthority } from './ca.js';
import { LlmPool } from './llm.js';
import { resetRuntime, interceptFor, setNotifyTransport } from '../../tools/packages/runtime.js';
import { McpHttpServer } from '../../tools/mcp_server.js';
import { createDefaultRegistry } from '../../tools/tools.js';
import type { ToolContext } from '../../tools/types.js';

const ctx = (sessionId = 'wiring'): ToolContext => ({
  cwd: process.cwd(), taskId: 't', agentType: 'general', sessionId,
}) as ToolContext;

test('the recording proxy forwards, redacts and snapshots an exchange', async () => {
  const target = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.writeHead(201, { 'x-echo': body });
      res.end(`ok:${req.url}`);
    });
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (target.address() as net.AddressInfo).port;
  const store = new TrafficStore();
  const evidence = new EvidenceStore();
  const proxy = new RecordingProxy({ store, evidence });
  const { port } = await proxy.start();

  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, method: 'POST',
      path: `http://127.0.0.1:${targetPort}/hello?x=1`,
      headers: { 'content-type': 'text/plain', authorization: 'Bearer secret' },
    }, (res) => {
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    request.on('error', reject);
    request.end('payload');
  });
  assert.equal(response.status, 201);
  assert.equal(response.body, 'ok:/hello?x=1');

  const rows = store.list({ limit: 10 });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].method, 'POST');
  assert.equal(rows[0].status, 201);
  assert.equal(rows[0].requestBody, 'payload');
  assert.equal(rows[0].requestHeaders.authorization, '[redacted]');
  assert.equal(rows[0].responseBody, 'ok:/hello?x=1');
  const snapshots = evidence.list('traffic');
  assert.equal(snapshots.length, 1);
  assert.equal(evidence.verify(snapshots[0].id).ok, true);

  await proxy.stop();
  await new Promise<void>((resolve) => target.close(() => resolve()));
});

test('a CONNECT tunnel is recorded without claiming to inspect it', async () => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', () => resolve()));
  const echoPort = (echo.address() as net.AddressInfo).port;
  const store = new TrafficStore();
  // Interception is on by default, so the opaque path has to be asked for. It
  // is still the path taken whenever no CA can be minted, and it still has to
  // say so rather than imply the traffic was read.
  const proxy = new RecordingProxy({ store, interceptHttps: false });
  const { port } = await proxy.start();

  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
  const [handshake] = await once(socket, 'data');
  assert.match(String(handshake), /200 Connection Established/);
  socket.write('ping');
  const [echoed] = await once(socket, 'data');
  assert.equal(String(echoed), 'ping');

  const tunnels = store.list({ tag: 'tunnel' });
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0].method, 'CONNECT');
  assert.match(tunnels[0].responseBody, /not inspected/);

  socket.destroy();
  await proxy.stop();
  await new Promise<void>((resolve) => echo.close(() => resolve()));
});

/**
 * The other half of the CONNECT story: when a CA can be minted, the tunnel is
 * terminated and what is inside it is read.
 *
 * This is the test that would have caught interception silently doing nothing —
 * the ledger entry alone would look identical, because a tunnel is recorded
 * either way. Only the decrypted request proves the difference, so the
 * assertions are on the request inside the tunnel, not on the tunnel.
 */
test('HTTPS inside a CONNECT tunnel is decrypted and recorded', async (t) => {
  const caDir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-ca-'));
  const authority = new CertificateAuthority(caDir);
  const bundle = await authority.ensure();
  if (!bundle) {
    // No openssl: the feature is off and says why, which is the designed
    // degradation. Nothing to assert about decryption.
    t.skip(`openssl unavailable: ${authority.reason}`);
    return;
  }
  const leaf = await authority.leafFor('127.0.0.1');
  assert.ok(leaf, 'a leaf should be issued for the host');

  const target = https.createServer({ key: leaf!.key, cert: leaf!.cert }, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`secret:${req.url}`);
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()));
  const targetPort = (target.address() as net.AddressInfo).port;

  const store = new TrafficStore();
  // The target's certificate is signed by this run's own CA, which the process
  // does not otherwise trust — the same wall an internal PKI presents, and the
  // reason `upstreamCa` exists. Verification stays on.
  const proxy = new RecordingProxy({ store, caDir, upstreamCa: bundle.certPath });
  const { port } = await proxy.start();
  try {
    assert.equal(proxy.interceptionGap(), null, proxy.interceptionGap() || '');
    assert.ok(proxy.caCertPath(), 'the client needs a CA to trust');

    const caPem = await fs.readFile(bundle.certPath, 'utf8');
    const body = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\n`);
        socket.once('data', (handshake) => {
          assert.match(String(handshake), /200 Connection Established/);
          const secure = tls.connect({ socket, servername: '127.0.0.1', ca: caPem });
          secure.once('error', reject);
          secure.once('secureConnect', () => {
            secure.write(`GET /inside HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\nConnection: close\r\n\r\n`);
          });
          let raw = '';
          secure.on('data', (chunk) => { raw += chunk; });
          secure.on('end', () => resolve(raw));
        });
      });
      socket.once('error', reject);
    });
    assert.match(body, /secret:\/inside/, 'the decrypted response should come back');

    // The request inside the tunnel is its own row: that is what makes an HTTPS
    // exchange comparable with an HTTP one downstream.
    const rows = store.list({ limit: 20 });
    const inside = rows.find((row) => String(row.url).includes('/inside'));
    assert.ok(inside, `no row for the request inside the tunnel: ${JSON.stringify(rows.map((r) => r.url))}`);
    assert.equal(inside!.method, 'GET');
    assert.equal(inside!.status, 200);
    assert.match(String(inside!.responseBody), /secret:\/inside/);
    assert.ok(inside!.tags?.includes('https'), 'the row should be marked as decrypted HTTPS');

    const tunnel = rows.find((row) => row.method === 'CONNECT');
    assert.ok(tunnel, 'the tunnel itself is still recorded');
    assert.ok(tunnel!.tags?.includes('mitm'));
  } finally {
    await proxy.stop();
    await new Promise<void>((resolve) => target.close(() => resolve()));
    await fs.rm(caDir, { recursive: true, force: true });
  }
});

test('an interception rule decides before the request leaves', async () => {
  resetRuntime();
  const context = ctx('intercept');
  const registry = createDefaultRegistry();
  await registry.get('intercept_rule')!.execute({
    action: 'add', ruleAction: 'block', match: { host: 'blocked.test' }, note: 'test block',
  }, context);

  assert.equal(interceptFor(context, { method: 'GET', url: 'https://blocked.test/x' }).verdict, 'block');
  assert.equal(interceptFor(context, { method: 'GET', url: 'https://ok.test/x' }).verdict, 'prompt');

  const refused = await registry.get('http_request')!.execute({ url: 'https://blocked.test/x' }, context);
  assert.equal(refused.success, false);
  assert.match(refused.error || '', /interception rule/);
  // And it says who refused. Without this the model reads a bare "blocked" as a
  // 403 from the target and spends its turns trying to get around a rule.
  assert.match(refused.error || '', /platform policy, not target defence/);

  const ledger = await registry.get('traffic_log')!.execute({ action: 'list', tag: 'blocked' }, context);
  assert.equal(ledger.data.length, 1);
  assert.equal(ledger.data[0].url, 'https://blocked.test/x');
  resetRuntime();
});

test('notifications reach a webhook or a file, and a failure stays visible', async () => {
  resetRuntime();
  const context = ctx('notify');
  const registry = createDefaultRegistry();
  const bodies: string[] = [];
  setNotifyTransport(async (_url, body) => { bodies.push(body); return { ok: true, status: 200 }; });
  const sent = await registry.get('notify')!.execute({
    action: 'send', title: 'scan finished', body: 'two findings', channel: 'webhook', url: 'https://hook.test/x',
  }, context);
  assert.equal(sent.data.delivered, true);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0], /scan finished/);

  setNotifyTransport(async () => ({ ok: false, status: 500 }));
  const failed = await registry.get('notify')!.execute({
    action: 'send', title: 'second', channel: 'webhook', url: 'https://hook.test/x',
  }, context);
  assert.equal(failed.data.delivered, false);
  assert.match(failed.data.error || '', /500/);

  // A chat platform answers 200 for a message it refused. The notice must not
  // claim delivery on the strength of the status, or the person who configured
  // the channel finds out by not being told about a finding.
  const chat: string[] = [];
  setNotifyTransport(async (_url, body) => {
    chat.push(body);
    return { ok: true, status: 200, body: '{"errcode":310000,"errmsg":"sign not match"}' };
  });
  const refusedByPlatform = await registry.get('notify')!.execute({
    action: 'send', title: 'third', channel: 'dingtalk', url: 'https://oapi.dingtalk.com/robot/send?access_token=x', secret: 'SECabc',
  }, context);
  assert.equal(refusedByPlatform.data.delivered, false);
  assert.match(refusedByPlatform.data.error || '', /sign not match/);

  // And the body it sent was the shape the platform expects, not our own JSON.
  const sentBody = JSON.parse(chat[chat.length - 1] || '{}');
  assert.equal(sentBody.msgtype, 'text');
  assert.match(String(sentBody.text?.content || ''), /third/);
  setNotifyTransport(null);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-notify-'));
  const previous = process.env.AGENT_DATA_DIR;
  process.env.AGENT_DATA_DIR = dir;
  try {
    const filed = await registry.get('notify')!.execute({ action: 'send', title: 'to a file', channel: 'file' }, context);
    assert.equal(filed.data.delivered, true);
    const text = await fs.readFile(path.join(dir, 'notices', 'notices.jsonl'), 'utf8');
    assert.match(text, /to a file/);
  } finally {
    if (previous === undefined) delete process.env.AGENT_DATA_DIR;
    else process.env.AGENT_DATA_DIR = previous;
    await fs.rm(dir, { recursive: true, force: true });
  }
  resetRuntime();
});

test('a traffic archive leaves and comes back through the tool, and a tampered one is refused', async () => {
  resetRuntime();
  const context = ctx('traffic');
  const registry = createDefaultRegistry();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-archive-'));
  try {
    const logged = registry.get('traffic_log')!;
    for (const url of ['https://api.example.com/users', 'https://api.example.com/login', 'https://www.example.com/']) {
      await logged.execute({ action: 'record', method: 'GET', url, status: 200, responseBody: `body of ${url}` }, context);
    }

    const exported = await logged.execute({ action: 'export', hosts: ['api.example.com'], dir }, context);
    assert.equal(exported.data.count, 2, 'exact host match');
    assert.equal(exported.data.file, path.join(dir, 'traffic.json'));

    const imported = await logged.execute({ action: 'import', dir }, context);
    assert.equal(imported.data.imported, 0, 'the same store already holds these rows');
    assert.equal(imported.data.skipped, 2);

    // A restore has to be safe to run twice, and a second run must not double
    // the ledger.
    const before = (await logged.execute({ action: 'stats' }, context)).data.total;
    await logged.execute({ action: 'import', dir }, context);
    assert.equal((await logged.execute({ action: 'stats' }, context)).data.total, before);

    // The archive is a file on disk; anything can edit it. What gets imported
    // becomes evidence, so a digest that no longer matches is a refusal.
    const file = path.join(dir, 'traffic.json');
    const archive = JSON.parse(await fs.readFile(file, 'utf8'));
    archive.exchanges[0].responseBody = 'tampered';
    await fs.writeFile(file, JSON.stringify(archive), 'utf8');
    const refused = await logged.execute({ action: 'import', dir }, context);
    assert.equal(refused.success, false);
    assert.match(String(refused.error), /does not match its digest/);

    // An archive of everything is not a feature; the hosts are the point.
    const empty = await logged.execute({ action: 'export', hosts: [], dir }, context);
    assert.equal(empty.success, false);
    assert.match(String(empty.error), /will not write an archive of everything/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    resetRuntime();
  }
});

test('a channel filter is applied by the engine, and a bad one is refused at the door', async () => {
  resetRuntime();
  const context = ctx('notify');
  const registry = createDefaultRegistry();
  const bodies: string[] = [];
  setNotifyTransport(async (_url, body) => { bodies.push(body); return { ok: true, status: 200 }; });
  const notify = (args: Record<string, any>) => registry.get('notify')!.execute(args, context);

  const set = await notify({ action: 'filter', channel: 'webhook', filter: { min_level: 'warn' } });
  assert.equal(set.data.min_level, 'warn');
  assert.equal(set.data.unrestricted, false);

  // The filter belongs to the channel, so a send does not have to remember it —
  // and a send cannot opt out of it.
  const quiet = await notify({ action: 'send', title: 'scan started', channel: 'webhook', url: 'https://hook.test/x' });
  assert.equal(quiet.data.filtered, true);
  assert.equal(quiet.data.delivered, false);
  assert.equal(bodies.length, 0, 'a filtered notice never reaches the transport');

  const loud = await notify({ action: 'send', level: 'error', title: 'critical found', channel: 'webhook', url: 'https://hook.test/x' });
  assert.equal(loud.data.delivered, true);
  assert.equal(bodies.length, 1);

  // A misspelled floor would degrade to "no gate" and quietly turn a graded
  // channel into a firehose, so the write is refused rather than stored.
  const refused = await notify({ action: 'filter', channel: 'webhook', filter: { min_level: 'severe' } });
  assert.equal(refused.success, false);
  assert.match(String(refused.error), /not a level/);
  const after = await notify({ action: 'stats' });
  assert.equal(after.data.filters.webhook.min_level, 'warn', 'the refused write changed nothing');
  assert.equal(after.data.filtered, 1);
  assert.equal(after.data.failed, 0, 'a filtered notice is not a failure');

  // A task-scoped channel only takes notices that name the task, which is why
  // `send` carries the finding's task at all.
  await notify({ action: 'filter', channel: 'webhook', filter: { task_ids: ['task_a'] } });
  const wrongTask = await notify({ action: 'send', level: 'error', title: 'elsewhere', channel: 'webhook', url: 'https://hook.test/x', task_id: 'task_b' });
  assert.equal(wrongTask.data.filtered, true);
  const rightTask = await notify({ action: 'send', level: 'error', title: 'here', channel: 'webhook', url: 'https://hook.test/x', task_id: 'task_a' });
  assert.equal(rightTask.data.delivered, true);

  // An empty object is the documented way to clear it, and must be a real write.
  const cleared = await notify({ action: 'filter', channel: 'webhook', filter: {} });
  assert.equal(cleared.data.unrestricted, true);
  const afterClear = await notify({ action: 'send', title: 'anything goes now', channel: 'webhook', url: 'https://hook.test/x' });
  assert.equal(afterClear.data.delivered, true);

  setNotifyTransport(null);
  resetRuntime();
});

test('the MCP server requires its token and hides dangerous tools by default', async () => {
  const registry = createDefaultRegistry();
  const server = new McpHttpServer({ registry, context: () => ctx('mcp') });
  const started = await server.start();
  try {
    const unauthorized = await fetch(started.url, {
      method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(unauthorized.status, 401);

    const call = async (method: string, params: Record<string, any> = {}) => {
      const response = await fetch(started.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${started.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      return response.json() as Promise<any>;
    };

    const init = await call('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, '0kay-agent');
    assert.ok(init.result.capabilities.tools);

    const list = await call('tools/list');
    assert.ok(list.result.tools.some((tool: any) => tool.name === 'traffic_log'));
    assert.ok(!list.result.tools.some((tool: any) => tool.name === 'traffic_proxy'), 'dangerous tools are hidden');

    const called = await call('tools/call', { name: 'traffic_log', arguments: { action: 'stats' } });
    assert.equal(called.result.isError, false);

    const unknown = await call('tools/call', { name: 'not-a-tool', arguments: {} });
    assert.equal(unknown.error.code, -32602);

    const blocked = await call('tools/call', { name: 'traffic_proxy', arguments: { action: 'status' } });
    assert.equal(blocked.error.code, -32602, 'a hidden tool is not callable either');
  } finally {
    await server.stop();
  }
});

test('the pool records payloads only when asked, and bounds them', async () => {
  const pool = new LlmPool({ captureLimit: 64 });
  pool.register({ id: 'a', call: async () => 'r'.repeat(200) });
  await pool.complete('p'.repeat(200));
  assert.equal(pool.records()[0].prompt, undefined, 'payload capture is opt-in');
  await pool.complete('p'.repeat(200), true);
  const record = pool.records()[0];
  assert.equal(record.prompt?.length, 64);
  assert.equal(record.response?.length, 64);
  assert.equal(record.capturedTruncated, true);
});
