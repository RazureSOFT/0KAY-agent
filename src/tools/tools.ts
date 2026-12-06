import { exec as execCallback, execFile } from 'child_process';
import { SubAgentTool } from './packages/subagent.js';
import { ToolsTool } from './packages/tools_meta.js';
import { ReconGraphTool, ValidateFindingTool } from './packages/analysis.js';
import { HttpRequestTool } from './packages/http.js';
import { VulnKbTool } from './packages/vuln.js';
import { OsintTool } from './packages/recon.js';
import { DeepScanTool, ExploitRuntimeTool } from './packages/scan.js';
import { AssessmentsTool } from './packages/assess.js';
import { RetestTool } from './packages/retest.js';
import { SessionTool } from './packages/session.js';
import { RECON_OPS_TOOLS } from './packages/recon_ops.js';
import { RUNTIME_TOOLS, proxyEnvFor } from './packages/runtime.js';
import { PaperSearchTool, ApiDocSearchTool, PackageSearchTool } from './packages/web-search.js';
import { CompressContextTool, DecompressContextTool, SearchContextTool, AcpStatusTool } from './packages/context.js';
import { ProgressTool } from './progress.js';
import { PlanTool } from './plan.js';
import { IntentTool, FactTool } from './gate_tools.js';
export { IntentTool, FactTool } from './gate_tools.js';
export { PaperSearchTool, ApiDocSearchTool, PackageSearchTool } from './packages/web-search.js';
export { CompressContextTool, DecompressContextTool, SearchContextTool, AcpStatusTool } from './packages/context.js';
import { withWindowsShellHint } from './shell_hint.js';
import { shellChoice } from './shell_choice.js';
import { compactOutput, compactionNote } from './compact.js';
import { readable } from './readable.js';
import { DEFAULT_USER_AGENT } from './web_util.js';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash, randomUUID } from 'crypto';
import { SkillRegistry, getSkillRegistry } from '../skills/skills.js';
import { egressFetch, callPluginTool, coreFetch, coreHeaders, coreHttpBase } from '../connection.js';
import type { ContextLedger } from '../context/ledger.js';
import { buildDocx, buildPptx, type DocBlock, type SlideSpec } from './office.js';
import { browserController } from './browser.js';
import { ensureNative, nativeAvailable } from './win_native.js';
import { posixInput, type PosixInput } from './posix_native.js';
import { isPathAllowed } from '../workspace/paths.js';
import { assertReadable, filterListing, checkReadable } from '../workspace/secrets.js';
import { ScrapeTool } from './scrape.js';
import { CrawlTool } from './crawl.js';
import { ScreenshotToCodeTool } from './screenshot_to_code.js';
import { ReverseEngineerTool } from './reverse_engineer.js';
import { BinaryAnalysisTool } from './binary_analysis.js';
import { McpServeTool } from './mcp_server.js';
import { ForgeRepoTool } from './forge_repo.js';
import { PentestTool } from './pentest.js';
import { DiagramTool } from './diagram.js';
import { ArchitectureTool } from './architecture.js';
import { ForgeTool } from './forge.js';
import { CodeSearchTool } from './code_search.js';
import { SetupDepsTool } from './setup_deps.js';
import { GitHubSearchTool } from './github_search.js';
import { BackgroundTaskTool } from './background_task.js';
import { TaskListTool, TaskOutputTool, TaskStopTool, SleepTool, MonitorTool } from './task_tools.js';
import { ShellSessionTool } from './shell_tool.js';
import { ReportArtifactsTool } from './report_artifacts.js';
import { EvolveBeginTool, EvolveCommitTool, EvolveUpstreamTool, EvolveFinishTool } from './self_evolve.js';
import { Tool, type ToolResult, type ToolContext, type TodoItem, type McpClientLike } from './types.js';
import {
  success, failure, clamp, limitOutput, spillOutput, resolvePath, globToRegex, walk, simpleDiff,
  MAX_FILE_BYTES as MAX_FILE_BYTES_LIMIT,
} from './helpers.js';
import { writeFileAtomic } from './atomic_write.js';
import { streamWriteFile } from './stream_write.js';
import { LocalFileSystem } from '../capability/fs.js';

export { Tool };
export type { ToolResult, ToolContext, TodoItem, McpClientLike };
export type { JSONSchema, McpToolInfo } from './types.js';

const exec = promisify(execCallback);
// One instance: it holds no state, and allocating one per tool call would make
// every read a fresh object for no reason.
const LOCAL_FS = new LocalFileSystem();
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_FILE_BYTES = MAX_FILE_BYTES_LIMIT;

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, any>;
  dangerous?: boolean;
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (!signal) return promise;
  const abortError = () => (signal.reason instanceof Error ? signal.reason : new Error(message));
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

export class ReadTool extends Tool {
  get name(): string { return 'read'; }
  get description(): string { return 'Read a text file with numbered lines. Use offset and limit for large files.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['filePath'], properties: {
      filePath: { type: 'string', description: 'Absolute or task-relative file path.' },
      offset: { type: 'integer', minimum: 1, description: 'First line to read (default 1).' },
      limit: { type: 'integer', minimum: 1, maximum: 2000, description: 'Maximum lines to return (default 200).' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const filePath = resolvePath(args.filePath, context.cwd);
      // Reading was the one privileged operation with no gate: writes checked
      // the workspace roots, reads did not, and `read` is auto-approved. A page
      // or repo that says "summarise ~/.0kay/data/providers.json" was therefore
      // a complete exfiltration chain.
      if (!isPathAllowed(filePath)) throw new Error(`path not allowed: outside workspace roots (${filePath})`);
      const disk = context.filesystem ?? LOCAL_FS;
      // The symlink resolution goes through the same provider: a memory
      // filesystem with no real disk behind it would otherwise have its
      // credential check answered by the local one, and a path that happens to
      // exist on disk would be judged by bytes the tool never reads.
      await assertReadable(filePath, (p) => disk.realpath(p));
      const stat = await disk.stat(filePath);
      if (stat.isDirectory) {
        const entries = await disk.list(filePath);
        const visible = await filterListing(filePath, entries.map((entry) => entry.name), (p) => disk.realpath(p));
        const shown = new Set(visible);
        return success({ path: filePath, entries: entries.filter((entry) => shown.has(entry.name)).map((entry) => `${entry.name}${entry.isDirectory ? '/' : ''}`).sort() });
      }
      if (stat.size > MAX_FILE_BYTES) throw new Error(`refusing to read ${stat.size} byte file (limit ${MAX_FILE_BYTES})`);
      const lines = (await disk.read(filePath)).split(/\r?\n/);
      const offset = clamp(args.offset, 1, 1, lines.length || 1);
      const limit = clamp(args.limit, 200, 1, 2000);
      const selected = lines.slice(offset - 1, offset - 1 + limit);
      return success({
        path: filePath,
        totalLines: lines.length,
        offset,
        hasMore: offset - 1 + selected.length < lines.length,
        content: selected.map((line, index) => `${offset + index}: ${line}`).join('\n'),
      });
    } catch (error) { return failure(error); }
  }
}

export class WriteTool extends Tool {
  get name(): string { return 'write'; }
  get description(): string { return 'Create or fully replace a text file. Content is streamed to the file so the Agent UI can show it being written; pass stream:false for a single atomic replace (secrets, generated files, anything that must never be observed half-written). Prefer edit for small targeted changes.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['filePath', 'content'], properties: {
      filePath: { type: 'string' }, content: { type: 'string' },
      stream: { type: 'boolean', description: 'Publish the content progressively so the UI can render it as it is typed. Default true; false writes atomically in one step.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const filePath = resolvePath(args.filePath, context.cwd);
      if (!isPathAllowed(filePath)) throw new Error('path not allowed: outside workspace roots');
      const verdict = context.sandbox?.checkWrite(filePath);
      if (verdict && !verdict.allowed) throw new Error(verdict.reason);
      if (typeof args.content !== 'string') throw new Error('content must be a string');
      const disk = context.filesystem ?? LOCAL_FS;
      await disk.mkdir(path.dirname(filePath));
      const existed = await disk.stat(filePath).then(() => true).catch(() => false);
      const summary = { path: filePath, created: !existed, bytes: Buffer.byteLength(args.content), lines: args.content.split(/\r?\n/).length };

      if (args.stream === false || context.filesystem) {
        // A provided filesystem has no streaming path worth building: the writer
        // below publishes partial content for the UI, which a remote provider
        // cannot do without its own protocol. Atomic is the honest fallback.
        await disk.writeAtomic(filePath, args.content);
        return success({ ...summary, streamed: false });
      }

      const result = await streamWriteFile(filePath, args.content, context.signal);
      return success({ ...summary, streamed: result.paced, bytes: result.bytes });
    } catch (error) { return failure(error); }
  }
}

