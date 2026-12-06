import * as fs from 'fs'
import * as path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export interface AgentSkill {
  name: string
  description: string
  content: string
  tags: string[]
  source: string
  /** The H1 the author wrote. Reads better than an identifier, so it is kept for display. */
  title?: string
  /** Directory of a skill pack. Absent for a single-file skill. */
  dir?: string
  /** Files the pack ships, relative to `dir`, so the agent can read or run them. */
  files?: string[]
}

const FRONT_MATTER_KEYS = ['name', 'description', 'tags']

/**
 * Split a leading `---` block off the top of a skill file.
 *
 * Only a block that names at least one recognised key counts as front matter.
 * A file that merely opens with a horizontal rule would otherwise lose
 * everything above the next one — which is most of the file.
 */
function splitFrontMatter(text: string): { fields: Record<string, string>; body: string } {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { fields: {}, body: text }
  let close = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      close = i
      break
    }
  }
  if (close < 0) return { fields: {}, body: text }
  const fields: Record<string, string> = {}
  for (const line of lines.slice(1, close)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    const value = line.slice(at + 1).trim().replace(/^["']|["']$/g, '')
    if (key) fields[key] = value
  }
  if (!FRONT_MATTER_KEYS.some((key) => fields[key])) return { fields: {}, body: text }
  return { fields, body: lines.slice(close + 1).join('\n') }
}

function parseMdSkill(stem: string, text: string): AgentSkill {
  const { fields, body } = splitFrontMatter(text)
  const lines = body.split(/\r?\n/)
  const isMeta = (line: string) => /^tags:\s*/i.test(line.trim())
  const heading = lines.find((line) => line.startsWith('# '))?.slice(2).trim() || ''
  // Identity is the filename unless the file names itself.
  //
  // It used to be the H1 when there was one, which gave six skills names like
  // "The Picker" and "Animation Audit Playbook" — names that `get()` cannot be
  // called with, that `remove()` does not address, and that `match()` compares
  // against a request with `includes()`, where a capitalised sentence never
  // appears. The filename is the identifier everywhere else, so it is the
  // identifier here too; the heading is display text.
  const name = fields.name?.trim() || stem
  const headingAt = lines.findIndex((line) => line.startsWith('# '))
  let description = fields.description?.trim() || ''
  let content = body.trim()
  if (headingAt >= 0) {
    if (!description) {
      const para: string[] = []
      for (let i = headingAt + 1; i < lines.length; i++) {
        const line = lines[i]
        if (!line.trim()) {
          if (para.length) break
          continue
        }
        if (line.startsWith('#')) break
        if (isMeta(line)) continue
        para.push(line.trim())
      }
      description = para.join(' ').trim()
    }
    // The body starts after the description paragraph: `getContent` puts the
    // name and description back on top, so keeping them here would print them
    // twice.
    let bodyStart = lines.length
    let seenPara = false
    for (let i = headingAt + 1; i < lines.length; i++) {
      if (!lines[i].trim()) {
        if (seenPara) {
          bodyStart = i
          break
        }
        continue
      }
      if (lines[i].startsWith('#')) {
        bodyStart = i
        break
      }
      if (isMeta(lines[i]) && !seenPara) continue
      seenPara = true
    }
    content = lines.slice(bodyStart).join('\n').trim() || body.trim()
  }
  if (!description) description = `Agent skill: ${name}`
  const tags = (fields.tags || '')
    .split(/[,\s]+/).map((t) => t.trim()).filter(Boolean)
  return { name, description, content, tags, source: 'file', title: heading || undefined }
}

const PACK_MANIFEST = 'SKILL.md'
const PACK_FILE_LIMIT = 200

/**
 * The files a pack ships, relative to its directory.
 *
 * A pack exists because its playbook is not enough to run it: the harvest
 * scripts and the reference tables are the substance. Returning the paths is
 * what lets the agent read or execute them instead of reimplementing them from
 * prose. `node_modules` and dot-directories are skipped, and the list is capped
 * so a stray dependency tree cannot turn one skill into a thousand entries.
 */
function listPackFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (current: string, prefix: string) => {
    if (out.length >= PACK_FILE_LIMIT) return
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (out.length >= PACK_FILE_LIMIT) return
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(path.join(current, entry.name), rel)
        continue
      }
      if (rel === PACK_MANIFEST) continue
      out.push(rel)
    }
  }
  walk(dir, '')
  return out
}

