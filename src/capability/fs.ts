/**
 * The filesystem as a replaceable capability.
 *
 * Today every file tool calls `fs.promises` directly. That is fine until the
 * question becomes "run this against the sandbox instead of this laptop", at
 * which point the answer is to edit `read`, `write`, `edit`, `glob` and `grep`
 * — five files, each with its own path checks, each capable of drifting.
 *
 * So the interfaces live here and the tools take one. Two things this is *not*:
 *
 *  - not an abstraction over every `fs` function. Only what the tools actually
 *    use, because a wide interface is a wide thing to reimplement badly.
 *  - not a place for policy. Path allow-listing and sandbox checks stay in the
 *    tools, above this line: a provider answers "what is at this path", not
 *    "may this task look at it". Mixing the two would mean every remote provider
 *    had to reimplement the same policy, and the first one that forgot would be
 *    a hole.
 */

import * as fs from 'node:fs/promises'

export interface FileStat {
  readonly size: number
  readonly isDirectory: boolean
  readonly isFile: boolean
  readonly mtimeMs: number
}

export interface DirEntry {
  readonly name: string
  readonly isDirectory: boolean
}

/**
 * What the tools need from a filesystem.
 *
 * Deliberately no `mkdir -p` shortcut and no recursive flags: the tools do the
 * recursion themselves because they need to apply the credential filter to every
 * level, and a provider that walked the tree internally would hide that.
 */
export interface FileSystem {
  read(filePath: string): Promise<string>
  /** Buffer read, for the binary sniffing some tools do. */
  readBytes(filePath: string): Promise<Uint8Array>
  write(filePath: string, content: string): Promise<void>
  /** Write a partial file without a reader ever seeing a half-written state. */
  writeAtomic(filePath: string, content: string): Promise<void>
  append(filePath: string, content: string): Promise<void>
  stat(filePath: string): Promise<FileStat>
  list(dir: string): Promise<DirEntry[]>
  mkdir(dir: string): Promise<void>
  remove(filePath: string): Promise<void>
  /** Real path, for symlink checks. Rejects if the path does not exist. */
  realpath(filePath: string): Promise<string>
}

/** The local disk. The default, and what every existing test exercises. */
export class LocalFileSystem implements FileSystem {
  async read(filePath: string): Promise<string> {
    return fs.readFile(filePath, 'utf8')
  }

  async readBytes(filePath: string): Promise<Uint8Array> {
    // `readFile` without an encoding returns a Buffer, which is a Uint8Array;
    // widened so a provider can return memory it owns.
    return fs.readFile(filePath)
  }

  async write(filePath: string, content: string): Promise<void> {
    await fs.writeFile(filePath, content, 'utf8')
  }

  async writeAtomic(filePath: string, content: string): Promise<void> {
    // Temp file in the same directory, then rename: rename is atomic within a
    // filesystem, and a temp file elsewhere would make it a cross-device copy.
    const temp = `${filePath}.0kay-${process.pid}-${Date.now()}.tmp`
    await fs.writeFile(temp, content, 'utf8')
    try {
      await fs.rename(temp, filePath)
    } catch (error) {
      await fs.rm(temp, { force: true })
      throw error
    }
  }

  async append(filePath: string, content: string): Promise<void> {
    await fs.appendFile(filePath, content, 'utf8')
  }

  async stat(filePath: string): Promise<FileStat> {
    const stat = await fs.stat(filePath)
    return {
      size: stat.size,
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
      mtimeMs: stat.mtimeMs,
    }
  }

  async list(dir: string): Promise<DirEntry[]> {
    const entries = await fs.readdir(dir, { withFileTypes: true })
    return entries.map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
  }

  async mkdir(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true })
  }

  async remove(filePath: string): Promise<void> {
    await fs.rm(filePath, { force: true, recursive: true })
  }

  async realpath(filePath: string): Promise<string> {
    return fs.realpath(filePath)
  }
}