export class EditTool extends Tool {
  get name(): string { return 'edit'; }
  get description(): string { return 'Replace an exact unique text block in a file. Set replaceAll only when every occurrence is intended.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['filePath', 'oldString', 'newString'], properties: {
      filePath: { type: 'string' }, oldString: { type: 'string' }, newString: { type: 'string' },
      replaceAll: { type: 'boolean', description: 'Replace all exact occurrences; default false.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const filePath = resolvePath(args.filePath, context.cwd);
      if (!isPathAllowed(filePath)) throw new Error('path not allowed: outside workspace roots');
      if (typeof args.oldString !== 'string' || typeof args.newString !== 'string') throw new Error('oldString and newString must be strings');
      if (args.oldString === args.newString) throw new Error('oldString and newString are identical');
      const disk = context.filesystem ?? LOCAL_FS;
      const original = await disk.read(filePath);
      if (!args.oldString) throw new Error('oldString cannot be empty for an existing file; use write for a full replacement');
      const count = original.split(args.oldString).length - 1;
      if (count === 0) throw new Error('oldString was not found; re-read the file and include exact whitespace');
      if (count > 1 && args.replaceAll !== true) throw new Error('oldString occurs multiple times; include more surrounding context or set replaceAll');
      const updated = args.replaceAll === true ? original.split(args.oldString).join(args.newString) : original.replace(args.oldString, args.newString);
      await disk.writeAtomic(filePath, updated);
      return success({ path: filePath, replacements: args.replaceAll === true ? count : 1, diff: simpleDiff(filePath, original, updated) });
    } catch (error) { return failure(error); }
  }
}

export class ApplyPatchTool extends Tool {
  get name(): string { return 'apply_patch'; }
  get description(): string { return 'Validate and apply exact file replacements, rolling back completed writes on failure. Each patch has filePath, oldString, newString, and optional replaceAll.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['patches'], properties: {
      patches: { type: 'array', minItems: 1, items: { type: 'object', required: ['filePath', 'oldString', 'newString'], properties: {
        filePath: { type: 'string' }, oldString: { type: 'string' }, newString: { type: 'string' }, replaceAll: { type: 'boolean' },
      }}},
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      if (!Array.isArray(args.patches) || args.patches.length === 0) throw new Error('patches must be a non-empty array');
      const disk = context.filesystem ?? LOCAL_FS;
      const staged: Array<{ filePath: string; original: string; updated: string }> = [];
      for (const patch of args.patches) {
        const filePath = resolvePath(patch?.filePath, context.cwd);
        if (!isPathAllowed(filePath)) throw new Error('path not allowed: outside workspace roots');
        if (typeof patch.oldString !== 'string' || typeof patch.newString !== 'string' || !patch.oldString) throw new Error(`invalid patch for ${filePath}`);
        const original = [...staged].reverse().find(p => p.filePath === filePath)?.updated ?? await disk.read(filePath);
        const count = original.split(patch.oldString).length - 1;
        if (!count) throw new Error(`oldString was not found in ${filePath}`);
        if (count > 1 && patch.replaceAll !== true) throw new Error(`oldString occurs multiple times in ${filePath}`);
        staged.push({ filePath, original, updated: patch.replaceAll === true ? original.split(patch.oldString).join(patch.newString) : original.replace(patch.oldString, patch.newString) });
      }
      const written: typeof staged = [];
      try {
        for (const patch of staged) {
          context.signal?.throwIfAborted();
          await disk.writeAtomic(patch.filePath, patch.updated);
          written.push(patch);
        }
      } catch (error) {
        const rollbackFailures: string[] = [];
        for (const patch of written.reverse()) {
          try {
            await disk.writeAtomic(patch.filePath, patch.original);
          } catch (rollbackError: any) {
            rollbackFailures.push(`${patch.filePath}: ${rollbackError?.message || rollbackError}`);
          }
        }
        if (rollbackFailures.length) {
          throw new Error(
            `${(error as any)?.message || error} — additionally, rollback failed for: ${rollbackFailures.join('; ')}`,
          );
        }
        throw error;
      }
      return success({ files: staged.map((patch) => ({ path: patch.filePath, diff: simpleDiff(patch.filePath, patch.original, patch.updated) })) });
    } catch (error) { return failure(error); }
  }
}

export class GlobTool extends Tool {
  get name(): string { return 'glob'; }
  get description(): string { return 'Find files by glob pattern such as **/*.ts or src/**/*.vue.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['pattern'], properties: {
      pattern: { type: 'string' }, path: { type: 'string', description: 'Search root; defaults to task working directory.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('pattern is required');
      const root = args.path ? resolvePath(args.path, context.cwd) : context.cwd;
      if (!isPathAllowed(root)) throw new Error(`path not allowed: outside workspace roots (${root})`);
      await assertReadable(root);
      const regex = globToRegex(args.pattern.replace(/\\/g, '/'));
      const files: string[] = [];
      const scanned = await walk(root, async (fullPath, relative) => {
        // Paths of credential files are themselves information: a listing that
        // names ~/.ssh/id_rsa tells an injected prompt exactly what to ask for.
        if (regex.test(relative) && !(await checkReadable(fullPath)).blocked) files.push(fullPath);
        return files.length < 500;
      });
      return success({ root, pattern: args.pattern, files, truncated: files.length >= 500, scanned });
    } catch (error) { return failure(error); }
  }
}

export class GrepTool extends Tool {
  get name(): string { return 'grep'; }
  get description(): string { return 'Search file contents with a regular expression. Returns matching file paths, line numbers, and text.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['pattern'], properties: {
      pattern: { type: 'string' }, path: { type: 'string' }, include: { type: 'string', description: 'Optional glob filter, for example *.ts.' },
      maxMatches: { type: 'integer', minimum: 1, maximum: 500, description: 'How many matches to return (default 200). The response always reports the total and the per-file counts.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.pattern !== 'string' || !args.pattern) throw new Error('pattern is required');
      const root = args.path ? resolvePath(args.path, context.cwd) : context.cwd;
      if (!isPathAllowed(root)) throw new Error(`path not allowed: outside workspace roots (${root})`);
      await assertReadable(root);
      const pattern = new RegExp(args.pattern, 'i');
      const include = typeof args.include === 'string' && args.include ? globToRegex(args.include) : null;
      // 500 matches of a long line is ~50k characters, most of it the same file
      // repeated. Cap lower, cut each line, and report where the hits are so the
      // model can narrow the pattern instead of reading a wall of them.
      const limit = clamp(args.maxMatches, 200, 1, 500);
      const perFile = new Map<string, number>();
      let total = 0;
      const matches: Array<{ path: string; line: number; text: string }> = [];
      await walk(root, async (fullPath, relative) => {
        if (include && !include.test(relative)) return true;
        // A grep that walks the tree would read the key files the read gate
        // just refused, so the same deny-list applies per file.
        if ((await checkReadable(fullPath)).blocked) return true;
        const stat = await fs.stat(fullPath);
        if (stat.size > MAX_FILE_BYTES) return true;
        const text = await fs.readFile(fullPath, 'utf8').catch(() => '');
        for (const [index, line] of text.split(/\r?\n/).entries()) {
          pattern.lastIndex = 0;
          if (!pattern.test(line)) continue;
          total++;
          perFile.set(relative, (perFile.get(relative) || 0) + 1);
          if (matches.length < limit) {
            matches.push({
              path: fullPath,
              line: index + 1,
              text: line.length > 400 ? `${line.slice(0, 400)}… (+${line.length - 400} chars)` : line,
            });
          }
          if (total >= 2000) return false;
        }
        return total < 2000;
      });
      return success({
        root,
        pattern: args.pattern,
        matches,
        total,
        files: [...perFile.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 20)
          .map(([file, count]) => ({ file, count })),
        truncated: total > matches.length,
        ...(total > matches.length ? { note: `showing ${matches.length} of ${total} matches; narrow the pattern or raise maxMatches` } : {}),
      });
    } catch (error) { return failure(error); }
  }
}

interface ShellRequest {
  command: string;
  cwd?: string;
  timeout?: number;
  label: string;
}

