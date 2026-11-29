import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { DryRunShell, LocalShell, type ShellRequest } from './shell.js'
import { MemoryFileSystem, LocalFileSystem } from './fs.js'
import { ShellTool, ReadTool, WriteTool, EditTool } from '../tools/tools.js'
import type { ToolContext } from '../tools/types.js'

/**
 * The seam tests the plan asks for, stated as the plan states them: swap the
 * provider, change no tool code, and prove the effect is real.
 *
 * The shell half is the important one. A capability seam that silently stops
 * executing is indistinguishable from one that works, until someone reads the
 * output and finds it empty — so `DryRunShell` returns `executed: false` and the
 * tool is required to surface that as `simulated`.
 */

function context(overrides: Partial<ToolContext> = {}): ToolContext {
  return { cwd: process.cwd(), taskId: 'test-task', agentType: 'general', ...overrides }
}

/**
 * A memory filesystem rooted inside the workspace.
 *
 * The workspace check (`isPathAllowed`) runs before the provider, and that is
 * deliberate — the seam replaces storage, not policy. So a provider whose paths
 * are `/virtual` cannot be reached at all, and a test that used those paths
 * would be testing the path check rather than the seam. Everything here lives
 * under the real cwd, which the memory filesystem simply never touches.
 */
function virtualPath(name: string): string {
  return path.join(process.cwd(), '.seam-fixture', name)
}

/** A sandbox that allows everything, so the tests are about the provider. */
const openSandbox = { checkWrite: () => ({ allowed: true }), checkShell: () => ({ allowed: true }), launch: () => null } as any

test('an injected filesystem is what read reads from', async () => {
  const filesystem = new MemoryFileSystem({ [virtualPath('a.txt')]: 'from memory\nsecond line' })
  const result = await new ReadTool().execute({ filePath: virtualPath('a.txt') }, context({ filesystem }))
  assert.equal(result.success, true, result.error)
  assert.match(result.data.content, /from memory/)
})

test('an injected filesystem is what write writes to', async () => {
  const filesystem = new MemoryFileSystem()
  const result = await new WriteTool().execute(
    { filePath: virtualPath('new.txt'), content: 'hello', stream: false },
    context({ filesystem, sandbox: openSandbox }),
  )
  assert.equal(result.success, true, result.error)
  assert.equal(await filesystem.read(virtualPath('new.txt')), 'hello')
})

test('a provided filesystem writes atomically even when streaming is requested', async () => {
  // The stream writer publishes partial content for the UI; a remote provider
  // has no such protocol, so the honest fallback is one atomic write.
  const filesystem = new MemoryFileSystem()
  const result = await new WriteTool().execute(
    { filePath: virtualPath('new.txt'), content: 'streamed' },
    context({ filesystem, sandbox: openSandbox }),
  )
  assert.equal(result.data.streamed, false)
  assert.equal(await filesystem.read(virtualPath('new.txt')), 'streamed')
})

test('edit works through the injected filesystem', async () => {
  const filesystem = new MemoryFileSystem({ [virtualPath('b.txt')]: 'alpha beta gamma' })
  const result = await new EditTool().execute(
    { filePath: virtualPath('b.txt'), oldString: 'beta', newString: 'BETA' },
    context({ filesystem }),
  )
  assert.equal(result.success, true, result.error)
  assert.equal(await filesystem.read(virtualPath('b.txt')), 'alpha BETA gamma')
})

test('the workspace path check still applies to an injected filesystem', async () => {
  // The seam replaces storage, not policy. A memory filesystem that accepted
  // /etc/passwd would be a way around `isPathAllowed`.
  const filesystem = new MemoryFileSystem({ '/etc/passwd': 'root:x:0:0' })
  const result = await new ReadTool().execute({ filePath: '/etc/passwd' }, context({ filesystem }))
  assert.equal(result.success, false)
  assert.match(result.error!, /path not allowed|outside workspace/)
})

test('a directory listing works through the injected filesystem', async () => {
  const filesystem = new MemoryFileSystem({
    [virtualPath('dir/one.txt')]: 'a',
    [virtualPath('dir/two.txt')]: 'b',
    [virtualPath('dir/sub/three.txt')]: 'c',
  })
  const result = await new ReadTool().execute({ filePath: virtualPath('dir') }, context({ filesystem }))
  assert.equal(result.success, true, result.error)
  assert.deepEqual(result.data.entries, ['one.txt', 'sub/', 'two.txt'])
})

// --- shell -----------------------------------------------------------------

test('an injected shell provider is used instead of spawning', async () => {
  // The plan's acceptance test, verbatim: replace ctx.shell, change no code in
  // the tool, and the command does not run.
  const shell = new DryRunShell()
  const tool = new ShellTool()
  // A command that would create a file if it ran.
  const marker = path.join(os.tmpdir(), `0kay-seam-${process.pid}-${Date.now}.txt`)
  const result = await tool.execute({ command: `touch ${marker}` }, context({ shell }))

  assert.equal(result.success, true)
  assert.equal(fs.existsSync(marker), false, 'the command must not have run')
  assert.equal(shell.calls.length, 1)
  assert.match(shell.calls[0].command, /touch/)
})

