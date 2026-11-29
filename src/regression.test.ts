import test from 'node:test';
import assert from 'node:assert/strict';
import * as grpc from '@grpc/grpc-js';
import * as loader from '@grpc/proto-loader';
import * as http from 'node:http';
import { Agent, formatTodoList } from './agent/agent.js';
import { MocrProvider } from './provider/mocr.js';
import { ShellTool, ComputerUseTool, BrowserTool, DocumentTool, SlidesTool, ResearchTool, resolveResearchSrc, appleScriptForKey, linuxKeyExpression } from './tools/tools.js';
import { posixInput } from './tools/posix_native.js';
import { buildDocx, buildPptx } from './tools/office.js';
import * as fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { ApprovalManager } from './task/approvals.js';
import { QuestionManager } from './task/questions.js';
import { classifyFailure } from './provider/failure.js';
import { resolveRetryOptions, retryDelayMs, streamIdleTimeoutMs, shouldRetry } from './provider/retry.js';
import { ContextLedger } from './context/ledger.js';
import { authorized, setPluginIdentity } from './connection.js';

const tick = () => new Promise(resolve => setImmediate(resolve));

// `permission_mode:'full_access'` is only a request; the operator's saved
// setting has to agree before the agent stops asking (Agent.fullAccessGranted).
// Tests that dispatch a tool outside DEFAULT_AUTO_APPROVE_TOOLS must grant that
// blanket too, or they block on an approval prompt nobody can answer — for the
// full ten-minute timeout, which is why the suite used to look like it hung.
//
// The setting is written directly rather than through applySettings(): that
// call ends in applyToolToggles(), which replaces the whole tool registry and
// would throw away a test's `(agent as any).tools.call` mock.
const fullAccess = (agent: Agent) => {
  (agent as any).settings.always_allow_tools = '*';
  return { permission_mode: 'full_access' };
};

test('inbound authentication rejects missing credentials and accepts issued identity only', () => {
  const keys = ['CORE_PAIR_TOKEN', 'CORE_API_TOKEN', 'AGENT_GRPC_TOKEN'];
  const saved = keys.map(key => process.env[key]);
  try {
    keys.forEach(key => delete process.env[key]);
    setPluginIdentity('', '');
    assert.equal(authorized({ metadata: { get: () => [] } }), false);
    setPluginIdentity('agent', 'test-agent-identity');
    assert.equal(authorized({ metadata: { get: () => ['Bearer wrong'] } }), false);
    assert.equal(authorized({ metadata: { get: () => ['Bearer test-agent-identity'] } }), true);
  } finally {
    setPluginIdentity('', '');
    keys.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
  }
});

test('computeruse is disabled by default and screenshot output becomes visual model input', async () => {
  const agent = new Agent();
  assert.equal((await agent.runDirect('computeruse', '{"action":"screenshot"}')).success, false);
  const images: any[] = [];
  const value = (agent as any).desktopResult('computeruse', { success: true, data: { base64: 'FAKE', mime: 'image/png', width: 1920, height: 1080 } }, images);
  assert.equal(value.data.base64, undefined);
  assert.equal(images[1].imageUrl, 'data:image/png;base64,FAKE');
  assert.match(images[0].text, /1920x1080/);
});

test('computeruse live view is gated and reports status without capturing', async () => {
  const agent = new Agent();
  const status = JSON.parse((await agent.runDirect('computeruse_status', '{}')).result);
  assert.equal(status.enabled, false);
  assert.equal(status.supported, ['win32', 'darwin', 'linux'].includes(process.platform));
  const frame = JSON.parse((await agent.runDirect('computeruse_frame', '{}')).result);
  assert.equal(frame.running, false);
  assert.equal(frame.enabled, false);
  assert.equal(frame.image, '');
});

test('posix native input backend initialises without throwing', () => {
  const native = posixInput();
  assert.ok(native === null || typeof native.click === 'function');
});

test('concurrency queues tasks; cancelling queued and running tasks preserves terminal state', async () => {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  agent.applySettings({ model_id: 'mock', max_concurrent_tasks: 1 });
  const gates: Array<() => void> = [];
  (agent as any).mocr = { async *generate() {
    await new Promise<void>(resolve => gates.push(resolve));
    yield { chunk: 'done', done: true };
  }};
  const first = agent.executeTask('first', 'first');
  const firstRejected = assert.rejects(first, /cancelled/);
  const second = agent.executeTask('second', 'second');
  const secondRejected = assert.rejects(second, /cancelled/);
  while (gates.length === 0) await tick();
  assert.equal(agent.getTaskManager().getTask('first')?.state, 'RUNNING');
  assert.equal(agent.getTaskManager().getTask('second')?.state, 'PENDING');
  assert.equal(gates.length, 1);
  agent.getTaskManager().cancelTask('second');
  agent.getTaskManager().cancelTask('first');
  gates[0]();
  await Promise.all([firstRejected, secondRejected]);
  assert.equal(agent.getTaskManager().getTask('first')?.state, 'CANCELLED');
  assert.equal(agent.getTaskManager().getTask('second')?.state, 'CANCELLED');
});