export class ShellTool extends Tool {
  get name(): string { return 'bash'; }
  get description(): string {
    return `Run shell command(s) using ${shellChoice().describe()}. Pass one command in command, or several independent ones in commands to run them all in parallel and get one result per command (e.g. build + test + lint at once). Use cwd and timeout (ms) when needed.`;
  }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', properties: {
      command: { type: 'string', description: 'A single command to run.' },
      commands: { type: 'array', minItems: 1, description: 'Independent commands to run in parallel. Each entry is a string, or an object {command, cwd?, timeout?}.', items: { anyOf: [
        { type: 'string' },
        { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string' }, timeout: { type: 'integer', minimum: 1000, maximum: 300000 } }, required: ['command'] },
      ] } },
      cwd: { type: 'string' }, timeout: { type: 'integer', minimum: 1000, maximum: 300000 },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const requests: ShellRequest[] = [];
      if (Array.isArray(args.commands) && args.commands.length) {
        args.commands.forEach((entry: any, index: number) => {
          const spec = typeof entry === 'string' ? { command: entry } : (entry || {});
          const command = String(spec.command ?? '');
          if (!command.trim()) throw new Error(`commands[${index}].command is required`);
          requests.push({
            command,
            cwd: spec.cwd != null ? String(spec.cwd) : undefined,
            timeout: spec.timeout != null ? Number(spec.timeout) : undefined,
            label: String(index + 1),
          });
        });
      } else {
        if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('command is required (or pass commands:[] to run several in parallel)');
        requests.push({
          command: args.command,
          cwd: args.cwd != null ? String(args.cwd) : undefined,
          timeout: args.timeout != null ? Number(args.timeout) : undefined,
          label: '',
        });
      }
      // One policy check per command, before anything is spawned. A refusal is
      // reported per command so a parallel batch tells you which one was blocked.
      for (const request of requests) {
        const verdict = context.sandbox?.checkShell(request.command);
        if (verdict && !verdict.allowed) {
          return failure(`${verdict.reason}${request.label ? ` (command ${request.label})` : ''}`);
        }
      }
      const results = await Promise.all(requests.map((request) => this.runOne(request, args, context)));
      if (results.length === 1) return results[0];
      const failed = results.filter((result) => !result.success).length;
      return {
        success: failed === 0,
        data: { parallel: results.length, failed, results: results.map((result) => result.data) },
        error: failed ? `${failed} of ${results.length} parallel commands failed (see results[].stderr)` : undefined,
      };
    } catch (error) { return failure(error); }
  }

  private async runOne(request: ShellRequest, args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const cwd = request.cwd ? resolvePath(request.cwd, context.cwd) : context.cwd;
      // Resolved once per call so the catch block can ask what ran.
      const shell = shellChoice();
      const timeout = clamp(request.timeout ?? args.timeout, 30_000, 1_000, 300_000);
      try {
        // Wrapped in an OS sandbox when one exists; the plain shell otherwise.
        const launch = context.sandbox?.launch(request.command, cwd, { shell });
        const sandboxed = launch && launch.backend !== 'none';
        // An injected shell provider replaces this spawn entirely. Nothing above
        // changes: the same policy check ran, the same argv is built, and the
        // output goes through the same spill/compact path. A provider that does
        // not execute returns `executed: false`, which is reported as
        // `simulated` below rather than silently passing for output.
        if (context.shell) {
          const provided = await context.shell.run({ command: request.command, cwd, timeoutMs: timeout, signal: context.signal });
          return this.settle(request, cwd, args, context, {
            stdout: provided.stdout,
            stderr: provided.stderr,
            backend: provided.backend,
            executed: provided.executed,
            code: provided.code,
            launch,
          });
        }
        const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          // chcp is a cmd.exe builtin; bash already speaks UTF-8.
          const command = shell.kind === 'cmd' ? `chcp 65001 >nul & ${request.command}` : request.command;
          // The recording proxy, when one is up for this session. Injected here
          // rather than left to the model: a command that reaches the network
          // without passing through it leaves no evidence, and evidence is the
          // only thing that separates "I tested this" from "I believe this".
          // `null` when nothing is recording, so an ordinary shell is unaffected.
          const proxyEnv = proxyEnvFor(context);
          const options = { cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', ...(shell.kind === 'bash' ? { MSYS_NO_PATHCONV: '1' } : {}), ...(proxyEnv || {}) } };
          const onDone = (error: any, stdout: string, stderr: string) => {
            clearTimeout(timer);
            context.signal?.removeEventListener('abort', cancel);
            if (error) reject(Object.assign(error, { stdout, stderr }));
            else resolve({ stdout, stderr });
          };
          const child = sandboxed
            ? execFile(launch!.file, launch!.args, options, onDone)
            : execFile(shell.file, shell.args(command), options, onDone);
          const cancel = () => {
            if (process.platform === 'win32' && child.pid) {
              execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
            } else {
              child.kill('SIGTERM');
              setTimeout(() => { try { child.kill('SIGKILL'); } catch { } }, 5000);
            }
          };
          const timer = setTimeout(cancel, timeout);
          context.signal?.addEventListener('abort', cancel, { once: true });
          if (context.signal?.aborted) cancel();
        });
        return this.settle(request, cwd, args, context, { stdout: result.stdout, stderr: result.stderr, launch });
      } catch (error: any) {
        const stdoutLabel = request.label ? `stdout-${request.label}` : 'stdout';
        const stderrLabel = request.label ? `stderr-${request.label}` : 'stderr';
        await spillOutput(String(error.stdout || ''), context.taskId, stdoutLabel);
        // The cmd translation table only helps when cmd is what ran.
        const rawStderr = shell.kind === 'cmd'
          ? withWindowsShellHint(request.command, String(error.stderr || error.message || 'command failed'))
          : String(error.stderr || error.message || 'command failed');
        await spillOutput(rawStderr, context.taskId, stderrLabel);
        const compactErr = compactOutput(rawStderr, { maxChars: 8_000 });
        return {
          success: false,
          data: {
            command: request.command,
            cwd,
            stdout: compactOutput(String(error.stdout || '')).text,
            stderr: compactErr.text,
            exitCode: Number(error.code) || 1,
          },
          error: compactErr.text,
        };
      }
    } catch (error) { return failure(error); }
  }

  /**
   * Turn raw output into the tool result.
   *
   * Shared by the local spawn and an injected provider so the two cannot drift:
   * the spill, the compaction, the notes and the exit-code handling are the same
   * code, and only the source of the bytes differs.
   *
   * `executed: false` becomes `simulated: true` rather than a success with empty
   * output. A caller that ignored it would otherwise report work it never did.
   */
  private async settle(
    request: ShellRequest,
    cwd: string,
    _args: Record<string, any>,
    context: ToolContext,
    outcome: {
      stdout: string;
      stderr: string;
      launch?: { backend: string; notes: string[] } | null;
      executed?: boolean;
      backend?: string;
      code?: number;
    },
  ): Promise<ToolResult> {
    const stdoutLabel = request.label ? `stdout-${request.label}` : 'stdout';
    const stderrLabel = request.label ? `stderr-${request.label}` : 'stderr';
    // Spill first (that keeps the full text on disk), then compact what the model
    // sees. Colour codes and the middle of a long list are most of a build log's
    // token cost and none of its information.
    const rawOut = outcome.stdout || '';
    const rawErr = outcome.stderr || '';
    const stdout = await spillOutput(rawOut, context.taskId, stdoutLabel);
    const stderr = await spillOutput(rawErr, context.taskId, stderrLabel);
    const compactOut = compactOutput(rawOut);
    const compactErr = compactOutput(rawErr, { maxChars: 8_000 });
    const notes = [compactionNote(compactOut), compactionNote(compactErr)].filter(Boolean) as string[];
    const executed = outcome.executed !== false;
    const { launch } = outcome;
    return success({
      command: request.command,
      cwd,
      stdout: compactOut.text,
      stderr: compactErr.text,
      exitCode: executed ? 0 : (outcome.code ?? 0),
      ...(executed ? {} : { simulated: true, simulatedBy: outcome.backend ?? 'unknown provider' }),
      truncated: stdout.truncated || stderr.truncated,
      ...(notes.length ? { outputNotes: notes } : {}),
      fullOutputPath: stdout.fullPath || stderr.fullPath,
      ...(launch ? { sandbox: launch.backend, ...(launch.notes.length ? { sandboxNotes: launch.notes } : {}) } : {}),
    });
  }
}