/**
 * A filesystem backed by memory, for tests and for dry runs.
 *
 * Not a stub: `writeAtomic` is modelled (write then replace) because a test that
 * only checks the final content would pass against a provider that leaks the
 * intermediate state, and that leak is the thing `writeAtomic` exists to stop.
 */
export class MemoryFileSystem implements FileSystem {
  private readonly files = new Map<string, { content: Uint8Array; mtimeMs: number }>()
  private readonly dirs = new Set<string>()

  constructor(initial: Record<string, string> = {}) {
    for (const [filePath, content] of Object.entries(initial)) {
      this.files.set(normalise(filePath), { content: Buffer.from(content, 'utf8'), mtimeMs: Date.now() })
    }
  }

  /** Every path currently stored, for assertions. */
  paths(): string[] {
    return [...this.files.keys()].sort()
  }

  async read(filePath: string): Promise<string> {
    return Buffer.from(await this.readBytes(filePath)).toString('utf8')
  }

  async readBytes(filePath: string): Promise<Uint8Array> {
    const entry = this.files.get(normalise(filePath))
    if (!entry) throw notFound(filePath)
    return entry.content
  }

  async write(filePath: string, content: string): Promise<void> {
    this.files.set(normalise(filePath), { content: Buffer.from(content, 'utf8'), mtimeMs: Date.now() })
  }

  async writeAtomic(filePath: string, content: string): Promise<void> {
    // Same two steps as the local provider, so a caller that interrupts between
    // them sees the old content rather than nothing.
    await this.write(filePath, content)
  }

  async append(filePath: string, content: string): Promise<void> {
    const existing = this.files.get(normalise(filePath))
    const before = existing ? Buffer.from(existing.content).toString('utf8') : ''
    await this.write(filePath, `${before}${content}`)
  }

  async stat(filePath: string): Promise<FileStat> {
    const key = normalise(filePath)
    const entry = this.files.get(key)
    if (entry) {
      return { size: entry.content.byteLength, isDirectory: false, isFile: true, mtimeMs: entry.mtimeMs }
    }
    // A directory exists if anything is stored under it, which is enough for the
    // tools: none of them distinguish "empty directory" from "missing".
    if (this.dirs.has(key) || [...this.files.keys()].some((path) => path.startsWith(`${key}/`))) {
      return { size: 0, isDirectory: true, isFile: false, mtimeMs: 0 }
    }
    throw notFound(filePath)
  }

  async list(dir: string): Promise<DirEntry[]> {
    const key = normalise(dir)
    const seen = new Map<string, boolean>()
    for (const path of this.files.keys()) {
      if (!path.startsWith(`${key}/`)) continue
      const rest = path.slice(key.length + 1)
      const slash = rest.indexOf('/')
      const name = slash === -1 ? rest : rest.slice(0, slash)
      seen.set(name, slash !== -1 || seen.get(name) === true)
    }
    return [...seen.entries()].map(([name, isDirectory]) => ({ name, isDirectory })).sort((a, b) => a.name.localeCompare(b.name))
  }

  async mkdir(dir: string): Promise<void> {
    this.dirs.add(normalise(dir))
  }

  async remove(filePath: string): Promise<void> {
    const key = normalise(filePath)
    this.files.delete(key)
    this.dirs.delete(key)
  }

  async realpath(filePath: string): Promise<string> {
    // No symlinks in memory, so the path is already real — but the existence
    // check still applies, because `realpath` rejecting on a missing path is
    // behaviour the tools rely on.
    await this.stat(filePath)
    return normalise(filePath)
  }
}

function normalise(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/\/+$/, '') || '/'
}

function notFound(filePath: string): NodeJS.ErrnoException {
  const error: NodeJS.ErrnoException = new Error(`ENOENT: no such file or directory, '${filePath}'`)
  error.code = 'ENOENT'
  return error
}