test('iteration exhaustion and model failure are FAILED, not DONE', async () => {
  for (const failure of ['transport', 'finish']) {
    const agent = new Agent();
    (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
    agent.applySettings({ model_id: 'mock', max_iterations: 1 });
    (agent as any).mocr = { async *generate() {
      if (failure === 'transport') throw new Error('unavailable');
      if (failure === 'finish') yield { done: true, finishReason: 'FINISH_REASON_ERROR' };
      else yield { done: true, toolCalls: [{ id: 'c', name: 'missing', arguments: '{}' }] };
    }};
    await assert.rejects(agent.executeTask(failure, 'test',undefined,{permission_mode:'full_access'}));
    assert.equal(agent.getTaskManager().getTask(failure)?.state, 'FAILED');
  }
});

test('native tool history survives real gRPC serialization; cancellation stops stream', async () => {
  const definition = loader.loadSync('../proto/mocr/v1/mocr.proto', { keepCase: false, defaults: true, enums: String });
  const pkg: any = grpc.loadPackageDefinition(definition);
  const server = new grpc.Server();
    let received: any;
  server.addService(pkg.mocr.v1.MocrService.service, {
    Generate(call: any) {
      received = call.request;
      call.write({ chunk: 'ok' });
      call.write({ done: true, finishReason: 'FINISH_REASON_STOP' });
      call.end();
    },
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, port) => err ? reject(err) : resolve(port)));
  try {
    const provider = new MocrProvider({ grpcAddress: `127.0.0.1:${port}` });
    provider.recorder.record = async () => {};
    const chunks = [];
    for await (const chunk of provider.generate({ modelId: 'mock', baseUrl: 'http://mock', apiKey: 'mock', messages: [
      { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'read', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'c', content: 'result' },
    ] })) chunks.push(chunk);
    assert.equal(received.messages[0].toolCalls[0].functionName, 'read');
    assert.equal(received.messages[0].toolCalls[0].type, 'function');
    assert.equal(received.messages[1].toolCallId, 'c');
    assert.equal(chunks.at(-1)?.done, true);
    const abort = new AbortController();
    abort.abort(new Error('cancelled'));
    await assert.rejects(async () => {
      for await (const chunk of provider.generate({ modelId: 'mock', baseUrl: 'http://mock', apiKey: 'mock', messages: [], signal: abort.signal })) void chunk;
    }, /cancelled/);
  } finally {
    server.forceShutdown();
  }
});

test('credentials follow model ownership and refresh after config changes', async () => {
  const original = globalThis.fetch;
  let key = 'first-key';
  globalThis.fetch = async () => new Response(JSON.stringify({ default_provider_id: 'a', providers: [
    { id: 'a', provider: 'openai', enabled: true, models: ['model-a'], api_key: 'wrong', base_url: 'http://a' },
    { id: 'b', provider: 'other', enabled: true, models: ['model-b'], api_key: key, base_url: 'http://b' },
  ] }));
  try {
    const provider: any = new MocrProvider({ grpcAddress: 'unused' });
    assert.equal((await provider.resolveCredentials('model-b')).apiKey, 'first-key');
    key = 'updated-key';
    assert.equal((await provider.resolveCredentials('model-b')).apiKey, 'updated-key');
    await assert.rejects(provider.resolveCredentials('unknown'), /No enabled provider/);
  } finally { globalThis.fetch = original; }
});

test('a synchronous subtask shares the parent slot without deadlocking at limit one', async () => {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  agent.applySettings({ model_id: 'mock', max_concurrent_tasks: 1 });
  let parentTurns = 0;
  (agent as any).mocr = { async *generate(request: any) {
    // Match on who is asking, not on how long their history is. The request
    // carries a trailing volatile block (iteration counter, todo list, ledger) so
    // `messages.length === 1` no longer means "first turn" — it never really did,
    // it only happened to hold while the system prompt carried that text instead.
    if (request.messages[0].content === 'parent' && parentTurns++ === 0) {
      yield { done: true, toolCalls: [{ id: 'child', name: 'task', arguments: JSON.stringify({ prompt: 'child' }) }] };
    } else yield { chunk: 'completed', done: true };
  }};
  assert.equal(await agent.executeTask('parent', 'parent',undefined,fullAccess(agent)), 'completed');
  assert.equal(agent.getTaskManager().getAllTasks().length, 2);
  assert.ok(agent.getTaskManager().getAllTasks().every(task => task.state === 'DONE'));
});

test('Windows shell runs Python with UTF-8 output', { skip: process.platform !== 'win32' }, async () => {
  const result = await new ShellTool().execute({ command: 'python -c "print(chr(0x2705))"' }, { cwd: process.cwd(), taskId: 'encoding-test', agentType: 'code', todo: [] });
  assert.equal(result.success, true, result.error);
  assert.equal(result.data.stdout.trim(), '✅');
});

test('execution continues beyond the old iteration setting', async () => {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  agent.applySettings({ model_id: 'mock', max_iterations: 1 });
  let iterations = 0;
  (agent as any).mocr = { async *generate(request: any) {
    if (request.toolChoice === 'none' || iterations++>=12) yield {chunk:'completed',done:true};
    else yield { done: true, toolCalls: [{ id: `c${iterations}`, name: 'missing', arguments: '{}' }] };
  }};
  assert.equal(await agent.executeTask('budget', 'test',undefined,fullAccess(agent)),'completed');
  assert.ok(iterations>10);
});