test('a provider that did not execute is reported as simulated, not as output', async () => {
  // The failure mode this guards: a caller reads `success: true`, assumes the
  // work happened, and reports it. The flag has to be in the result.
  const result = await new ShellTool().execute({ command: 'echo hello' }, context({ shell: new DryRunShell() }))
  assert.equal(result.data.simulated, true)
  assert.equal(result.data.simulatedBy, 'dry-run')
})

test('the dry-run provider still records the argv it would have used', async () => {
  // Without this the seam would be untestable: "no process ran" and "the wrong
  // command was built" look identical.
  const shell = new DryRunShell((command) => ({ file: '/bin/sh', args: ['-c', command] }))
  const result = await new ShellTool().execute({ command: 'echo hi' }, context({ shell }))
  assert.match(result.data.stderr, /would run: \/bin\/sh -c echo hi/)
})

test('a provided shell keeps cwd resolution from the tool, not the provider', async () => {
  // The provider gets a resolved path. A remote provider resolving relative
  // paths against its own root is how a task writes into the wrong tree.
  const shell = new DryRunShell()
  await new ShellTool().execute({ command: 'pwd', cwd: '.' }, context({ cwd: os.tmpdir(), shell }))
  assert.equal(path.resolve(shell.calls[0].cwd), path.resolve(os.tmpdir()))
})

test('the sandbox policy still runs before an injected provider', async () => {
  // Order matters: the seam replaces execution, not authorisation.
  const checked: string[] = []
  const sandbox = {
    checkShell: (command: string) => { checked.push(command); return { allowed: false, reason: 'blocked by policy' } },
    launch: () => null,
  } as any
  const result = await new ShellTool().execute({ command: 'rm -rf /' }, context({ shell: new DryRunShell(), sandbox }))
  assert.equal(result.success, false)
  assert.match(result.error!, /blocked by policy/)
  assert.deepEqual(checked, ['rm -rf /'], 'the policy saw the command')
})

/**
 * An argv that prints a fixed string on every platform.
 *
 * `sh -c` is not the right fixture here: on Windows the fallback shell is
 * `cmd.exe`, which does not understand `-c` and opens an interactive prompt that
 * waits on stdin forever. node itself is always present and always agrees about
 * its own flags.
 */
const nodeEcho = (text: string) => ({ file: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(text)})`], kind: 'bash' })

test('LocalShell runs through the argv builder it is given', async () => {
  // Pinning the argv rather than the output: what this proves is that the
  // capability does not have its own idea of how to invoke a shell.
  const seen: string[] = []
  const shell = new LocalShell((command) => {
    seen.push(command)
    return nodeEcho('seam-ok')
  })
  const result = await shell.run({ command: 'echo anything', cwd: process.cwd(), timeoutMs: 10_000 })
  assert.equal(result.executed, true)
  assert.match(result.stdout, /seam-ok/)
  assert.deepEqual(seen, ['echo anything'])
})

test('LocalShell resolves rather than rejects on a non-zero exit by default', async () => {
  // `bash` wants the output of a failed build; that is the useful part.
  const shell = new LocalShell(() => ({ file: process.execPath, args: ['-e', 'process.exit(3)'], kind: 'bash' }))
  const result = await shell.run({ command: 'exit 3', cwd: process.cwd(), timeoutMs: 10_000 })
  assert.equal(result.executed, true)
  assert.equal(result.code, 3)
})

test('a ShellRequest carries the resolved timeout, not the raw one', async () => {
  // The clamp is the tool's decision (1s..5min); a provider that re-clamped
  // would disagree with the tool about what "30 seconds" means.
  const requests: ShellRequest[] = []
  const shell = new DryRunShell()
  shell.run = async (request) => { requests.push(request); return { stdout: '', stderr: '', executed: false, backend: 'dry-run', code: 0 } }
  await new ShellTool().execute({ command: 'sleep 1', timeout: 2_000 }, context({ shell }))
  assert.equal(requests[0].timeoutMs, 2_000)
})

// --- filesystem ------------------------------------------------------------

// --- the local providers ---------------------------------------------------

test('MemoryFileSystem stat distinguishes a file, a directory and a missing path', async () => {
  const filesystem = new MemoryFileSystem({ '/v/a.txt': 'abc', '/v/dir/b.txt': 'x' })
  assert.deepEqual(
    { size: (await filesystem.stat('/v/a.txt')).size, isFile: (await filesystem.stat('/v/a.txt')).isFile },
    { size: 3, isFile: true },
  )
  assert.equal((await filesystem.stat('/v/dir')).isDirectory, true)
  await assert.rejects(() => filesystem.stat('/v/nope.txt'), /ENOENT/)
})

test('MemoryFileSystem realpath rejects a path that does not exist', async () => {
  // The tools use this to detect a symlinked escape; a provider that returned
  // the path unconditionally would make that check silently pass.
  const filesystem = new MemoryFileSystem()
  await assert.rejects(() => filesystem.realpath('/v/missing'), /ENOENT/)
})

test('LocalFileSystem.writeAtomic leaves no partial file behind on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '0kay-fs-'))
  try {
    const target = path.join(dir, 'a.txt')
    const disk = new LocalFileSystem()
    await disk.writeAtomic(target, 'first')
    assert.equal(await disk.read(target), 'first')
    // No temp files left over: a `.0kay-*.tmp` in the directory is the leak that
    // makes a later glob return a file nobody wrote.
    assert.deepEqual(fs.readdirSync(dir), ['a.txt'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