const BUILTIN: AgentSkill[] = [
  {
    name: 'code',
    description: 'Step-by-step software implementation procedure.',
    content: [
      '1. Restate acceptance criteria.',
      '2. Locate relevant files before editing.',
      '3. Make the smallest correct change.',
      '4. Verify with build/tests when available.',
      '5. Summarize the diff and residual risks.',
    ].join('\n'),
    tags: ['code', 'implementation'],
    source: 'builtin',
  },
  {
    name: 'research',
    description: 'Structured research: gather, rank, cite.',
    content: [
      '1. Break the question into sub-queries.',
      '2. Collect facts with sources when possible.',
      '3. Rank by confidence.',
      '4. Deliver a short briefing with open questions.',
    ].join('\n'),
    tags: ['research'],
    source: 'builtin',
  },
  {
    name: 'general',
    description: 'Default multi-step task procedure.',
    content: [
      '1. Clarify the goal and constraints.',
      '2. Plan 3–7 concrete steps.',
      '3. Execute with tools as needed.',
      '4. Finish with a concise result block.',
    ].join('\n'),
    tags: ['general'],
    source: 'builtin',
  },
  {
    name: 'science',
    description: 'Self-directed research that produces figures and a .docx paper.',
    content: [
      'Objective: run a self-directed investigation on the request and deliver a figures-backed paper as a .docx file.',
      '',
      'Workflow:',
      '1. Scope: restate the question; list objectives, hypotheses and success criteria.',
      '2. Evidence: for a scientific/literature question use the papersearch tool first (arXiv/Crossref/OpenAlex) to get citable papers; use apidocsearch for library/API signatures; use websearch and webfetch for general facts and specific pages. Record title, url and year for each.',
      '3. Workspace: create ./research/<slug>/ and keep everything there; write raw data as CSV.',
      '4. Analysis: write Python and run it with the bash tool (Windows: python script.py). Prefer numpy/pandas; fall back to the stdlib (csv, statistics, math).',
      '5. Figures: use the research tool, action="figure", spec {kind: line|bar|grouped_bar|scatter|heatmap, ...data, title, xlabel, ylabel, path}, out=research/<slug>/figures; it renders a publication PNG (CJK font ready). Only hand-write matplotlib (do not use seaborn) if the chart cannot be expressed this way.',
      '6. Tables: use the research tool, action="table", spec {header:[...],rows:[[...]],caption,stem}.',
      '7. Manuscript: write research/<slug>/<slug>.md (Title, Abstract, Introduction, Related Work, Methods, Results, Discussion, Conclusion, References) and reference every figure inline as ![caption](figures/figN.png).',
      '8. DOCX: use the research tool, action="paper", spec {markdown_path:"research/<slug>/<slug>.md",title,stem:"<slug>"} -> it writes <slug>.docx (figures embedded) + <slug>.html.',
      '9. Verify the .docx exists, then report its absolute path, the figure list and the source list.',
      '',
      'Rules:',
      '- For an academic topic, prefer papersearch over websearch; do not rely on web snippets for citations when a paper record is available.',
      '- Prefer the research tool over writing make_docx.py/make_figures.py by hand.',
      '- Never fabricate data or citations. Label any illustrative or synthetic data explicitly.',
      '- Every figure must come from a script/spec you actually ran; mention its path.',
      '- Keep the scripts, CSV data and figures so the result is reproducible.',
      '- If Python or a library is unavailable, say so and still deliver the markdown draft plus whatever figures were produced.',
    ].join('\n'),
    tags: ['science', 'research', 'paper', 'docx'],
    source: 'builtin',
  },
]

export class SkillRegistry {
  private skills = new Map<string, AgentSkill>()
  private loadedDirs: string[] = []

  constructor() {
    for (const s of BUILTIN) this.skills.set(s.name, s)
    const envDir = process.env.AGENT_SKILLS_DIR || ''
    if (envDir) {
      this.loadDir(envDir)
    } else {
      this.loadDir(path.resolve(__dirname, '../../skills'))
      this.loadDir(path.resolve(__dirname, '../../../skills'))
    }
  }