test('per-turn workspace, model and thinking override global settings', async () => {
  const agent = new Agent();
  agent.applySettings({model_id:'global-model'});
  let request: any;
  let selected = false;
  (agent as any).mocr = {
    async chooseModels(_prompt: string, thinking: boolean, difficulty: number) { selected = true; assert.equal(thinking,true); assert.equal(difficulty,1); return 'auto-model'; },
    async *generate(value: any) { if(value.toolChoice!=='none')request = value; yield {chunk:'ok',done:true}; },
  };
  await agent.executeTask('overrides','test','general',{workdir:process.cwd(),model_id:'chosen-model',thinking_intensity:'high'});
  assert.equal(request.modelId,'chosen-model'); assert.equal(request.thinking,true);
  assert.ok(request.systemPrompt.includes(process.cwd()));
  await agent.executeTask('auto','test','general',{model_id:'MOCR',thinking_intensity:'max'});
  assert.equal(selected,true); assert.equal(request.modelId,'auto-model');
  await agent.executeTask('continuous','test','general',{model_id:'chosen-model',thinking_intensity:'83.7'});
  assert.ok(Math.abs(request.difficultyHint-0.837)<1e-12);assert.equal(request.thinking,true);
  await agent.executeTask('zero','test','general',{model_id:'chosen-model',thinking_intensity:'0'});
  assert.equal(request.difficultyHint,0);assert.equal(request.thinking,false);
  await agent.executeTask('off','test','general',{model_id:'chosen-model',thinking_intensity:'off'});
  assert.equal(request.thinking,false);
  await agent.executeTask('low','test','general',{model_id:'chosen-model',thinking_intensity:'low'});
  assert.equal(request.thinking,true);assert.equal(request.difficultyHint,0.2);
  await assert.rejects(agent.executeTask('bad-path','test','general',{workdir:'Z:/nonexistent-workspace-0kay'}));
});

test('workspace browser and host sampling return real executor information', async () => {
  const agent=new Agent();
  const response=await agent.runDirect('workspace_browse',JSON.stringify({path:process.cwd()}));
  assert.equal(response.success,true,response.error);
  const directory=JSON.parse(response.result);
  assert.equal(directory.path,process.cwd());
  assert.ok(directory.directories.some((entry:any)=>entry.name==='src'));
  const host=await agent.runDirect('host_status','{}');
  const usage=JSON.parse(host.result);
  assert.ok(usage.cpu_percent>=0 && usage.cpu_percent<=100);
  assert.ok(usage.memory_percent>=0 && usage.memory_percent<=100);
});

test('browsing a folder that does not exist yet falls back instead of failing', async () => {
  // The build workspace is `<home>/0kay-agent/<project>/`, and that root does
  // not exist until the first build makes it. Opening the picker on it used to
  // fail with `ENOENT: no such file or directory, scandir ...0kay-agent`, which
  // reads as a broken file manager rather than a folder that is not there yet.
  const agent = new Agent();
  const doomed = `definitely-not-created-yet-${Date.now()}`;
  const missing = path.join(os.homedir(), doomed, 'nested');
  const response = await agent.runDirect('workspace_browse', JSON.stringify({ path: missing }));
  assert.equal(response.success, true, response.error);
  const reply = JSON.parse(response.result);
  assert.ok(reply.path, 'the picker needs a real folder to show');
  assert.ok(!reply.path.includes(doomed), 'it must fall back to an existing ancestor');
  assert.equal(reply.requested, missing, 'the reply still names what was asked for');
  // The missing list is the segments between the folder shown and the one asked
  // for — checked by rebuilding the path rather than by naming names, so this
  // does not depend on whether `0kay-agent` happens to exist on this machine.
  assert.deepEqual(reply.missing, [doomed, 'nested']);
  assert.equal(path.join(reply.path, ...reply.missing), missing, 'shown path + missing segments = requested path');
  assert.ok(reply.build_root.endsWith('0kay-agent'));
  assert.ok(Array.isArray(reply.directories));
});

