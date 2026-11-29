/**
 * The shell as a replaceable capability.
 *
 * The seam the plan asks for, and the one with the most careful wording in this
 * file: `bash` is the dangerous tool, and a seam that quietly spawns nothing is
 * worse than one that refuses.
 *
 * So a provider returns a *result*, never nothing. `DryRunShell` returns a
 * result marked `executed: false` with the argv it would have used, and the
 * tool reports that as `simulated: true`. A caller that ignores the flag and
 * reports success would be lying about work it did not do — the flag exists so
 * that lie has to be written down rather than assumed away.
 */

import { execFile } from 'node:child_process'

export interface ShellRequest {
  /** The command as written by the model. */
  readonly command: string
  readonly cwd: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
}

export interface ShellResult {
  readonly stdout: string
  readonly stderr: string
  /**
   * Whether the command actually ran.
   *
   * `false` means the text above is a description, not output. Every consumer
   * has to look at this before reporting success.
   */
  readonly executed: boolean
  /** Which provider produced this. `local`, `dry-run`, or a container name. */
  readonly backend: string
  /** Exit code, 0 when not executed. */
  readonly code: number
}

export interface Shell {
  /**
   * Run one command.
   *
   * Rejects on a non-zero exit only if `rejectOnFailure` — the caller decides,
   * because `bash` wants the output of a failed build (that is the useful part)
   * while a probe wants the failure.
   */
  run(request: ShellRequest, options?: { rejectOnFailure?: boolean }): Promise<ShellResult>
  describe(): string
}

/** The local machine's shell, through the same argv the tool already builds. */
export class LocalShell implements Shell {
  /**
   * @param resolve The argv builder. Passed in rather than imported so the
   *   capability layer does not depend on the tool layer's shell-detection
   *   logic, and so a test can pin the exact argv without touching this file.
   */
  constructor(
    private readonly resolve: (command: string) => { file: string; args: string[]; kind?: string },
    private readonly label = 'local',
  ) {}

  describe(): string {
    return `local shell (${this.label})`
  }

  run(request: ShellRequest, options: { rejectOnFailure?: boolean } = {}): Promise<ShellResult> {
    const { file, args, kind } = this.resolve(request.command)
    // chcp is a cmd.exe builtin; bash already speaks UTF-8. Preserved from the
    // original call site because a Windows task that builds C++ depends on it.
    const command = kind === 'cmd' ? `chcp 65001 >nul & ${request.command}` : request.command
    const finalArgs = kind === 'cmd' ? this.resolve(command).args : args
    return new Promise<ShellResult>((resolve, reject) => {
      const child = execFile(
        file,
        finalArgs,
        { cwd: request.cwd, maxBuffer: 10 * 1024 * 1024, windowsHide: true, signal: request.signal },
        (error, stdout, stderr) => {
          const code = typeof (error as any)?.code === 'number' ? (error as any).code : error ? 1 : 0
          const result: ShellResult = { stdout, stderr, executed: true, backend: this.label, code }
          if (error && options.rejectOnFailure) reject(Object.assign(error, { stdout, stderr }))
          else resolve(result)
        },
      )
      child.on('error', () => {
        // `execFile` reports spawn failures on the callback too, but a callback
        // never firing is the case that hangs a task; this closes it.
        resolve({ stdout: '', stderr: '', executed: false, backend: this.label, code: 1 })
      })
    })
  }
}

/**
 * A shell that runs nothing and says so.
 *
 * The test that matters for this file: swap in this provider and `bash`'s own
 * code does not change, no process starts, and the result is reported as
 * simulated. That is what proves the seam is real rather than a rename.
 */
export class DryRunShell implements Shell {
  /** Every request this provider was asked to run, in order. */
  readonly calls: ShellRequest[] = []

  constructor(private readonly resolve?: (command: string) => { file: string; args: string[] }) {}

  describe(): string {
    return 'dry run (no command is executed)'
  }

  async run(request: ShellRequest): Promise<ShellResult> {
    this.calls.push(request)
    const argv = this.resolve ? this.resolve(request.command) : null
    return {
      stdout: '',
      stderr: argv ? `would run: ${argv.file} ${argv.args.join(' ')}` : 'not executed',
      executed: false,
      backend: 'dry-run',
      code: 0,
    }
  }
}