  loadDir(dir: string): number {
    if (!dir) return 0
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return 0
      if (!this.loadedDirs.includes(dir)) this.loadedDirs.push(dir)
      let n = 0
      const entries = fs.readdirSync(dir, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        try {
          // A directory holding a SKILL.md is a pack: playbook plus the files it
          // needs. `source: 'pack'` keeps it distinguishable from a single file,
          // and `dir` is what makes its scripts runnable rather than described.
          if (entry.isDirectory()) {
            const packDir = path.join(dir, entry.name)
            const manifest = path.join(packDir, PACK_MANIFEST)
            if (!fs.existsSync(manifest)) continue
            const skill = parseMdSkill(entry.name, fs.readFileSync(manifest, 'utf-8'))
            skill.dir = packDir
            skill.files = listPackFiles(packDir)
            skill.source = 'pack'
            this.skills.set(skill.name, skill)
            n++
            continue
          }
          if (!entry.name.toLowerCase().endsWith('.md')) continue
          const text = fs.readFileSync(path.join(dir, entry.name), 'utf-8')
          const skill = parseMdSkill(entry.name.replace(/\.md$/i, ''), text)
          this.skills.set(skill.name, skill)
          n++
        } catch {
        }
      }
      return n
    } catch {
      return 0
    }
  }

  register(skill: AgentSkill): void {
    this.skills.set(skill.name, skill)
  }

  writableDir(): string {
    const envDir = process.env.AGENT_SKILLS_DIR || ''
    if (envDir) return envDir
    return path.resolve(__dirname, '../../skills')
  }

  save(name: string, content: string, dirOverride?: string): AgentSkill {
    const clean = String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    if (!clean || clean.length > 64) throw new Error('invalid skill name')
    const text = String(content || '').trim()
    if (!text) throw new Error('skill content is required')
    const dir = dirOverride || this.writableDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${clean}.md`), text, 'utf-8')
    const skill = parseMdSkill(clean, text)
    skill.name = clean
    this.skills.set(clean, skill)
    return skill
  }

  remove(name: string, dirOverride?: string): boolean {
    const clean = String(name || '').trim().toLowerCase()
    const skill = this.skills.get(clean)
    if (!skill) return false
    if (skill.source === 'builtin') throw new Error('builtin skills cannot be deleted')
    this.skills.delete(clean)
    // A pack is a directory, and deleting only `<name>.md` would leave the
    // scripts behind under a name that no longer resolves. The guard is narrow
    // on purpose: the directory has to be one this registry loaded and has to be
    // named after the skill, so a mis-set `dir` cannot delete something else.
    if (skill.dir) {
      const packDir = skill.dir
      const parent = path.dirname(packDir)
      if (this.loadedDirs.includes(parent) && path.basename(packDir) === clean) {
        try { fs.rmSync(packDir, { recursive: true, force: true }) } catch { }
      }
    }
    const dirs = [dirOverride || this.writableDir(), ...this.loadedDirs]
    for (const dir of dirs) {
      if (!dir) continue
      try { fs.unlinkSync(path.join(dir, `${clean}.md`)) } catch { }
    }
    const builtin = BUILTIN.find((b) => b.name === clean)
    if (builtin) this.skills.set(builtin.name, builtin)
    return true
  }

  get(name: string): AgentSkill | undefined {
    return this.skills.get(name)
  }

  list(): AgentSkill[] {
    return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  match(text: string): AgentSkill | undefined {
    const lowered = (text || '').toLowerCase()
    let best: AgentSkill | undefined
    let bestScore = 0
    for (const s of this.list()) {
      let score = 0
      if (s.name && lowered.includes(s.name)) score += 3
      for (const tag of s.tags) if (tag && lowered.includes(tag)) score += 2
      if (score > bestScore) {
        bestScore = score
        best = s
      }
    }
    return bestScore >= 2 ? best : undefined
  }

  contextBlock(text = '', forceName?: string): string {
    const all = this.list()
    if (!all.length) return 'No agent skills loaded.'
    const lines = [
      'Available agent skills. A skill is an on-demand playbook: when one fits the task, you may choose to call the "skill" tool with {"name":"<skill>"} to load its full instructions and then follow them. This selection is yours to make; skip skills that do not apply.',
    ]
    for (const s of all) lines.push(`- ${s.name}: ${s.description}`)
    const forced = forceName ? this.get(forceName) : undefined
    const match = forced || this.match(text)
    if (match) {
      lines.push('')
      lines.push(`### Skill: ${match.name}`)
      lines.push(match.content.trim())
      // The playbook is being injected as the instruction, so the files it tells
      // the agent to run have to arrive with it. Without the paths the agent
      // would read "run the harvester" and write its own instead.
      if (match.files?.length && match.dir) {
        lines.push('')
        lines.push(`This skill ships files, in ${match.dir}: ${match.files.join(', ')}`)
      }
      if (forced) lines.push(`Apply this skill to the user's request above.`)
    }
    return lines.join('\n')
  }

  getContent(name: string): string {
    const s = this.get(name)
    if (!s) return `Skill '${name}' not found.`
    return `### Skill: ${s.name}\n${s.description}\n\n${s.content.trim()}`
  }
}

let defaultRegistry: SkillRegistry | null = null

export function getSkillRegistry(): SkillRegistry {
  if (!defaultRegistry) defaultRegistry = new SkillRegistry()
  return defaultRegistry
}