test('workspace_admin manages dsh-style workspaces and tasks resolve them', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-workspaces-'));
  process.env.AGENT_DATA_DIR = path.join(dir, 'data');
  try {
    const agent = new Agent();
    agent.applySettings({ model_id: 'mock' });
    (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
    const created = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'create', path: dir, title: 'Demo App' }))).result);
    assert.ok(created.workspace.id);
    assert.equal(created.workspace.title, 'Demo App');
    assert.equal(created.workspace.path, await fs.realpath(dir));
    const listed = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'list' }))).result);
    assert.equal(listed.workspaces.length, 1);
    assert.equal(listed.workspaces[0].exists, true);
    const used = JSON.parse((await agent.runDirect('projects_admin', JSON.stringify({ action: 'use', name: 'demo app' }))).result);
    assert.equal(used.path, await fs.realpath(dir));
    const persisted = JSON.parse(await fs.readFile(path.join(dir, 'data', 'workspaces.json'), 'utf8'));
    assert.equal(persisted.state.initialized, true);
    assert.equal(persisted.state.workspaceIds.length, 1);
    const link = path.join(os.tmpdir(), `0kay-ws-link-${Date.now()}`);
    await fs.symlink(dir, link, 'junction');
    try {
      const alias = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'create', path: link, title: 'Alias' }))).result);
      assert.equal(alias.workspace.id, created.workspace.id);
      assert.equal(alias.workspace.title, 'Demo App', 'create for an existing path keeps the title');
      const byPath = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'path', path: link }))).result);
      assert.equal(byPath.workspace.id, created.workspace.id);
      const notOwned = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'path', path: process.cwd() }))).result);
      assert.equal(notOwned.workspace, null);
    } finally {
      await fs.rm(link, { recursive: true, force: true });
    }
    await agent.runDirect('workspace_admin', JSON.stringify({ action: 'attach', name: 'Demo App', session: 'sess-1', cwd: dir }));
    const attached = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'get', name: 'Demo App' }))).result);
    assert.deepEqual(attached.workspace.sessionIds, ['sess-1']);
    const badAttach = await agent.runDirect('workspace_admin', JSON.stringify({ action: 'attach', name: 'Demo App', session: 'sess-bad', cwd: os.tmpdir() }));
    assert.equal(badAttach.success, false);
    const archived = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'archive', session: 'sess-1' }))).result);
    assert.deepEqual(archived.archived, ['sess-1']);
    const badArchive = await agent.runDirect('workspace_admin', JSON.stringify({ action: 'archive', session: 'nope' }));
    assert.equal(badArchive.success, false);
    await agent.runDirect('workspace_admin', JSON.stringify({ action: 'rename', name: 'Demo App', to: 'Demo' }));
    const second = path.join(dir, 'second');
    await fs.mkdir(second);
    await agent.runDirect('workspace_admin', JSON.stringify({ action: 'create', path: second, title: 'Second' }));
    const reordered = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'reorder', name: 'Second', before: 'Demo' }))).result);
    assert.deepEqual(reordered.order, ['Second', 'Demo']);
    const status = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'status', name: 'Demo' }))).result);
    assert.equal(status.status, 'ok');
    let request: any;
    (agent as any).mocr = {
      async *generate(value: any) { if (value.toolChoice !== 'none') request = value; yield { chunk: 'ok', done: true }; },
    };
    await agent.executeTask('ws-task', 'test', 'general', { project: 'Demo', session_id: 'sess-2' });
    assert.ok(request.systemPrompt.includes(await fs.realpath(dir)), 'system prompt should point at the workspace directory');
    await assert.rejects(agent.executeTask('ws-missing', 'test', 'general', { project: 'nope' }), /unknown project/);
    const afterTask = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'get', name: 'Demo' }))).result);
    assert.ok(afterTask.workspace.sessionIds.includes('sess-2'), 'task session should attach to its workspace');
    const rejected = await agent.runDirect('workspace_admin', JSON.stringify({ action: 'create', path: path.join(dir, 'missing') }));
    assert.equal(rejected.success, false);
    await agent.runDirect('workspace_admin', JSON.stringify({ action: 'delete', name: 'Demo' }));
    await agent.runDirect('workspace_admin', JSON.stringify({ action: 'delete', name: 'Second' }));
    const after = JSON.parse((await agent.runDirect('workspace_admin', JSON.stringify({ action: 'list' }))).result);
    assert.equal(after.workspaces.length, 0);
  } finally {
    delete process.env.AGENT_DATA_DIR;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('permissions wait, deny and cancel without executing tools', async()=>{
 const manager=new ApprovalManager();let executed=false;
 const pending=manager.request('t','s','bash',{command:'echo test'},process.cwd()).then(()=>{executed=true});
 await tick();assert.equal(executed,false);const item=manager.list()[0];assert.equal(item.tool,'bash');
 manager.decide(item.id,true);await pending;assert.equal(executed,true);assert.equal(manager.list().length,0);
 const denied=manager.request('t2','s','write',{},process.cwd());const check=assert.rejects(denied,/denied/);manager.decide(manager.list()[0].id,false);await check;
 const controller=new AbortController();const cancelled=manager.request('t3','s','bash',{},process.cwd(),controller.signal);const cancellation=assert.rejects(cancelled);controller.abort();await cancellation;assert.equal(manager.list().length,0);
});

test('normal Agent cannot run a tool before the user permits it',async()=>{
 const agent=new Agent();agent.applySettings({model_id:'mock'});let executed=false;
 (agent as any).recorder.run=async(_k:any,_p:any,_i:any,_s:any,op:any)=>op();
 (agent as any).tools.call=async()=>{executed=true;return {success:true,data:'ok'}};
 let turns=0;(agent as any).mocr={async *generate(){if(turns++===0)yield {done:true,toolCalls:[{id:'call',name:'bash',arguments:'{"command":"echo test"}'}]};else yield {done:true,chunk:'finished'}}};
 const execution=agent.executeTask('approval','test',undefined,{session_id:'session',permission_mode:'normal'});
 let pending:any[]=[];for(let i=0;i<100 && !pending.length;i++){await new Promise(r=>setTimeout(r,10));pending=JSON.parse((await agent.runDirect('approval_list','{}')).result)}
 assert.equal(executed,false);assert.equal(pending.length,1);
 await agent.runDirect('approval_decide',JSON.stringify({id:pending[0].id,allow:true}));
 assert.equal(await execution,'finished');assert.equal(executed,true);
});

test('question accepts custom reply and is removed on cancellation',async()=>{
  const manager=new QuestionManager(),controller=new AbortController();
  const pending=manager.ask('task','session',{question:'Choose?',options:['A','B']},controller.signal);
  const item=manager.list()[0];assert.deepEqual(item.options,['A','B']);manager.answer(item.id,'Custom C');assert.equal(await pending,'Custom C');assert.equal(manager.list().length,0);
  const aborted=manager.ask('task','session',{question:'Again?'},controller.signal);const checked=assert.rejects(aborted);controller.abort();await checked;assert.equal(manager.list().length,0);
});

test('subagent wrapper task_id equals children parent_id', async () => {
  const agent = new Agent();
  agent.applySettings({ model_id: 'mock' });
  let wrapperTaskId = '';
  let childModelTaskId = '';
  (agent as any).recorder.run = async (kind: string, _prompt: string, _parentId: string, _sessionId: string, operation: () => Promise<any>, taskId?: string) => {
    if (kind === 'subagent') wrapperTaskId = taskId || '';
    return operation();
  };
  (agent as any).mocr = {
    async *generate(request: any) {
      if (!childModelTaskId) {
        childModelTaskId = `pending:${request.messages.length}`;
        yield { done: true, toolCalls: [{ id: 'c', name: 'task', arguments: JSON.stringify({ prompt: 'child prompt' }) }] };
      } else if (childModelTaskId.startsWith('pending:')) {
        childModelTaskId = request.taskId || '';
        yield { chunk: 'child done', done: true };
      } else {
        yield { chunk: 'parent done', done: true };
      }
    },
  };
  await agent.executeTask('parent-task', 'parent prompt', undefined, { ...fullAccess(agent), session_id: 's1' });
  assert.ok(wrapperTaskId.startsWith('parent-task:sub:'), wrapperTaskId);
  assert.equal(wrapperTaskId, childModelTaskId);
});

test('assistant reasoning_content is sent as reasoningContent', async () => {
  const definition = loader.loadSync('../proto/mocr/v1/mocr.proto', { keepCase: false, defaults: true, enums: String });
  const pkg: any = grpc.loadPackageDefinition(definition);
  const server = new grpc.Server();
  let received: any;
  server.addService(pkg.mocr.v1.MocrService.service, {
    Generate(call: any) {
      received = call.request;
      call.write({ chunk: 'ok' });
      call.write({ done: true, finishReason: 'FINISH_REASON_STOP', thinkingContent: 'next thought' });
      call.end();
    },
  });
  const port = await new Promise<number>((resolve, reject) => server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, port) => err ? reject(err) : resolve(port)));
  try {
    const provider = new MocrProvider({ grpcAddress: `127.0.0.1:${port}` });
    provider.recorder.record = async () => {};
    const chunks = [];
    for await (const chunk of provider.generate({
      modelId: 'mock',
      baseUrl: 'http://mock',
      apiKey: 'mock',
      messages: [
        { role: 'assistant', content: 'hello', toolCalls: [{ id: 'c', name: 'read', arguments: '{}' }], reasoningContent: 'prior thought' },
        { role: 'tool', toolCallId: 'c', content: 'result' },
      ],
    })) chunks.push(chunk);
    assert.equal(received.messages[0].reasoningContent, 'prior thought');
    assert.equal(received.messages[0].toolCallId, '');
    assert.equal(received.messages[1].toolCallId, 'c');
    assert.equal(chunks.find(chunk => chunk.done)?.thinkingContent, 'next thought');
  } finally {
    server.forceShutdown();
  }
});