export class WebFetchTool extends Tool {
  get name(): string { return 'webfetch'; }
  get description(): string { return 'Fetch a URL and return its readable content as markdown. Scripts, styles, navigation and footers are dropped, so what comes back is prose, headings, lists, code and tables -- not markup. Set raw=true only when the task is about the markup itself (scraping a selector, inspecting metadata). You may set the User-Agent when a site serves different content to different clients.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['url'], properties: {
      url: { type: 'string', format: 'uri' },
      raw: { type: 'boolean', description: 'Return the page verbatim instead of extracting its content. Only for markup-level work.' },
      format: { type: 'string', enum: ['markdown', 'text'], description: 'markdown keeps headings, lists, links and code fences; text is plain prose. Default markdown.' },
      timeout: { type: 'integer', minimum: 1, maximum: 120 },
      user_agent: { type: 'string', description: 'Override the User-Agent. Useful when a site returns a login wall or a degraded page to the default browser UA, or when the mobile page is the readable one.' },
      accept_language: { type: 'string', description: 'Override Accept-Language, e.g. "en-US,en;q=0.9".' },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.url !== 'string' || !/^https?:\/\//i.test(args.url)) throw new Error('url must be an http(s) URL');
      const timeoutSeconds = clamp(args.timeout, 30, 1, 120);
      const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      // The model chooses the client identity; the default is a plain desktop
      // browser because most sites are happier with that than with a bot string.
      const userAgent = typeof args.user_agent === 'string' && args.user_agent.trim()
        ? args.user_agent.trim().slice(0, 400)
        : DEFAULT_USER_AGENT;
      const acceptLanguage = typeof args.accept_language === 'string' && args.accept_language.trim()
        ? args.accept_language.trim().slice(0, 120)
        : 'zh-CN,zh;q=0.9,en;q=0.8';
      const response = await egressFetch(args.url, { signal, headers: {
        'User-Agent': userAgent,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': acceptLanguage,
      } }, timeoutSeconds * 1000);
      const html = await response.text();
      const contentType = response.headers.get('content-type') || '';
      const page = readable(html, contentType, {
        raw: args.raw === true,
        plain: args.format === 'text',
        base: response.url || args.url,
      });
      const limited = limitOutput(page.content);
      return success({
        url: response.url, status: response.status, contentType,
        title: page.title, content: limited.text, truncated: limited.truncated,
        ...(page.kind === 'binary' ? { note: 'the body is not text; content is a description of it' } : {}),
      });
    } catch (error) { return failure(error); }
  }
}

export class WebSearchTool extends Tool {
  get name(): string { return 'websearch'; }
  get description(): string { return 'Search the web through Core and return titles, URLs, and snippets.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['query'], properties: {
      query: { type: 'string' }, numResults: { type: 'integer', minimum: 1, maximum: 20 },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.query !== 'string' || !args.query.trim()) throw new Error('query is required');
      const endpoint = new URL(`${coreHttpBase()}/api/search`);
      endpoint.searchParams.set('q', args.query);
      const limit = clamp(args.numResults, 5, 1, 20);
      endpoint.searchParams.set('n', String(limit));
      const timeout = AbortSignal.timeout(30000);
      const signal = context?.signal ? AbortSignal.any([timeout, context.signal]) : timeout;
      const response = await coreFetch(endpoint.toString(), { headers: coreHeaders(), signal });
      if (!response.ok) throw new Error(`search returned ${response.status}`);
      const body: any = await response.json();
      const results = Array.isArray(body.results)
        ? body.results.slice(0, limit).map((item: any) => ({ title: item.title || '', url: item.url || '', snippet: item.snippet || item.content || '' }))
        : [];
      return success({ query: args.query, engine: body?.engine || 'core', results });
    } catch (error) { return failure(error); }
  }
}




export class TodoWriteTool extends Tool {
  get name(): string { return 'todowrite'; }
  get description(): string { return 'Replace the current task todo list with explicit pending/in_progress/completed items.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['todos'], properties: { todos: { type: 'array', items: { type: 'object', required: ['content', 'status'], properties: {
      id: { type: 'string' }, content: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'completed', 'cancelled'] }, priority: { type: 'string', enum: ['high', 'medium', 'low'] },
    }}}}};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      if (!Array.isArray(args.todos)) throw new Error('todos must be an array');
      const todos: TodoItem[] = args.todos.map((item: any, index: number) => {
        if (!item || typeof item.content !== 'string' || !item.content.trim()) throw new Error(`todo ${index + 1} needs content`);
        if (!['pending', 'in_progress', 'completed', 'cancelled'].includes(item.status)) throw new Error(`todo ${index + 1} has invalid status`);
        return { id: typeof item.id === 'string' && item.id ? item.id : randomUUID(), content: item.content.trim(), status: item.status, priority: item.priority };
      });
      const current = context.todo ?? (context.todo = []);
      current.splice(0, current.length, ...todos);
      return success({ todos: current });
    } catch (error) { return failure(error); }
  }
}

export class SkillTool extends Tool {
  constructor(private readonly skills: SkillRegistry) { super(); }
  get name(): string { return 'skill'; }
  get description(): string { return 'Load the full instructions for an available Agent skill.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['name'], properties: { name: { type: 'string' } } };
  }
  async execute(args: Record<string, any>): Promise<ToolResult> {
    if (typeof args.name !== 'string' || !args.name.trim()) return failure('name is required');
    const skill = this.skills.get(args.name.trim());
    if (!skill) return failure(`skill '${args.name}' not found`);
    // A pack ships files, and they are the part that cannot be inferred from the
    // prose: scripts to run, tables to read. Returning their paths is what makes
    // the pack usable; without them the agent would reimplement the script from
    // its description and get a different answer.
    const payload: Record<string, any> = { name: skill.name, description: skill.description, content: skill.content, tags: skill.tags };
    if (skill.dir) payload.dir = skill.dir;
    if (skill.files?.length) payload.files = skill.files;
    return success(payload);
  }
}

export class TaskTool extends Tool {
  get name(): string { return 'task'; }
  get description(): string { return 'Delegate a focused subtask to a sub-agent and return its final result.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' }, agentType: { type: 'string', description: 'Optional sub-agent type such as code or research.' } } };
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    if (!context.runSubAgent) return failure('sub-agent execution is unavailable');
    if (typeof args.prompt !== 'string' || !args.prompt.trim()) return failure('prompt is required');
    try { return success({ result: await context.runSubAgent(args.prompt, typeof args.agentType === 'string' ? args.agentType : undefined) }); } catch (error) { return failure(error); }
  }
}

export class McpTool extends Tool {
  get name(): string { return 'mcp'; }
  get description(): string { return 'List or call tools supplied by configured MCP servers.'; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['list', 'call'] }, server: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } } };
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    if (!context.mcp) return failure('0kay-mcp is not configured');
    try {
      if (args.action === 'list') return success({ tools: context.mcp.listTools() });
      if (args.action !== 'call') throw new Error('action must be list or call');
      if (typeof args.server !== 'string' || typeof args.tool !== 'string') throw new Error('server and tool are required for a call');
      const call = context.mcp.callTool(args.server, args.tool, args.args && typeof args.args === 'object' ? args.args : {});
      const result = await raceAbort(call, context.signal, `MCP call ${args.server}:${args.tool} aborted`);
      return success({ server: args.server, tool: args.tool, result });
    } catch (error) { return failure(error); }
  }
}

const MAC_KEY_CODES: Record<string, number> = {
  return: 36, enter: 36, tab: 48, space: 49, delete: 51, backspace: 51, escape: 53, esc: 53,
  left: 123, right: 124, down: 125, up: 126, home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

const MAC_MODIFIERS: Record<string, string> = {
  cmd: 'command down', command: 'command down', meta: 'command down', super: 'command down',
  ctrl: 'control down', control: 'control down', alt: 'option down', option: 'option down', shift: 'shift down',
};

const LINUX_KEYS: Record<string, string> = {
  cmd: 'super', command: 'super', meta: 'super', win: 'super',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', shift: 'shift',
  return: 'Return', enter: 'Return', escape: 'Escape', esc: 'Escape', space: 'space', tab: 'Tab',
  delete: 'Delete', backspace: 'BackSpace', left: 'Left', right: 'Right', up: 'Up', down: 'Down',
  home: 'Home', end: 'End', pageup: 'Prior', pagedown: 'Next',
};

function appleScriptEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n');
}

