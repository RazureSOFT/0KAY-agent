import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { SkillRegistry } from './skills.js'

function tmpSkillsDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'skills-test-'))
}

function writeFlat(dir: string, stem: string, text: string): void {
  fs.writeFileSync(path.join(dir, `${stem}.md`), text, 'utf-8')
}

function writePack(dir: string, stem: string, manifest: string, files: Record<string, string> = {}): void {
  const packDir = path.join(dir, stem)
  fs.mkdirSync(packDir, { recursive: true })
  fs.writeFileSync(path.join(packDir, 'SKILL.md'), manifest, 'utf-8')
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(packDir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body, 'utf-8')
  }
}

test('a skill is named after its file, not after its heading', () => {
  // Six skills used to be registered as "The Picker", "Animation Audit
  // Playbook" and so on — names that `get()` cannot be called with and that
  // `match()` compares against a request, where a capitalised sentence never
  // appears. The filename is the identifier everywhere else.
  const dir = tmpSkillsDir()
  writeFlat(dir, 'picker', '# The Picker\n\nThe picker is not a design decision.\n\n## Detail\n\nBody.\n')
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.equal(registry.get('picker')?.name, 'picker')
  assert.equal(registry.get('The Picker'), undefined)
  assert.equal(registry.get('picker')?.title, 'The Picker')
  assert.equal(registry.get('picker')?.description, 'The picker is not a design decision.')
})

test('front matter names a skill and supplies its description', () => {
  // Without this the `animate` playbook was registered as `skill`, with the
  // description "Agent skill: skill", and could not be selected by its own name.
  const dir = tmpSkillsDir()
  writeFlat(dir, 'skill', '---\nname: animate\ndescription: Build an animation from scratch.\n---\n\n# Building Animations\n\nThe body.\n')
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  const skill = registry.get('animate')
  assert.ok(skill, 'the front-matter name is the key')
  assert.equal(skill.description, 'Build an animation from scratch.')
  assert.equal(skill.title, 'Building Animations')
  assert.equal(registry.get('skill'), undefined)
})

test('front matter tags feed matching', () => {
  const dir = tmpSkillsDir()
  writeFlat(dir, 'deploy', '---\nname: deploy\ntags: release, shipping\n---\n\n# Deploy\n\nShip it.\n')
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.deepEqual(registry.get('deploy')?.tags, ['release', 'shipping'])
  assert.equal(registry.match('how do I ship a release')?.name, 'deploy')
})

test('a file that merely opens with a horizontal rule keeps its text', () => {
  // Treating any leading `---` as front matter would cut everything above the
  // next rule, which is most of the file.
  const dir = tmpSkillsDir()
  const text = '---\n\n## Section\n\nContent that must survive.\n'
  writeFlat(dir, 'notes', text)
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.match(registry.get('notes')?.content || '', /Content that must survive/)
})

test('a directory holding SKILL.md loads as a pack with its files', () => {
  // The scripts are the part of a pack that cannot be inferred from prose, so
  // the loader has to hand over their paths.
  const dir = tmpSkillsDir()
  writePack(dir, 'recon', '---\nname: recon\ndescription: Map an API.\n---\n\n# Recon\n\nMethod.\n', {
    'reference.md': '# Reference\n',
    'scripts/harvest.py': 'print(1)\n',
  })
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  const pack = registry.get('recon')
  assert.ok(pack)
  assert.equal(pack.source, 'pack')
  assert.equal(pack.dir, path.join(dir, 'recon'))
  assert.deepEqual(pack.files, ['reference.md', 'scripts/harvest.py'])
})

test('a pack hides node_modules and dotfiles from its file list', () => {
  const dir = tmpSkillsDir()
  writePack(dir, 'recon', '# Recon\n\nMethod.\n', {
    'scripts/run.js': 'x\n',
    'scripts/node_modules/dep/index.js': 'x\n',
    '.cache/blob': 'x\n',
  })
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.deepEqual(registry.get('recon')?.files, ['scripts/run.js'])
})

test('a directory without SKILL.md is not a skill', () => {
  const dir = tmpSkillsDir()
  fs.mkdirSync(path.join(dir, 'notaskill'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'notaskill', 'README.md'), '# Not a skill\n', 'utf-8')
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.equal(registry.get('notaskill'), undefined)
})

test('removing a pack takes its files with it', () => {
  // Deleting only `<name>.md` would leave the scripts on disk under a name that
  // no longer resolves.
  const dir = tmpSkillsDir()
  writePack(dir, 'recon', '# Recon\n\nMethod.\n', { 'scripts/harvest.py': 'print(1)\n' })
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  assert.equal(registry.remove('recon'), true)
  assert.equal(fs.existsSync(path.join(dir, 'recon')), false)
})

test('a builtin skill cannot be removed', () => {
  // Isolated, because the shipped `skills/code.md` shadows the builtin `code`
  // and a file-sourced skill is removable. Pointing the registry at an empty
  // directory is what makes the builtin the one being removed.
  const dir = tmpSkillsDir()
  const previous = process.env.AGENT_SKILLS_DIR
  process.env.AGENT_SKILLS_DIR = dir
  try {
    const registry = new SkillRegistry()
    assert.throws(() => registry.remove('code'), /builtin/)
  } finally {
    if (previous === undefined) delete process.env.AGENT_SKILLS_DIR
    else process.env.AGENT_SKILLS_DIR = previous
  }
})

test('a file skill shadows the builtin of the same name', () => {
  // The shipped directory defines `code`, `research`, `general` and `science`,
  // which are also builtins. The file wins: it is the more specific statement of
  // what this agent should do, and a builtin that could not be overridden could
  // never be improved without a rebuild.
  const dir = tmpSkillsDir()
  writeFlat(dir, 'code', '# House Style\n\nDo it the way this repo does it.\n')
  const previous = process.env.AGENT_SKILLS_DIR
  process.env.AGENT_SKILLS_DIR = dir
  try {
    const registry = new SkillRegistry()
    assert.equal(registry.get('code')?.source, 'file')
    assert.equal(registry.get('code')?.description, 'Do it the way this repo does it.')
    assert.equal(registry.remove('code'), true)
  } finally {
    if (previous === undefined) delete process.env.AGENT_SKILLS_DIR
    else process.env.AGENT_SKILLS_DIR = previous
  }
})

test('an injected pack playbook carries its file paths', () => {
  // `contextBlock` injects the playbook as the instruction; if the paths did not
  // come with it the agent would write its own harvester instead of running the
  // one the pack ships.
  const dir = tmpSkillsDir()
  writePack(dir, 'recon', '---\nname: recon\ndescription: Map an API.\ntags: recon\n---\n\n# Recon\n\nRun the harvester.\n', {
    'scripts/harvest.py': 'print(1)\n',
  })
  const registry = new SkillRegistry()
  registry.loadDir(dir)

  const block = registry.contextBlock('recon this site', 'recon')
  assert.match(block, /This skill ships files/)
  assert.match(block, /scripts\/harvest\.py/)
})

test('saving a skill writes a flat file that loads back', () => {
  const dir = tmpSkillsDir()
  const registry = new SkillRegistry()
  const saved = registry.save('My Skill', '# My Skill\n\nDo the thing.\n', dir)

  assert.equal(saved.name, 'my-skill')
  assert.equal(fs.existsSync(path.join(dir, 'my-skill.md')), true)

  const reloaded = new SkillRegistry()
  reloaded.loadDir(dir)
  assert.equal(reloaded.get('my-skill')?.description, 'Do the thing.')
})