test('thinking chunks are recorded on assistant history for the next turn', async () => {
  const agent = new Agent();
  agent.applySettings({ model_id: 'mock' });
  (agent as any).recorder.run = async (_k: any, _p: any, _i: any, _s: any, operation: any) => operation();
  (agent as any).tools.call = async () => ({ success: true, data: 'ok' });
  const requests: any[] = [];
  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      requests.push(request);
      if (turn++ === 0) {
        yield { done: true, thinkingContent: 'chain of thought', toolCalls: [{ id: 'c1', name: 'bash', arguments: '{"command":"echo hi"}' }] };
      } else {
        yield { chunk: 'completed', done: true };
      }
    },
  };
  await agent.executeTask('reason', 'go', undefined, { ...fullAccess(agent), session_id: 's2' });
  const assistant = requests[1].messages.find((message: any) => message.role === 'assistant');
  assert.equal(assistant?.reasoningContent, 'chain of thought');
});

test('multiple native tool calls in one turn run in parallel with ordered results', async () => {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _i: any, _s: any, operation: any) => operation();
  agent.applySettings({ model_id: 'mock' });
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];
  (agent as any).tools.call = async (name: string) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, name === 'alpha' ? 20 : 40));
    active--;
    order.push(name);
    return { success: true, data: name };
  };
  const requests: any[] = [];
  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      requests.push(request);
      if (turn++ === 0) {
        yield { done: true, toolCalls: [
          { id: 'a1', name: 'alpha', arguments: '{}' },
          { id: 'a2', name: 'beta', arguments: '{}' },
        ] };
      } else {
        yield { chunk: 'completed', done: true };
      }
    },
  };
  assert.equal(await agent.executeTask('parallel', 'go', undefined, { ...fullAccess(agent), session_id: 's3' }), 'completed');
  assert.equal(maxActive, 2, 'tool calls should overlap');
  assert.deepEqual(order, ['alpha', 'beta']);
  const second = requests[1];
  const toolMessages = second.messages.filter((m: any) => m.role === 'tool');
  assert.deepEqual(toolMessages.map((m: any) => m.toolCallId), ['a1', 'a2']);
  assert.deepEqual(toolMessages.map((m: any) => JSON.parse(m.content).data), ['alpha', 'beta']);
});

test('skills_admin saves, lists and deletes skills; slash force-applies a skill', async () => {
  const agent = new Agent();
  agent.applySettings({ model_id: 'mock', enable_skills: true });
  const saved = await agent.runDirect('skills_admin', JSON.stringify({ action: 'save', name: 'Ui Smoke', content: '# ui-smoke\n\nAlways check contrast first.\n' }));
  assert.equal(saved.success, true);
  const listed = JSON.parse((await agent.runDirect('skills_admin', JSON.stringify({ action: 'list' }))).result);
  assert.ok(listed.skills.some((s: any) => s.name === 'ui-smoke' && s.source === 'file'));
  const missing = await agent.runDirect('skills_admin', JSON.stringify({ action: 'delete', name: 'no-such-skill' }));
  assert.equal(missing.success, false);
  const removed = await agent.runDirect('skills_admin', JSON.stringify({ action: 'delete', name: 'ui-smoke' }));
  assert.equal(removed.success, true);
  const after = JSON.parse((await agent.runDirect('skills_admin', JSON.stringify({ action: 'list' }))).result);
  assert.ok(!after.skills.some((s: any) => s.name === 'ui-smoke'));

  await agent.runDirect('skills_admin', JSON.stringify({ action: 'save', name: 'slash-probe', content: 'NEVER_INVENT_PATHS' }));
  const prompt = (agent as any).getSystemPrompt('/slash-probe do the thing', process.cwd(), 'slash-probe');
  assert.match(prompt, /NEVER_INVENT_PATHS/);
  const del = await agent.runDirect('skills_admin', JSON.stringify({ action: 'delete', name: 'slash-probe' }));
  assert.equal(del.success, true);
});