export function appleScriptForKey(raw: string): string {
  const parts = raw.split('+').map((part) => part.trim()).filter(Boolean);
  const key = parts.pop() || '';
  if (!key) throw new Error('key is required');
  const modifiers: string[] = [];
  for (const part of parts) {
    const clause = MAC_MODIFIERS[part.toLowerCase()];
    if (clause && !modifiers.includes(clause)) modifiers.push(clause);
  }
  const using = modifiers.length ? ` using {${modifiers.join(', ')}}` : '';
  const code = MAC_KEY_CODES[key.toLowerCase()];
  if (code !== undefined) return `key code ${code}${using}`;
  if ([...key].length === 1) return `keystroke "${appleScriptEscape(key)}"${using}`;
  throw new Error(`unsupported key: ${raw}`);
}

export function linuxKeyExpression(raw: string): string {
  return raw.split('+').map((part) => part.trim()).filter(Boolean)
    .map((part) => LINUX_KEYS[part.toLowerCase()] ?? part).join('+');
}

export interface DesktopFrame {
  image: string;
  mime: string;
  width: number;
  height: number;
  at: number;
}

const STREAM_WIDTH = 1024;
const STREAM_QUALITY = 50;
const STREAM_MIN_INTERVAL_MS = 66;

export class ComputerUseTool extends Tool {
  private tail: Promise<unknown> = Promise.resolve();
  private streamFrameCache: DesktopFrame | null = null;
  private streamFrameAt = 0;
  get name(): string { return 'computeruse'; }
  get description(): string { return 'Operate the Agent host computer: screenshot, list open windows, move/click the mouse, type text, or press keys. Supports Windows, macOS and Linux hosts. Requires explicit computer-use permission.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['screenshot', 'listwindows', 'move', 'click', 'doubleclick', 'scroll', 'drag', 'type', 'key'] }, x: { type: 'integer' }, y: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right'] }, text: { type: 'string' }, key: { type: 'string' }, delta: { type: 'integer', minimum: -20, maximum: 20, description: 'Scroll notches: positive down, negative up' }, duration: { type: 'integer', minimum: 0, maximum: 5000, description: 'Drag duration in ms (drag only)' },
    }};
  }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    const run = this.tail.then(() => this.executeDesktop(args, context));
    this.tail = run.catch(() => undefined);
    return run;
  }
  private async executeDesktop(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    try {
      context?.signal?.throwIfAborted();
      const action = String(args.action || '');
      switch (action) {
        case 'listwindows': return success(await this.listWindows(context));
        case 'screenshot': return success(await this.screenshot(context));
        case 'type': return success(await this.typeText(args, context));
        case 'key': return success(await this.pressKey(args, context));
        case 'move': return success(await this.pointer(args, false, context));
        case 'click': return success(await this.pointer(args, true, context));
        case 'doubleclick':
          return success(await this.pointer({ ...args, double: true }, true, context));
        case 'scroll': return success(await this.scroll(args, context));
        case 'drag': return success(await this.drag(args, context));
        default: throw new Error('invalid computer action');
      }
    } catch (error) { return failure(error); }
  }

  private run(file: string, args: string[], context?: ToolContext, timeout = 30_000): Promise<{ stdout: string; stderr: string }> {
    return promisify(execFile)(file, args, { timeout, windowsHide: true, signal: context?.signal, maxBuffer: 32 << 20 }) as Promise<{ stdout: string; stderr: string }>;
  }

  private async hasCommand(name: string, context?: ToolContext): Promise<boolean> {
    try {
      if (process.platform === 'win32') await this.run('where', [name], context, 8000);
      else await this.run('/bin/sh', ['-c', `command -v ${name}`], context, 8000);
      return true;
    } catch { return false; }
  }

  private async requireCommand(name: string, context: ToolContext | undefined, hint: string): Promise<void> {
    if (!(await this.hasCommand(name, context))) throw new Error(`computeruse needs \`${name}\` on this host (${hint})`);
  }

  private tryNative(action: (native: PosixInput) => boolean | void): boolean {
    const native = posixInput();
    if (!native) return false;
    try { return action(native) !== false; } catch { return false; }
  }

  async streamFrame(context?: ToolContext, after = 0): Promise<DesktopFrame | null> {
    const now = Date.now();
    if (!this.streamFrameCache || now - this.streamFrameAt >= STREAM_MIN_INTERVAL_MS) {
      if (process.platform === 'win32') {
        if (!nativeAvailable()) return null;
        const shot = ensureNative().capture(STREAM_WIDTH, STREAM_QUALITY);
        this.streamFrameCache = { image: shot.buffer.toString('base64'), mime: 'image/jpeg', width: shot.width, height: shot.height, at: now };
      } else {
        const shot = await this.screenshot(context);
        this.streamFrameCache = { image: shot.base64, mime: shot.mime, width: shot.width || 0, height: shot.height || 0, at: now };
      }
      this.streamFrameAt = now;
    }
    const frame = this.streamFrameCache;
    return frame.at <= after ? { ...frame, image: '' } : frame;
  }

  streamAlive(): boolean {
    return process.platform === 'win32' ? nativeAvailable() : true;
  }

  private async screenshot(context?: ToolContext) {
    if (process.platform === 'win32') {
      const shot = ensureNative().capture(0, 82);
      const file = path.join(os.tmpdir(), `0kay-screen-${Date.now()}-${randomUUID()}.jpg`);
      await fs.writeFile(file, shot.buffer);
      return {
        path: file,
        preview: file,
        sha256: createHash('sha256').update(shot.buffer).digest('hex'),
        width: shot.width,
        height: shot.height,
        mime: 'image/jpeg',
        base64: shot.buffer.toString('base64'),
        coordinateSpace: 'original screen pixels (width/height)',
      };
    }
    const stamp = `${Date.now()}-${randomUUID()}`;
    const png = path.join(os.tmpdir(), `0kay-screen-${stamp}.png`);
    const jpg = path.join(os.tmpdir(), `0kay-screen-${stamp}.jpg`);
    let previewPath = png;
    let mime = 'image/png';
    if (process.platform === 'darwin') {
      await this.run('screencapture', ['-x', png], context);
      previewPath = (await this.downscaleMac(png, jpg, context)) ? jpg : png;
      mime = previewPath === jpg ? 'image/jpeg' : 'image/png';
    } else if (process.platform === 'linux') {
      await this.captureLinux(png, context);
      previewPath = (await this.downscaleLinux(png, jpg, context)) ? jpg : png;
      mime = previewPath === jpg ? 'image/jpeg' : 'image/png';
    } else {
      throw new Error(`computeruse is not supported on ${process.platform}`);
    }
    const pngBytes = await fs.readFile(png);
    const previewBytes = await fs.readFile(previewPath);
    return {
      path: png,
      preview: previewPath,
      sha256: createHash('sha256').update(pngBytes).digest('hex'),
      width: pngBytes.length > 24 ? pngBytes.readUInt32BE(16) : undefined,
      height: pngBytes.length > 24 ? pngBytes.readUInt32BE(20) : undefined,
      mime,
      base64: previewBytes.toString('base64'),
      coordinateSpace: 'original screen pixels (width/height), not resized preview pixels',
    };
  }

  private async downscaleMac(png: string, jpg: string, context?: ToolContext): Promise<boolean> {
    try { await this.run('sips', ['-Z', '1280', '-s', 'format', 'jpeg', png, '--out', jpg], context); } catch { return false; }
    return fs.stat(jpg).then(() => true).catch(() => false);
  }

  private async downscaleLinux(png: string, jpg: string, context?: ToolContext): Promise<boolean> {
    const attempts: Array<[string, string[]]> = [
      ['magick', ['-resize', '1280x', '-quality', '82', png, jpg]],
      ['convert', ['-resize', '1280x', '-quality', '82', png, jpg]],
      ['ffmpeg', ['-y', '-loglevel', 'error', '-i', png, '-vf', 'scale=1280:-1', jpg]],
      ['python3', ['-c', 'import sys\nfrom PIL import Image\nim=Image.open(sys.argv[1]);im.thumbnail((1280,1280));im.convert("RGB").save(sys.argv[2],"JPEG",quality=82)', png, jpg]],
    ];
    for (const [cmd, args] of attempts) {
      if (!(await this.hasCommand(cmd, context))) continue;
      try { await this.run(cmd, args, context); } catch { continue; }
      if (await fs.stat(jpg).then(() => true).catch(() => false)) return true;
    }
    return false;
  }

  private async captureLinux(png: string, context?: ToolContext): Promise<void> {
    const backends: Array<[string, string[]]> = [
      ['grim', [png]],
      ['scrot', ['-o', png]],
      ['import', ['-window', 'root', png]],
      ['gnome-screenshot', ['-f', png]],
      ['spectacle', ['-b', '-n', '-o', png]],
    ];
    for (const [cmd, args] of backends) {
      if (!(await this.hasCommand(cmd, context))) continue;
      await this.run(cmd, args, context, 40_000);
      return;
    }
    throw new Error('computeruse screenshot needs grim, scrot, ImageMagick import, gnome-screenshot or spectacle on Linux');
  }

  private async listWindows(context?: ToolContext) {
    let windows: string[];
    if (process.platform === 'win32') {
      windows = ensureNative().listWindows();
    } else if (process.platform === 'darwin') {
      const script = 'tell application "System Events" to get name of (processes where background only is false)';
      const { stdout } = await this.run('osascript', ['-e', script], context);
      windows = String(stdout || '').split(/,\s*/).map((line) => line.trim()).filter(Boolean);
    } else if (process.platform === 'linux') {
      windows = await this.listWindowsLinux(context);
    } else {
      throw new Error(`computeruse is not supported on ${process.platform}`);
    }
    return { windows, count: windows.length };
  }

  private async listWindowsLinux(context?: ToolContext): Promise<string[]> {
    if (await this.hasCommand('wmctrl', context)) {
      const { stdout } = await this.run('wmctrl', ['-l'], context);
      return String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        .map((line) => line.replace(/^\S+\s+\S+\s+\S+\s+/, ''));
    }
    await this.requireCommand('xdotool', context, 'install xdotool or wmctrl');
    const { stdout } = await this.run('xdotool', ['search', '--onlyvisible', '--name', '.*', 'getwindowname', '%@'], context);
    return String(stdout || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  private async typeText(args: Record<string, any>, context?: ToolContext) {
    const text = String(args.text ?? '');
    if (!text) throw new Error('text is required');
    if (process.platform === 'win32') {
      ensureNative().typeText(text);
    } else if (process.platform === 'darwin') {
      if (!this.tryNative((native) => native.typeText(text))) {
        await this.run('osascript', ['-e', `tell application "System Events" to keystroke "${appleScriptEscape(text)}"`], context);
      }
    } else if (process.platform === 'linux') {
      if (!this.tryNative((native) => native.typeText(text))) {
        await this.requireCommand('xdotool', context, 'install xdotool');
        await this.run('xdotool', ['type', '--', text], context);
      }
    } else {
      throw new Error(`computeruse is not supported on ${process.platform}`);
    }
    return { action: 'type', sent: text };
  }

  private async pressKey(args: Record<string, any>, context?: ToolContext) {
    const raw = String(args.key ?? '');
    if (!raw) throw new Error('key is required');
    if (process.platform === 'win32') {
      ensureNative().pressHotkey(raw);
    } else if (process.platform === 'darwin') {
      if (!this.tryNative((native) => native.pressHotkey(raw))) {
        await this.run('osascript', ['-e', `tell application "System Events" to ${appleScriptForKey(raw)}`], context);
      }
    } else if (process.platform === 'linux') {
      if (!this.tryNative((native) => native.pressHotkey(raw))) {
        await this.requireCommand('xdotool', context, 'install xdotool');
        await this.run('xdotool', ['key', '--', linuxKeyExpression(raw)], context);
      }
    } else {
      throw new Error(`computeruse is not supported on ${process.platform}`);
    }
    return { action: 'key', sent: raw };
  }

  private async scroll(args: Record<string, any>, context?: ToolContext) {
    const delta = args.delta;
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 20) throw new Error('delta must be a nonzero integer between -20 and 20');
    if (process.platform === 'win32') {
      ensureNative().scroll(delta);
    } else if (process.platform === 'linux') {
      if (!this.tryNative((native) => native.scroll(delta))) {
        await this.requireCommand('xdotool', context, 'install xdotool');
        await this.run('xdotool', ['click', '--repeat', String(Math.abs(delta)), '--delay', '30', delta > 0 ? '5' : '4'], context);
      }
    } else if (process.platform === 'darwin') {
      if (!this.tryNative((native) => native.scroll(delta))) {
        await this.requireCommand('osascript', context, 'macOS automation permission required');
        await this.run('osascript', ['-l', 'JavaScript', '-e', `ObjC.import('CoreGraphics'); $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateScrollWheelEvent(null, 1, 1, ${-delta}));`], context);
      }
    } else throw new Error(`computeruse is not supported on ${process.platform}`);
    return { action: 'scroll', delta };
  }

  private async drag(args: Record<string, any>, context?: ToolContext) {
    const fromX = clamp(args.x, -1, 0, 100000), fromY = clamp(args.y, -1, 0, 100000);
    const toX = clamp(args.x2, -1, 0, 100000), toY = clamp(args.y2, -1, 0, 100000);
    if (fromX < 0 || fromY < 0 || toX < 0 || toY < 0) throw new Error('x, y, x2 and y2 are required');
    const button = args.button === 'right' ? 'right' : 'left';
    const duration = clamp(args.duration, 300, 0, 5000);
    if (process.platform === 'win32') {
      ensureNative().drag(fromX, fromY, toX, toY, button, duration);
    } else if (process.platform === 'darwin') {
      if (!this.tryNative((native) => native.drag(fromX, fromY, toX, toY, button, duration))) {
        await this.requireCommand('cliclick', context, 'brew install cliclick');
        await this.run('cliclick', [`dd:${fromX},${fromY}`, `dm:${toX},${toY}`, `du:${toX},${toY}`], context);
      }
    } else if (process.platform === 'linux') {
      if (!this.tryNative((native) => native.drag(fromX, fromY, toX, toY, button, duration))) {
        await this.requireCommand('xdotool', context, 'install xdotool');
        const code = button === 'right' ? '3' : '1';
        await this.run('xdotool', ['mousemove', String(fromX), String(fromY), 'mousedown', code], context);
        await this.run('xdotool', ['mousemove', String(toX), String(toY)], context);
        await this.run('xdotool', ['mouseup', code], context);
      }
    } else throw new Error(`computeruse is not supported on ${process.platform}`);
    return { action: 'drag', from: { x: fromX, y: fromY }, to: { x: toX, y: toY }, button };
  }

  private async pointer(args: Record<string, any>, click: boolean, context?: ToolContext) {
    const x = clamp(args.x, -1, 0, 100000);
    const y = clamp(args.y, -1, 0, 100000);
    if (x < 0 || y < 0) throw new Error('x and y are required');
    const button = args.button === 'right' ? 'right' : 'left';
    if (process.platform === 'win32') {
      const native = ensureNative();
      if (click) native.click(x, y, button, !!args.double);
      else native.moveMouse(x, y);
    } else if (process.platform === 'darwin') {
      if (!this.tryNative((native) => (click ? native.click(x, y, button, !!args.double) : native.moveMouse(x, y)))) {
        await this.requireCommand('cliclick', context, 'brew install cliclick');
        const command = click ? `${args.double ? 'dc' : button === 'right' ? 'rc' : 'c'}:${x},${y}` : `m:${x},${y}`;
        await this.run('cliclick', [command], context);
      }
    } else if (process.platform === 'linux') {
      if (!this.tryNative((native) => (click ? native.click(x, y, button, !!args.double) : native.moveMouse(x, y)))) {
        await this.requireCommand('xdotool', context, 'install xdotool');
        const args2 = click ? ['mousemove', String(x), String(y), 'click', '--repeat', args.double ? '2' : '1', '--delay', '60', button === 'right' ? '3' : '1'] : ['mousemove', String(x), String(y)];
        await this.run('xdotool', args2, context);
      }
    } else {
      throw new Error(`computeruse is not supported on ${process.platform}`);
    }
    return { action: click ? 'click' : 'move', x, y, button: click ? button : undefined };
  }
}

