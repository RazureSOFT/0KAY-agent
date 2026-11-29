// Local process helpers the `terminal_exec` and document-conversion routes need.
//
// These live outside `agent.ts` because none of them know anything about the
// agent: they spawn a process, decode its bytes, or find an installed binary.
// What they *do* encode is three platform facts that are easy to get wrong and
// expensive to debug:
//
//   - **Windows console output is not UTF-8 by default.** `chcp 65001` is
//     prepended to the command rather than relied on from the environment,
//     because the code page is a property of the console the child inherits and
//     an operator's terminal setting must not change the bytes this reads.
//   - **`chcp` still leaves the OEM code page in play for some built-ins**, so a
//     decode that produced U+FFFD is retried with the registry's OEM code page.
//     Only then is the output wrong; guessing before that would corrupt output
//     that was fine.
//   - **A timed-out child on Windows survives a `kill()`**, since it is `cmd.exe`
//     and the real work is a grandchild. `taskkill /T` is the only way to take
//     the whole tree down, and leaving it running would keep a port bound or a
//     file locked long after the tool reported a timeout.
//
// The serialisation helpers are here for the same reason: LibreOffice and the
// file-mutating tools each hold a resource that cannot be shared, and the queue
// is the whole fix.

import { execFile } from 'child_process';
import { promisify } from 'util';
import { stat, readFile } from 'fs/promises';
import * as path from 'path';

const execFileAsync = promisify(execFile);

let sofficePromise: Promise<string> | null = null;

/**
 * The LibreOffice binary, or `''` when it is not installed.
 *
 * Cached for the process — it does not move while the agent runs — but a failed
 * lookup is *not* cached, so installing LibreOffice does not require a restart.
 */