test('computeruse exposes every action and rejects unknown ones', async () => {
  const tool = new ComputerUseTool();
  const actions = [...tool.parameters.properties.action.enum].sort();
  assert.deepEqual(actions, ['click', 'doubleclick', 'drag', 'key', 'listwindows', 'move', 'screenshot', 'scroll', 'type']);
  const bad = await tool.execute({ action: 'nope' });
  assert.equal(bad.success, false);
  assert.match(String(bad.error), /invalid computer action/);
  for (const delta of [0, 21, -21, 0.5, '1']) {
    assert.equal((await tool.execute({ action: 'scroll', delta })).success, false);
  }
  assert.equal((await tool.execute({ action: 'drag', x: 10, y: 10 })).success, false);
});

test('hotkeys map to portable macOS and Linux backends', () => {
  assert.equal(appleScriptForKey('cmd+shift+t'), 'keystroke "t" using {command down, shift down}');
  assert.equal(appleScriptForKey('return'), 'key code 36');
  assert.equal(appleScriptForKey('a'), 'keystroke "a"');
  assert.throws(() => appleScriptForKey(''), /key is required/);
  assert.equal(linuxKeyExpression('cmd+c'), 'super+c');
  assert.equal(linuxKeyExpression('ctrl+alt+Delete'), 'ctrl+alt+Delete');
});

test('attachment metadata becomes inlined text and multimodal image parts', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url || '');
    if (!req.url?.startsWith('/api/files')) { res.writeHead(404); res.end('missing'); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ATTACH-BYTES');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address() as { port: number };
  const savedCoreHttp = process.env.CORE_HTTP_ADDR;
  process.env.CORE_HTTP_ADDR = `http://127.0.0.1:${address.port}`;
  try {
    const agent = new Agent();
    const { text, images } = await (agent as any).collectAttachments(JSON.stringify([
      { name: 'notes.txt', url: '/api/files?file=file_1.txt', mime: 'text/plain', size: 12 },
      { name: 'shot.png', url: '/api/files?file=file_2.png', mime: 'image/png', size: 12 },
      { name: 'missing.bin', url: '/nope', mime: 'application/octet-stream', size: 0 },
      { name: 'evil.txt', url: 'http://evil.example.com/file.txt', mime: 'text/plain', size: 0 },
    ]), new AbortController().signal);
    assert.match(text, /notes\.txt/);
    assert.match(text, /```\nATTACH-BYTES\n```/);
    assert.match(text, /download failed/);
    assert.match(text, /evil\.txt .*attachment rejected/);
    assert.equal(images.length, 1);
    assert.equal(images[0].type, 'image');
    assert.equal(images[0].mimeType, 'image/png');
    assert.match(images[0].imageUrl || '', /^data:image\/png;base64,/);
    assert.ok(seen.every((url) => url === '/nope' || url.startsWith('/api/files')), 'no request may leave the Core host');
  } finally {
    if (savedCoreHttp === undefined) delete process.env.CORE_HTTP_ADDR; else process.env.CORE_HTTP_ADDR = savedCoreHttp;
    server.closeAllConnections?.();
    server.close();
  }
});

test('vision fallback retries on the configured vision model when images are rejected', async () => {
  const agent = new Agent();
  agent.applySettings({ vision_model: 'vision-x' });
  assert.equal((agent as any).historyHasImages([{ role: 'user', content: '', parts: [{ type: 'image', imageUrl: 'data:image/png;base64,AA' }] }]), true);
  assert.equal((agent as any).historyHasImages([{ role: 'user', content: 'hi' }]), false);

  const calls: string[] = [];
  (agent as any).mocr = { async *generate(req: any) {
    calls.push(req.modelId);
    if (req.modelId === 'text-x') throw new Error('model does not support image content');
    yield { chunk: 'ok', done: true };
  } };

  let out = '';
  for await (const chunk of (agent as any).generateWithVisionFallback({ modelId: 'text-x', messages: [{ role: 'user', content: '', parts: [{ type: 'image' }] }] })) out += chunk.chunk || '';
  assert.equal(out, 'ok');
  assert.deepEqual(calls, ['text-x', 'vision-x']);

  calls.length = 0;
  await assert.rejects(async () => {
    for await (const _chunk of (agent as any).generateWithVisionFallback({ modelId: 'text-x', messages: [{ role: 'user', content: 'hi' }] })) { }
  }, /support image/);
  assert.deepEqual(calls, ['text-x']);
});

test('agent parses a provider context window and detects overflow', async () => {
  const agent = new Agent();
  assert.equal((agent as any).looksContextOverflow(new Error('This model maximum context length is 32768 tokens')), true);
  assert.equal((agent as any).looksContextOverflow(new Error('connection timeout')), false);
  assert.equal((agent as any).estimateTokens([{ role: 'user', content: 'x'.repeat(400), parts: [{ type: 'image' }] }]), 101 + 850);

  const payload = { data: [{ id: 'm1', context_length: 131072 }, { id: 'm2' }] };
  assert.equal((agent as any).mocr.parseContextLength(payload, 'm1'), 131072);
  assert.equal((agent as any).mocr.parseContextLength(payload, ''), 0);
});

test('thinking intensity maps to distinct prompt directives', () => {
  const agent = new Agent();
  const d = (i: string, dh: number) => (agent as any).thinkingDirective(i, dh);
  assert.match(d('off', 0), /minimal/);
  assert.match(d('low', 0.2), /low/);
  assert.match(d('medium', 0.5), /medium/);
  assert.match(d('high', 0.75), /high/);
  assert.match(d('max', 1), /maximum/);
  assert.notEqual(d('low', 0.2), d('max', 1));
});