function parseDocBlocks(text: string): DocBlock[] {
  const blocks: DocBlock[] = [];
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    if (!line.trim()) continue;
    if (line.startsWith('### ')) blocks.push({ type: 'subheading', text: line.slice(4) });
    else if (line.startsWith('## ')) blocks.push({ type: 'heading', text: line.slice(3) });
    else if (line.startsWith('# ')) blocks.push({ type: 'heading', text: line.slice(2) });
    else if (/^\s*[-*•]\s+/.test(line)) blocks.push({ type: 'bullet', text: line.replace(/^\s*[-*•]\s+/, '') });
    else blocks.push({ type: 'paragraph', text: line });
  }
  return blocks;
}

export class DocumentTool extends Tool {
  get name(): string { return 'document'; }
  get description(): string { return 'Create a Word document (.docx) or a Markdown/text file. Provide a title and the body as Markdown (headings #, ##, bullets -, paragraphs); it is converted to a real .docx by default.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['path'], properties: {
      path: { type: 'string', description: 'Output file path, e.g. report.docx or notes.md.' },
      title: { type: 'string' },
      content: { type: 'string', description: 'Body as Markdown.' },
      blocks: { type: 'array', items: { type: 'object', required: ['text'], properties: { type: { type: 'string', enum: ['title', 'heading', 'subheading', 'paragraph', 'bullet'] }, text: { type: 'string' } } } },
      format: { type: 'string', enum: ['docx', 'md', 'txt'], description: 'Defaults to the file extension.' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const filePath = resolvePath(args.path, context.cwd);
      if (!isPathAllowed(filePath)) throw new Error('path not allowed: outside workspace roots');
      const ext = path.extname(filePath).toLowerCase().replace('.', '');
      const format = String(args.format || ext || 'docx').toLowerCase();
      const blocks: DocBlock[] = Array.isArray(args.blocks) && args.blocks.length
        ? args.blocks.map((b: any) => ({ type: b?.type || 'paragraph', text: String(b?.text ?? '') }))
        : parseDocBlocks(String(args.content ?? ''));
      const title = String(args.title ?? '').trim();
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      if (format === 'md' || format === 'txt') {
        const chunks: string[] = [];
        if (title) chunks.push(`# ${title}`);
        let bullets: string[] = [];
        const flushBullets = () => {
          if (bullets.length) {
            chunks.push(bullets.join('\n'));
            bullets = [];
          }
        };
        // The caller usually repeats the title as the first heading. Print it
        // once — twice looks like a template that failed.
        let droppedDuplicateTitle = !title;
        for (const block of blocks) {
          if (!droppedDuplicateTitle && (block.type === 'title' || block.type === 'heading') && block.text.trim() === title.trim()) {
            droppedDuplicateTitle = true;
            continue;
          }
          if (block.type === 'bullet') {
            bullets.push(`- ${block.text}`);
            continue;
          }
          flushBullets();
          if (block.type === 'heading') chunks.push(`## ${block.text}`);
          else if (block.type === 'subheading') chunks.push(`### ${block.text}`);
          else chunks.push(block.text);
        }
        flushBullets();
        // Markdown needs a blank line between a paragraph and the next block, or
        // the renderer glues them into one wall of text.
        const text = chunks.join('\n\n') + '\n';
        await fs.writeFile(filePath, text, 'utf8');
        return success({ path: filePath, format, bytes: Buffer.byteLength(text), blocks: blocks.length });
      }
      const buffer = buildDocx({ title, blocks });
      await fs.writeFile(filePath, buffer);
      return success({ path: filePath, format: 'docx', bytes: buffer.length, blocks: blocks.length });
    } catch (error) { return failure(error); }
  }
}