export function findSoffice(): Promise<string> {
  if (!sofficePromise) {
    sofficePromise = (async () => {
      const explicit = process.env.OKAY_SOFFICE_PATH;
      if (explicit && await stat(explicit).then((s) => s.isFile()).catch(() => false)) return explicit;
      const candidates = [
        path.join(process.env['ProgramFiles'] || 'C:\\Program Files', 'LibreOffice', 'program', 'soffice.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'LibreOffice', 'program', 'soffice.exe'),
        process.env['LocalAppData'] ? path.join(process.env['LocalAppData'], 'Programs', 'LibreOffice', 'program', 'soffice.exe') : '',
        '/usr/bin/soffice', '/usr/bin/libreoffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice',
      ].filter(Boolean);
      for (const candidate of candidates) {
        if (await stat(candidate).then((s) => s.isFile()).catch(() => false)) return candidate;
      }
      try {
        const { stdout } = await execFileAsync('where', ['soffice']);
        const found = String(stdout).split(/\r?\n/)[0].trim();
        if (found) return found;
      } catch { }
      return '';
    })();
  }
  return sofficePromise.then((found) => { if (!found) sofficePromise = null; return found; });
}

let sofficeChain: Promise<unknown> = Promise.resolve();

/**
 * Run one LibreOffice conversion at a time.
 *
 * It writes a lock file into its own user profile and the second concurrent
 * invocation fails with "the application cannot be started" rather than
 * queueing. Serialising here is what keeps two document conversions in one
 * task from racing.
 */
export function runSofficeSerialized<T>(task: () => Promise<T>): Promise<T> {
  const run = sofficeChain.then(task, task);
  sofficeChain = run.catch(() => {});
  return run;
}

/**
 * Read the text out of a legacy PowerPoint file (`.ppt`).
 *
 * The modern formats are zip archives and go through the document extractor;
 * this one is an OLE compound file, which is why it needs its own reader. The
 * parse walks the PowerPoint Document stream as a sequence of records and
 * recurses into containers — that is the format's structure, not an
 * interpretation of the text.
 */
export async function extractPptText(file: string): Promise<string> {
  // @ts-ignore - cfb ships no type declarations
  const cfbModule: any = await import('cfb');
  const CFB = cfbModule.default || cfbModule;
  const container = CFB.read(await readFile(file), { type: 'buffer' });
  const stream = CFB.find(container, 'PowerPoint Document');
  if (!stream?.content) return '';
  const data: Buffer = Buffer.isBuffer(stream.content) ? stream.content : Buffer.from(stream.content);
  const out: string[] = [];
  const walk = (start: number, end: number) => {
    let i = start;
    while (i + 8 <= end) {
      const verInstance = data.readUInt16LE(i);
      const recType = data.readUInt16LE(i + 2);
      const recLen = data.readUInt32LE(i + 4);
      const body = i + 8;
      if (body + recLen > end) break;
      if ((verInstance & 0x000f) === 0x0f) walk(body, body + recLen);
      else if (recType === 0x0fa0) out.push(data.subarray(body, body + recLen).toString('utf16le'));
      else if (recType === 0x0fa8) out.push(data.subarray(body, body + recLen).toString('latin1'));
      i = body + recLen;
      if (recLen === 0 && recType === 0) i++;
    }
  };
  walk(0, data.length);
  return out.map((value) => value.replace(/\r/g, '')).join('\n').trim();
}

const CODEPAGE_LABELS: Record<number, string> = {
  874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr', 950: 'big5',
  1250: 'windows-1250', 1251: 'windows-1251', 1252: 'windows-1252',
  1253: 'windows-1253', 1254: 'windows-1254', 1255: 'windows-1255',
  1256: 'windows-1256', 1257: 'windows-1257', 1258: 'windows-1258', 65001: 'utf-8',
};

let oemLabelPromise: Promise<string> | null = null;

/** The console's OEM code page as a TextDecoder label, or `utf-8` off Windows. */
export function getOemLabel(): Promise<string> {
  if (!oemLabelPromise) {
    oemLabelPromise = new Promise((resolve) => {
      if (process.platform !== 'win32') return resolve('utf-8');
      execFile('reg', ['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'OEMCP'], { windowsHide: true }, (error, stdout) => {
        if (error) return resolve('utf-8');
        const match = /OEMCP\s+REG_SZ\s+(\d+)/.exec(String(stdout));
        resolve(CODEPAGE_LABELS[Number(match?.[1])] || 'utf-8');
      });
    });
  }
  return oemLabelPromise;
}

function decodeTerminalOutput(value: Buffer | string | undefined, label: string): string {
  if (!value) return '';
  const buffer = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  if (!buffer.length) return '';
  const utf8 = buffer.toString('utf8');
  if (!utf8.includes('\uFFFD') || label === 'utf-8') return utf8;
  try { return new TextDecoder(label).decode(buffer); } catch { return utf8; }
}

/**
 * Run a shell command and always resolve.
 *
 * A non-zero exit is data, not an exception: the caller is a tool whose job is
 * to report what happened, and a rejected promise would be turned into a
 * generic failure that hides the command's own stderr.
 */
export function runTerminalCommand(command: string, cwd: string, timeoutMs: number, label: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const isWin = process.platform === 'win32';
  const file = isWin ? 'cmd.exe' : '/bin/sh';
  const args = isWin ? ['/d', '/s', '/c', `chcp 65001 >nul & ${command}`] : ['-c', command];
  return new Promise((resolve) => {
    let child: any;
    let settled = false;
    const finish = (error: any, stdout: Buffer, stderr: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: decodeTerminalOutput(stdout, label),
        stderr: decodeTerminalOutput(stderr, label) || (error ? String(error.message || '') : ''),
        exitCode: error ? (Number(error.code) || 1) : 0,
      });
    };
    child = execFile(file, args, {
      cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true, encoding: 'buffer',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    } as any, (error: any, stdout: any, stderr: any) => finish(error, stdout, stderr));
    const timer = setTimeout(() => {
      try {
        if (isWin && child?.pid) execFile('taskkill', ['/pid', String(child.pid), '/T', '/F'], () => {});
        else {
          child?.kill('SIGTERM');
          setTimeout(() => { try { child?.kill('SIGKILL'); } catch { } }, 5000);
        }
      } catch { }
    }, timeoutMs);
  });
}