test('model failures classify into retryable reasons', () => {
  assert.equal(classifyFailure({ code: 14, message: 'unavailable' }).reason, 'network');
  assert.equal(classifyFailure({ code: 14 }).retryable, true);
  assert.equal(classifyFailure({ code: 8 }).reason, 'rate-limited');
  assert.equal(classifyFailure(new Error('HTTP 429 rate limited')).reason, 'rate-limited');
  assert.equal(classifyFailure(new Error('This model maximum context length is 32768 tokens')).reason, 'context-exceeded');
  assert.equal(classifyFailure(new Error('401 authentication failed')).retryable, false);
  assert.equal(classifyFailure(new Error('ECONNREFUSED 127.0.0.1')).reason, 'network');
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(classifyFailure(new Error('boom'), aborted.signal).reason, 'cancelled');
  assert.equal(classifyFailure(Object.assign(new Error('x'), { code: 'MODEL_STREAM_IDLE_TIMEOUT' })).reason, 'idle-timeout');
  assert.equal(classifyFailure(new Error('retry-after: 3')).retryAfterMs, 3000);
});

test('retry policy and idle timeout bounds are env-tunable', () => {
  const opts = resolveRetryOptions({
    OKAY_AGENT_MODEL_RETRY_MAX_RETRIES: '2',
    OKAY_AGENT_MODEL_RETRY_BASE_DELAY_MS: '1000',
    OKAY_AGENT_MODEL_RETRY_JITTER: '0',
  });
  assert.equal(opts.maxAttempts, 3);
  assert.equal(retryDelayMs(0, opts), 1000);
  assert.equal(retryDelayMs(1, opts), 2000);
  assert.equal(retryDelayMs(0, opts, 5000), 5000);
  assert.equal(streamIdleTimeoutMs(0, { OKAY_AGENT_STREAM_IDLE_MS: '90000' }), 90000);
  assert.equal(streamIdleTimeoutMs(2, { OKAY_AGENT_STREAM_IDLE_MS: '90000' }), 150000);

  assert.equal(shouldRetry(classifyFailure({ code: 14 }), 0, opts, false), true);
  assert.equal(shouldRetry(classifyFailure({ code: 14 }), 0, opts, true), false);
  assert.equal(shouldRetry(classifyFailure(new Error('401')), 0, opts, false), false);
  assert.equal(shouldRetry(classifyFailure({ code: 14 }), 2, opts, false), false);
});

test('context ledger compresses, restores and searches', () => {
  const history: any[] = [
    { role: 'user', content: 'alpha' },
    { role: 'assistant', content: 'beta' },
    { role: 'user', content: 'remember needle-42' },
  ];
  const ledger = new ContextLedger(() => history);
  const block = ledger.compress(0, 1, 'folded alpha and beta; no open threads');
  assert.ok(block && block.id === 'blk1');
  assert.equal(history.length, 2);
  assert.match(String(history[0].content), /\[compressed blk1\]/);
  assert.equal(history[1].content, 'remember needle-42');
  assert.ok(ledger.search('folded').some((hit) => hit.where === 'summary'));
  assert.ok(ledger.search('needle-42').length >= 1);
  assert.equal((ledger.status() as any).compressed_blocks.length, 1);
  assert.equal(ledger.decompress('blk1'), true);
  assert.equal(history.length, 3);
  assert.equal(ledger.decompress('blk1'), false);
});

test('bash runs independent commands in parallel', async () => {
  const tool = new ShellTool();
  const context: any = { cwd: process.cwd(), taskId: 't', agentType: 'general', todo: [] };
  const wait = process.platform === 'win32' ? 'ping -n 2 127.0.0.1 >nul' : 'sleep 0.5';
  const started = Date.now();
  const res = await tool.execute({ commands: [wait, wait, wait] }, context);
  const elapsed = Date.now() - started;
  assert.ok(res.success, JSON.stringify(res.data || res.error));
  assert.equal(res.data.parallel, 3);
  assert.equal(res.data.failed, 0);
  assert.ok(res.data.results.every((r: any) => r.exitCode === 0), JSON.stringify(res.data.results));
  const threshold = process.platform === 'win32' ? 2500 : 1000;
  assert.ok(elapsed < threshold, `parallel commands should overlap (took ${elapsed}ms)`);
});

test('bash parallel results carry per-command failures', async () => {
  const tool = new ShellTool();
  const context: any = { cwd: process.cwd(), taskId: 't', agentType: 'general', todo: [] };
  const res = await tool.execute({ commands: ['exit 3', 'echo hi'] }, context);
  assert.equal(res.success, false);
  assert.equal(res.data.failed, 1);
  assert.equal(res.data.results[0].exitCode, 3);
  assert.equal(res.data.results[1].exitCode, 0);
});

test('office builders emit valid OOXML packages', () => {
  const docx = buildDocx({ title: 'T', blocks: [{ type: 'heading', text: 'H' }, { type: 'bullet', text: 'B' }] });
  assert.equal(docx.subarray(0, 2).toString('latin1'), 'PK');
  const docxText = docx.toString('latin1');
  assert.ok(docxText.includes('[Content_Types].xml'));
  assert.ok(docxText.includes('word/document.xml'));
  const pptx = buildPptx({ title: 'Deck', slides: [{ title: 'S1', bullets: ['a', 'b'] }, { title: 'S2', bullets: [] }] });
  assert.equal(pptx.subarray(0, 2).toString('latin1'), 'PK');
  const pptxText = pptx.toString('latin1');
  assert.ok(pptxText.includes('ppt/presentation.xml'));
  assert.ok(pptxText.includes('ppt/slides/slide1.xml'));
  assert.ok(pptxText.includes('ppt/slides/slide2.xml'));
});