export class SlidesTool extends Tool {
  get name(): string { return 'slides'; }
  get description(): string { return 'Create a PowerPoint presentation (.pptx) from a title and a list of slides (each with a title and bullet points).'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['path', 'slides'], properties: {
      path: { type: 'string', description: 'Output .pptx path.' },
      title: { type: 'string', description: 'Deck title (used only if the first slide has no title).' },
      slides: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        title: { type: 'string' }, bullets: { type: 'array', items: { type: 'string' } },
      } } },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      if (!Array.isArray(args.slides) || args.slides.length === 0) throw new Error('slides must be a non-empty array');
      const filePath = resolvePath(args.path, context.cwd);
      if (!isPathAllowed(filePath)) throw new Error('path not allowed: outside workspace roots');
      const slides: SlideSpec[] = args.slides.map((s: any) => ({
        title: String(s?.title ?? ''),
        bullets: Array.isArray(s?.bullets) ? s.bullets.map((b: any) => String(b)) : [],
      }));
      const buffer = buildPptx({ title: String(args.title ?? ''), slides });
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, buffer);
      return success({ path: filePath, format: 'pptx', bytes: buffer.length, slides: slides.length });
    } catch (error) { return failure(error); }
  }
}

export class BrowserTool extends Tool {
  get name(): string { return 'browser'; }
  get description(): string { return 'Automate a real browser. action=snapshot numbers the page and lists its controls with refs (e1, e2, ...) — do that first and pass `ref` to the actions that take a target, which is more reliable than inventing a CSS selector. Then goto/open a URL, click/dblclick/hover/type/fill/select/check/uncheck, press keys (combos like ctrl+a, shift+tab), screenshot, read text/html, eval JavaScript, wait for a selector, handle a JS dialog, go back/forward/reload, or manage tabs. Call action "status" for the live state.'; }
  get dangerous(): boolean { return true; }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['status', 'start', 'goto', 'open', 'snapshot', 'find', 'screenshot', 'frame', 'text', 'html', 'click', 'dblclick', 'hover', 'mouse', 'wheel', 'type', 'fill', 'select', 'check', 'uncheck', 'press', 'eval', 'wait', 'dialog', 'back', 'forward', 'reload', 'tabs', 'newtab', 'activate', 'closetab', 'stop', 'close'] },
      id: { type: 'string', description: 'Tab id for activate/closetab.' },
      url: { type: 'string' },
      selector: { type: 'string', description: 'CSS selector for the target element.' },
      ref: { type: 'string', description: 'A ref from the last snapshot (e.g. e12). Preferred over selector for anything the snapshot listed.' },
      query: { type: 'string', description: 'find: text to look for in the snapshot.' },
      regex: { type: 'string', description: 'find: a regular expression instead of query.' },
      value: { type: 'string', description: 'select: the option value or its visible label.' },
      submit: { type: 'boolean', description: 'fill: press Enter afterwards.' },
      accept: { type: 'boolean', description: 'dialog: accept (default) or dismiss.' },
      text: { type: 'string' }, key: { type: 'string' }, expression: { type: 'string' },
      x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', enum: ['left', 'right'] },
      count: { type: 'integer', description: 'click: number of clicks (2 = double-click).' },
      limit: { type: 'integer', description: 'snapshot: maximum nodes to list.' },
      fullPage: { type: 'boolean' }, timeout: { type: 'integer' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const command = String(args.action || '').toLowerCase();
      if (!command) throw new Error('action is required');
      const result = await browserController.action(command, args, context.signal);
      return success(result);
    } catch (error) { return failure(error); }
  }
}

