// The `workspace_*` direct tools: the panel's file manager and viewer.
//
// These are not model-facing tools. They are the routes the WebUI calls through
// `runDirect` to browse the filesystem, open a file, and write one. They were
// inline in `Agent.runDirect` — a 569-line method that is one long branch table —
// which is why moving them out is the single largest line-count reduction
// available there.
//
// Two rules are load-bearing and are the reason this is not just a file move:
//
//   - `isPathAllowed` is checked before any read or write. The workspace roots
//     say which directories the task is about; they do not say which files are
//     secrets, and the panel served a plaintext provider key once because of it.
//   - `assertReadable` is the second check, and it is not redundant: a roots check
//     that admits the repo Core keeps its data in also admits the credential files
//     inside it.
//
// Everything here returns the `{ success, result, error }` shape `runDirect`
// promises, so a caller cannot tell whether a route was served from here or from
// the method it was lifted out of.

import * as path from 'node:path';
import * as os from 'node:os';
import { stat, readdir, mkdir, readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isPathAllowed } from '../../workspace/paths.js';
import { assertReadable, filterListing } from '../../workspace/secrets.js';

const execFileAsync = promisify(execFile);

export interface DirectResult {
  success: boolean;
  result: string;
  error: string;
}

/** Narrowed view of `runDirect`'s context: only what these routes actually need. */
export interface WorkspaceRouteDeps {
  /** `workspace_admin` / `projects_admin`; the panel's project management. */
  handleAdmin(args: Record<string, any>): Promise<any>;
  /** `workspace_pick`; opens the native folder picker. Returns the same envelope. */
  pickFolder(title: string): Promise<DirectResult>;
  /** LibreOffice discovery, for `workspace_convert`. */
  findSoffice(): Promise<string>;
  /** Serialises soffice calls: two at once fight over the user profile. */
  runSofficeSerialized<T>(task: () => Promise<T>): Promise<T>;
  /** Legacy .ppt text extraction, for `workspace_extract_text`. */
  extractPptText(file: string): Promise<string>;
}

const fail = (error: string): DirectResult => ({ success: false, result: '', error });
const done = (payload: unknown): DirectResult => ({ success: true, result: JSON.stringify(payload), error: '' });

/** Files a viewer may open. Beyond this it is a download, not a read. */
const MAX_READ_BYTES = 1_500_000;
/** Binary payloads are base64, so the ceiling is on the file, not the response. */
const MAX_BINARY_BYTES = 30 * 1024 * 1024;

/**
 * Drive letters that exist.
 *
 * Recomputed per call rather than cached: a USB drive mounted between two calls
 * is exactly the case a cached list gets wrong, and this runs on a user action.
 */
async function windowsRoots(): Promise<string[]> {
  const roots: string[] = [];
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const root = `${letter}:\\`;
    if (await stat(root).then((s) => s.isDirectory()).catch(() => false)) roots.push(root);
  }
  return roots;
}

async function roots(): Promise<string[]> {
  return process.platform === 'win32' ? windowsRoots() : ['/'];
}

/**
 * Serve one `workspace_*` route.
 *
 * Returns `null` for a tool this module does not own, so the caller keeps its
 * own dispatch for everything else — the alternative, a registry, would hide
 * which routes were moved.
 */