test('document and slides tools write files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-doc-'));
  const context: any = { cwd: dir, taskId: 't', agentType: 'general', todo: [] };
  const doc = await new DocumentTool().execute({ path: 'out/report.docx', title: 'Report', content: '# Section\n- one\n- two' }, context);
  assert.ok(doc.success, doc.error);
  assert.ok((await fs.stat(path.join(dir, 'out/report.docx'))).size > 0);
  const ppt = await new SlidesTool().execute({ path: 'deck.pptx', slides: [{ title: 'A', bullets: ['x'] }] }, context);
  assert.ok(ppt.success, ppt.error);
  assert.ok((await fs.stat(path.join(dir, 'deck.pptx'))).size > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

// resolveResearchSrc() only proves the package is on disk. The tool then runs it
// with `python -m life.tools.research`, so the interpreter on PATH also has to
// be able to import it — otherwise the test fails with a ModuleNotFoundError
// about httpx rather than being skipped, which reads as a broken research tool
// instead of a host that never had the life dependencies installed.
const RESEARCH_SKIP: string | false = (() => {
  let src: string;
  try { src = resolveResearchSrc(); } catch {
    return 'life.tools.research not found on this host (set LIFE_SRC)';
  }
  const python = process.env.RESEARCH_PYTHON || process.env.PYTHON || 'python';
  try {
    const probe = spawnSync(python, ['-c', 'import life.tools.research'], {
      timeout: 20000,
      windowsHide: true,
      env: { ...process.env, PYTHONPATH: [src, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter) },
    });
    return probe.status === 0 ? false : `"${python}" cannot import life.tools.research (its dependencies are not installed)`;
  } catch { return `could not run "${python}" to probe life.tools.research`; }
})();

test('research tool generates a figure and a table', { skip: RESEARCH_SKIP }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), '0kay-research-'));
  const context: any = { cwd: dir, taskId: 't', agentType: 'general', todo: [] };
  const fig = await new ResearchTool().execute({ action: 'figure', kind: 'line', path: 'figs/curve.png', spec: { x: [0, 1, 2], series: { loss: [0.9, 0.5, 0.2] }, title: 'loss' } }, context);
  assert.ok(fig.success, fig.error);
  assert.ok((await fs.stat(path.join(dir, 'figs/curve.png'))).size > 0);
  const tbl = await new ResearchTool().execute({ action: 'table', spec: { header: ['方法', '准确率'], rows: [['基线', '0.61']], caption: '表1' } }, context);
  assert.ok(tbl.success, tbl.error);
  assert.ok((await fs.stat(path.join(dir, 'table.docx'))).size > 0);
  await fs.rm(dir, { recursive: true, force: true });
});

test('research tool rejects an unknown action', async () => {
  const res = await new ResearchTool().execute({ action: 'nope' }, { cwd: process.cwd(), taskId: 't', agentType: 'general', todo: [] } as any);
  assert.equal(res.success, false);
});

test('browser tool reports status without launching', async () => {
  const res = await new BrowserTool().execute({ action: 'status' }, { cwd: process.cwd(), taskId: 't', agentType: 'general', todo: [] } as any);
  assert.ok(res.success, res.error);
  assert.equal(typeof res.data.running, 'boolean');
  assert.equal(typeof res.data.available, 'boolean');
});

test('formatTodoList marks statuses and drops cancelled/empty items', () => {
  const block = formatTodoList([
    { content: 'alpha', status: 'completed' },
    { content: 'beta', status: 'in_progress' },
    { content: 'gamma-cancelled', status: 'cancelled' },
    { content: '   ', status: 'pending' },
  ]);
  assert.ok(block.includes('[x] alpha'));
  assert.ok(block.includes('[>] beta'));
  assert.ok(!block.includes('gamma-cancelled'));
  assert.equal(formatTodoList([]), '');
});

test('live todo list reaches the model each iteration', async () => {
  const agent = new Agent();
  (agent as any).recorder.run = async (_k: any, _p: any, _id: any, _s: any, operation: any) => operation();
  agent.applySettings({ model_id: 'mock' });
  // The todo list is delivered in the request's volatile tail, not the system
  // prompt. That is the point of the split: the system prompt has to stay
  // byte-identical across turns or the provider's prefix cache is thrown away,
  // and a todo list changes every iteration. What must not change is that the
  // model sees it — so this asserts on everything the request carries.
  const requests: Array<{ system: string; messages: string }> = [];
  let turn = 0;
  (agent as any).mocr = {
    async *generate(request: any) {
      requests.push({
        system: String(request.systemPrompt || ''),
        messages: JSON.stringify(request.messages || []),
      });
      turn += 1;
      if (turn === 1) {
        yield { done: true, toolCalls: [{ id: 'c1', name: 'todowrite', arguments: JSON.stringify({ todos: [
          { content: '搭模型', status: 'in_progress' },
          { content: '出图', status: 'pending' },
        ] }) }] };
      } else {
        yield { chunk: 'finished', done: true, finishReason: 'FINISH_REASON_STOP', text: 'finished' };
      }
    },
  };
  const result = await agent.executeTask('todo-prompt', 'test', undefined, { permission_mode: 'full_access' });
  assert.equal(result, 'finished');
  const carried = requests.map((r) => r.system + r.messages);
  assert.ok(
    carried.some((p) => p.includes('Current todo list') && p.includes('[>] 搭模型') && p.includes('[ ] 出图')),
    'the todo list must reach the model, whichever part of the request carries it',
  );
  // And the split must hold: the system prompt does not change between turns.
  assert.equal(requests[0].system, requests[requests.length - 1].system,
    'the system prompt must be identical across iterations or the prefix cache is lost');
});