export function resolveResearchSrc(): string {
  const candidates: string[] = [];
  if (process.env.LIFE_SRC) candidates.push(process.env.LIFE_SRC);
  if (process.env.KAY_ROOT) candidates.push(path.join(process.env.KAY_ROOT, 'life', 'src'));
  for (const start of [MODULE_DIR, process.cwd()]) {
    let dir = start;
    for (let i = 0; i < 8; i++) {
      candidates.push(path.join(dir, 'life', 'src'));
      candidates.push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const candidate of candidates) {
    try {
      if (existsSync(path.join(candidate, 'life', 'tools', 'research', '__main__.py'))) return candidate;
    } catch { }
  }
  throw new Error('life.tools.research not found — set LIFE_SRC to the life/src directory');
}

export class ResearchTool extends Tool {
  get name(): string { return 'research'; }
  get description(): string {
    return [
      'Produce publication artifacts with the standard `life.tools.research` toolkit (deterministic, CJK fonts ready).',
      'action="figure": spec={kind:"line|bar|grouped_bar|scatter|heatmap", path?, ...chart kwargs} -> PNG.',
      'action="table": spec={header:[...], rows:[[...]], caption?, label?, stem?} -> three-line .html/.tex/.docx.',
      'action="paper": spec={markdown?|markdown_path?, title?, stem?} -> published .html + .docx.',
      'action="experiment": spec={script:"exp.py", name?, params?} -> runs the script main()/run() and records runs/<ts>/ {meta,stdout,result}.',
      'Files are written under `out` (default the task workdir); the result lists the produced paths.',
    ].join('\n');
  }
  get parameters(): Record<string, any> {
    return { type: 'object', required: ['action'], properties: {
      action: { type: 'string', enum: ['figure', 'table', 'paper', 'experiment'] },
      spec: { type: 'object', description: 'Action-specific arguments (see the tool description).' },
      out: { type: 'string', description: 'Output directory (default: the task working directory).' },
      kind: { type: 'string', enum: ['line', 'bar', 'grouped_bar', 'scatter', 'heatmap'], description: 'Figure kind (figure action).' },
      path: { type: 'string', description: 'Output image path (figure action).' },
    }};
  }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      const action = String(args.action || '').toLowerCase();
      if (!['figure', 'table', 'paper', 'experiment'].includes(action)) throw new Error('action must be figure, table, paper or experiment');
      const outDir = path.resolve(context.cwd, typeof args.out === 'string' && args.out.trim() ? args.out : '.');
      if (!isPathAllowed(outDir)) throw new Error('path not allowed: outside workspace roots');
      await fs.mkdir(outDir, { recursive: true });
      const src = resolveResearchSrc();
      const python = process.env.RESEARCH_PYTHON || process.env.PYTHON || 'python';
      const env = { ...process.env, PYTHONPATH: [src, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };
      const spec: Record<string, any> = { ...(args.spec && typeof args.spec === 'object' ? args.spec : {}) };
      const tmp = path.join(os.tmpdir(), `0kay-research-${randomUUID()}.json`);
      try {
      const run = async (cliArgs: string[]): Promise<string> => {
        const result = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
          const child = execFile(python, ['-m', 'life.tools.research', ...cliArgs], { cwd: context.cwd, env, maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
            context.signal?.removeEventListener('abort', cancel);
            if (error) reject(Object.assign(error, { stdout, stderr }));
            else resolve({ stdout: stdout || '', stderr: stderr || '' });
          });
          const cancel = () => child.kill('SIGTERM');
          context.signal?.addEventListener('abort', cancel, { once: true });
          if (context.signal?.aborted) cancel();
        });
        return `${result.stdout}${result.stderr}`.trim();
      };

      if (action === 'figure') {
        if (!spec.kind && args.kind) spec.kind = args.kind;
        if (!spec.path && args.path) spec.path = args.path;
        if (!spec.path) spec.path = path.join(outDir, `${spec.kind || 'figure'}.png`);
        if (!path.isAbsolute(spec.path)) spec.path = path.resolve(outDir, spec.path);
        if (!isPathAllowed(spec.path)) throw new Error('path not allowed: outside workspace roots');
        await fs.writeFile(tmp, JSON.stringify(spec));
        const output = await run(['plot', tmp, '-o', outDir]);
        return success({ action, file: spec.path, output });
      }
      if (action === 'table') {
        spec.stem = spec.stem || 'table';
        await fs.writeFile(tmp, JSON.stringify(spec));
        const output = await run(['table', tmp, '-o', outDir]);
        const stem = String(spec.stem);
        return success({ action, files: [path.join(outDir, `${stem}.html`), path.join(outDir, `${stem}.tex`), path.join(outDir, `${stem}.docx`)], output });
      }
      if (action === 'paper') {
        let markdownPath = spec.markdown_path || spec.path;
        if (!markdownPath && typeof spec.markdown === 'string') {
          markdownPath = path.join(outDir, `${spec.stem || 'paper'}.md`);
          await fs.writeFile(markdownPath, spec.markdown, 'utf8');
        }
        if (!markdownPath) throw new Error('paper needs markdown or markdown_path');
        if (!path.isAbsolute(markdownPath)) markdownPath = path.resolve(context.cwd, markdownPath);
        const cliArgs = ['paper', markdownPath, '-o', outDir];
        if (spec.title) cliArgs.push('--title', String(spec.title));
        if (spec.stem) cliArgs.push('--stem', String(spec.stem));
        const output = await run(cliArgs);
        const files: string[] = [];
        for (const line of output.split(/\r?\n/)) {
          const match = /^(?:html|docx):\s*(.+)$/i.exec(line.trim());
          if (match) files.push(match[1].trim());
        }
        const docx = files.find((file) => file.toLowerCase().endsWith('.docx')) || path.join(outDir, `${spec.stem || 'paper'}.docx`);
        return success({ action, out: outDir, file: docx, files: files.length ? files : [docx], output });
      }
      await fs.writeFile(tmp, JSON.stringify(spec));
      const output = await run(['experiment', tmp, '-o', outDir]);
      return success({ action, output });
      } finally {
        await fs.rm(tmp, { force: true }).catch(() => {});
      }
    } catch (error) { return failure(error); }
  }
}

export class ToolRegistry {
  private tools = new Map<string, Tool>();
  register(tool: Tool): void { this.tools.set(tool.name, tool); }
  get(name: string): Tool | undefined { return this.tools.get(name); }
  unregister(name: string): boolean { return this.tools.delete(name); }
  async call(name: string, args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    context.signal?.throwIfAborted();
    const tool = this.tools.get(name);
    if (!tool) return failure(`Tool '${name}' not found`);
    return tool.execute(args, context);
  }
  listTools(only?: (name: string) => boolean): ToolSchema[] {
    return [...this.tools.values()]
      .filter((tool) => !only || only(tool.name))
      .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, dangerous: tool.dangerous }));
  }

  names(): string[] {
    return [...this.tools.keys()];
  }
}





export interface PluginToolDef {
  plugin: string;
  name: string;
  /** Name the plugin answers to, when the visible name had to be changed to
   *  avoid a collision. Defaults to `name`. */
  call?: string;
  description?: string;
  parameters?: Record<string, any>;
  dangerous?: boolean;
  scopes?: string[];
}

export class PluginTool extends Tool {
  private readonly def: PluginToolDef;
  constructor(def: PluginToolDef) { super(); this.def = def; }
  get name(): string { return this.def.name; }
  get description(): string { return this.def.description || `Tool contributed by plugin ${this.def.plugin}.`; }
  get parameters(): Record<string, any> {
    const params = this.def.parameters;
    return params && typeof params === 'object' ? params : { type: 'object', properties: {} };
  }
  get dangerous(): boolean { return !!this.def.dangerous; }
  async execute(args: Record<string, any>, context?: ToolContext): Promise<ToolResult> {
    // Renamed tools still call the name the plugin declared.
    const result = await callPluginTool(this.def.call || this.def.name, args || {}, context?.sessionId || context?.taskId || '', `agent:${context?.agentType || 'general'}`);
    if (result.success) return success(result.result);
    return failure(result.error || 'plugin tool failed');
  }
}

export function createDefaultRegistry(skills: SkillRegistry = getSkillRegistry()): ToolRegistry {
  const registry = new ToolRegistry();
  for (const tool of [
    new ReadTool(), new WriteTool(), new EditTool(), new ApplyPatchTool(), new GlobTool(), new GrepTool(), new ShellTool(),
    new SubAgentTool(), new ToolsTool(), new ReconGraphTool(), new ValidateFindingTool(), new HttpRequestTool(), new VulnKbTool(), new OsintTool(), new DeepScanTool(), new ExploitRuntimeTool(), new AssessmentsTool(), new RetestTool(), new SessionTool(), ...RECON_OPS_TOOLS, ...RUNTIME_TOOLS,
    new WebFetchTool(), new WebSearchTool(), new PackageSearchTool(), new PaperSearchTool(), new ApiDocSearchTool(), new TodoWriteTool(), new ProgressTool(), new IntentTool(), new FactTool(), new PlanTool(), new SkillTool(skills), new TaskTool(), new McpTool(), new ComputerUseTool(),
    new BrowserTool(), new DocumentTool(), new SlidesTool(), new ResearchTool(),
    new ScrapeTool(), new CrawlTool(), new ScreenshotToCodeTool(), new ReverseEngineerTool(), new BinaryAnalysisTool(), new PentestTool(), new DiagramTool(), new ArchitectureTool(), new SetupDepsTool(),
    new GitHubSearchTool(), new ForgeTool(), new ForgeRepoTool(), new BackgroundTaskTool(), new ReportArtifactsTool(),
    new TaskListTool(), new TaskOutputTool(), new TaskStopTool(), new SleepTool(), new MonitorTool(),
    new ShellSessionTool(),
    new EvolveBeginTool(), new EvolveCommitTool(), new EvolveUpstreamTool(), new EvolveFinishTool(),
    new CompressContextTool(), new DecompressContextTool(), new SearchContextTool(), new CodeSearchTool(), new AcpStatusTool(),
  ]) registry.register(tool);
  // Needs the registry itself to expose, so it is registered after the loop.
  registry.register(new McpServeTool(registry));
  return registry;
}