export async function workspaceRoute(
  tool: string,
  args: Record<string, any>,
  deps: WorkspaceRouteDeps,
): Promise<DirectResult | null> {
  if (tool === 'workspace_admin' || tool === 'projects_admin') {
    try {
      return done(await deps.handleAdmin(args));
    } catch (error: any) {
      return fail(error?.message || 'workspace_admin failed');
    }
  }

  if (tool === 'workspace_pick') {
    // Already an envelope: the picker reports its own failures (no display, a
    // cancelled dialog) in the same shape the caller returns, so wrapping it
    // would nest `{success,result}` inside `result`.
    return deps.pickFolder(String(args.title || args.description || 'Select a folder'));
  }

  if (tool === 'workspace_browse') {
    try {
      const requested = path.resolve(args.path || process.cwd());
      // The build workspace is `<home>/0kay-agent/<project>/`, and that root does
      // not exist until the first build makes it. Opening the picker on it used to
      // fail with a scandir ENOENT, which read as "the file manager is broken"
      // rather than "this folder is not there yet". Walk up to the nearest
      // directory that does exist and say what is missing, so the picker opens
      // somewhere usable with the rest one click away.
      let directory = requested;
      const missing: string[] = [];
      for (;;) {
        const exists = await stat(directory).then((s) => s.isDirectory()).catch(() => false);
        if (exists) break;
        const up = path.dirname(directory);
        if (up === directory) return fail(`no accessible directory for ${requested}`);
        missing.unshift(path.basename(directory));
        directory = up;
      }
      const entries = await readdir(directory, { withFileTypes: true });
      // The build workspace default is `<home>/0kay-agent/<project>/`, and the
      // browser cannot compute it: the host profile carries no home directory, and
      // guessing from the workdir would put builds inside the repo. The picker gets
      // the root from the process that actually knows it.
      return done({
        path: directory,
        requested,
        parent: path.dirname(directory),
        roots: await roots(),
        home: os.homedir(),
        build_root: path.join(os.homedir(), '0kay-agent'),
        ...(missing.length ? { missing } : {}),
        directories: entries
          .filter((entry) => entry.isDirectory())
          .map((entry) => ({ name: entry.name, path: path.join(directory, entry.name) }))
          .sort((a, b) => a.name.localeCompare(b.name)),
      });
    } catch (error: any) {
      return fail(error.message);
    }
  }

  if (tool === 'workspace_tree') {
    try {
      const directory = path.resolve(args.path || process.cwd());
      const entries = await readdir(directory, { withFileTypes: true });
      // A tree that names the credential files tells an injected prompt exactly
      // what to ask for next, even though it does not return the contents.
      const visible = new Set(await filterListing(directory, entries.map((entry) => entry.name)));
      const items = entries
        .filter((entry) => entry.name !== '.git' && entry.name !== 'node_modules' && visible.has(entry.name))
        .map((entry) => ({ name: entry.name, path: path.join(directory, entry.name), dir: entry.isDirectory() }))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      return done({ path: directory, parent: path.dirname(directory), roots: await roots(), entries: items });
    } catch (error: any) {
      return fail(error.message);
    }
  }

  if (tool === 'workspace_read') {
    try {
      const file = path.resolve(String(args.path || ''));
      if (!isPathAllowed(file)) return fail('path not allowed: outside workspace roots');
      // The roots say which directories this task is about; they do not say which
      // files are secrets. This route is the panel's file viewer, and it served
      // providers.json — plaintext API keys — to anyone who asked, because the
      // roots included the repo that Core keeps its data in.
      await assertReadable(file);
      const info = await stat(file);
      if (info.isDirectory()) return fail('is a directory');
      if (info.size > MAX_READ_BYTES) return fail(`file too large (${info.size} bytes)`);
      const text = await readFile(file, 'utf8');
      const lines = text.split(/\r?\n/);
      const offset = Math.max(1, Number(args.offset) || 1);
      const limit = Math.max(1, Math.min(Number(args.limit) || 2000, 5000));
      return done({ path: file, totalLines: lines.length, content: lines.slice(offset - 1, offset - 1 + limit).join('\n') });
    } catch (error: any) {
      return fail(error.message);
    }
  }

  if (tool === 'workspace_write') {
    try {
      if (!args.path) throw new Error('path is required');
      if (typeof args.content !== 'string') throw new Error('content must be a string');
      const file = path.resolve(String(args.path));
      if (!isPathAllowed(file)) throw new Error('path not allowed: outside workspace roots');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, args.content, 'utf8');
      return done({ path: file, bytes: Buffer.byteLength(args.content) });
    } catch (error: any) {
      return fail(error?.message || 'workspace_write failed');
    }
  }

  if (tool === 'workspace_read_binary') {
    try {
      if (!args.path) throw new Error('path is required');
      const file = path.resolve(String(args.path));
      if (!isPathAllowed(file)) throw new Error('path not allowed: outside workspace roots');
      await assertReadable(file);
      const info = await stat(file);
      if (info.isDirectory()) return fail('is a directory');
      if (info.size > MAX_BINARY_BYTES) return fail(`file too large (${info.size} bytes)`);
      const buffer = await readFile(file);
      return done({ path: file, size: buffer.length, base64: buffer.toString('base64') });
    } catch (error: any) {
      return fail(error?.message || 'workspace_read_binary failed');
    }
  }

  if (tool === 'workspace_convert') {
    try {
      if (!args.path) throw new Error('path is required');
      const file = path.resolve(String(args.path));
      const target = String(args.target || 'pdf').toLowerCase().replace(/[^a-z0-9]/g, '');
      const soffice = await deps.findSoffice();
      if (!soffice) return fail('libreoffice-not-found');
      const outDir = await mkdtemp(path.join(os.tmpdir(), '0kay-convert-'));
      const profileDir = await mkdtemp(path.join(os.tmpdir(), '0kay-lo-profile-'));
      try {
        const profileUrl = `file:///${profileDir.replace(/\\/g, '/')}`;
        await deps.runSofficeSerialized(() => execFileAsync(
          soffice,
          ['--headless', '--norestore', '--nolockcheck', `-env:UserInstallation=${profileUrl}`, '--convert-to', target, '--outdir', outDir, file],
          { timeout: 150_000, windowsHide: true, maxBuffer: 1024 * 1024 },
        ));
        const outPath = path.join(outDir, `${path.basename(file).replace(/\.[^.]+$/, '')}.${target}`);
        const buffer = await readFile(outPath);
        return done({
          path: outPath,
          mime: target === 'pdf' ? 'application/pdf' : 'application/octet-stream',
          size: buffer.length,
          base64: buffer.toString('base64'),
        });
      } finally {
        await rm(outDir, { recursive: true, force: true }).catch(() => {});
        await rm(profileDir, { recursive: true, force: true }).catch(() => {});
      }
    } catch (error: any) {
      return fail(error?.message || 'convert failed');
    }
  }

  if (tool === 'workspace_extract_text') {
    try {
      if (!args.path) throw new Error('path is required');
      const file = path.resolve(String(args.path));
      const ext = path.extname(file).toLowerCase().replace('.', '');
      let text = '';
      if (ext === 'doc' || ext === 'dot' || ext === 'wps') {
        // @ts-ignore - word-extractor ships no type declarations
        const WordExtractor = (await import('word-extractor')).default;
        const document = await new WordExtractor().extract(file);
        text = [document.getBody?.(), document.getHeaders?.(), document.getFooters?.(), document.getFootnotes?.(), document.getEndnotes?.()]
          .filter((part: unknown) => typeof part === 'string' && (part as string).trim()).join('\n\n');
      } else if (ext === 'ppt' || ext === 'pot' || ext === 'pps') {
        text = await deps.extractPptText(file);
      } else {
        throw new Error(`unsupported legacy format: .${ext}`);
      }
      return done({ path: file, content: text });
    } catch (error: any) {
      return fail(error?.message || 'extract failed');
    }
  }

  if (tool === 'workspace_mkdir') {
    try {
      const parent = path.resolve(String(args.path || process.cwd()));
      const name = String(args.name || '').trim();
      // A name the OS would reject, or that would escape the parent, is refused
      // here rather than passed to mkdir: `..` as a folder name is never what a
      // person meant, and it is exactly what an injected prompt would ask for.
      if (!name || name === '.' || name === '..' || /[\\/<>:"|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) throw new Error('Invalid folder name');
      if (!(await stat(parent)).isDirectory()) throw new Error('Parent directory does not exist');
      const target = path.join(parent, name);
      await mkdir(target);
      return done({ path: target });
    } catch (error: any) {
      return fail(error.message);
    }
  }

  return null;
}
