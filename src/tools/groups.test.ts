import test from 'node:test'
import assert from 'node:assert/strict'
import { TOOL_GROUPS, ALWAYS_LOADED, ASSESSMENT_GROUPS, looksLikeAssessment, groupOf, isAlwaysLoaded, groupsFor, knownTools } from './groups.js'
import { createDefaultRegistry } from './tools.js'

// The index is what lets the prompt stay small. If a tool is registered but
// named in no group, it silently drops out of the prompt — so that is the one
// thing worth failing a build over.

test('every registered tool is named in exactly one group', () => {
  const registry = createDefaultRegistry()
  const registered = registry.names()
  const missing = registered.filter((name) => !groupOf(name))
  assert.deepEqual(missing, [], `tools with no group: ${missing.join(', ')}`)

  const seen = new Map<string, string>()
  for (const [group, definition] of Object.entries(TOOL_GROUPS)) {
    for (const tool of definition.tools) {
      const previous = seen.get(tool)
      assert.equal(previous, undefined, `${tool} is in both ${previous} and ${group}`)
      seen.set(tool, group)
    }
  }
})

test('a tool named in a group actually exists', () => {
  const registry = createDefaultRegistry()
  const phantom = knownTools().filter((name) => !registry.get(name))
  // `question` is injected by the loop rather than the registry, so it is the
  // one legitimate exception.
  assert.deepEqual(phantom, ['question'], `named but not registered: ${phantom.join(', ')}`)
})

test('core, agent and analysis ride along; the rest do not', () => {
  assert.equal(isAlwaysLoaded('read'), true)
  assert.equal(isAlwaysLoaded('bash'), true)
  assert.equal(isAlwaysLoaded('subagent'), true)
  // Binary analysis is the headline capability. Behind an opt-in load the tools
  // existed, were described, and were never found.
  assert.equal(isAlwaysLoaded('binary_analyze'), true)
  assert.equal(isAlwaysLoaded('reverse_engineer'), true)
  // The assessment tools are the same kind of capability but a different
  // frequency: they are what an assessment starts from, and 56% of the schema a
  // rename task used to pay for. They stay named in the index and are loaded per
  // task, so this is about who pays, not about what exists.
  assert.equal(isAlwaysLoaded('pentest'), false)
  assert.equal(isAlwaysLoaded('assessments'), false)
  assert.equal(isAlwaysLoaded('diagram'), false)
  assert.equal(isAlwaysLoaded('evolve_begin'), false)
  assert.deepEqual(ALWAYS_LOADED, ['core', 'agent', 're'])
})

test('an ungrouped tool stays visible rather than disappearing', () => {
  assert.equal(isAlwaysLoaded('a-tool-nobody-classified'), true)
  assert.equal(groupOf('a-tool-nobody-classified'), undefined)
})

test('groupsFor maps tool names to the groups they need', () => {
  assert.deepEqual(groupsFor(['pentest', 'assessments']), ['assessment'])
  assert.deepEqual(groupsFor(['pentest', 'read', 'document']).sort(), ['assessment', 'core', 'docs'])
  assert.deepEqual(groupsFor(['not-a-tool']), [])
})

// The recon toolset is too large to carry on every request, so it is loaded per
// task instead. That only works if the detection is right about the obvious
// cases and quiet on ordinary coding work — the whole point is that a rename
// task does not pay 2.8k tokens for a graph it will never touch.

test('an assessment request is recognised in both languages', () => {
  for (const prompt of [
    '对 example.com 做一次渗透测试，先收集子域',
    '看看这个目标的攻击面，有没有未授权访问',
    '帮我做信息收集，把资产整理成图',
    'run a recon on the target and enumerate subdomains',
    'check this host for CVE-2024-3094 and try an exploit',
    'is this endpoint vulnerable to SSRF or SQLi?',
  ]) {
    assert.equal(looksLikeAssessment(prompt), true, `missed: ${prompt}`)
  }
})

test('ordinary coding work does not look like an assessment', () => {
  for (const prompt of [
    '把 src/utils.ts 里的 formatDate 改个名字',
    '这个测试为什么挂了？帮我修一下',
    'rename this variable and re-run the suite',
    'add a dark mode toggle to the settings page',
    '',
  ]) {
    assert.equal(looksLikeAssessment(prompt), false, `false positive: ${prompt}`)
  }
})

test('the assessment groups are the ones an assessment actually needs', () => {
  // Loading these early is the difference between the graph workflow starting
  // on turn one and starting whenever the model gets around to it.
  assert.deepEqual(ASSESSMENT_GROUPS, ['assessment', 'reconOps', 'assessmentRuntime'])
  for (const group of ASSESSMENT_GROUPS) {
    assert.ok(TOOL_GROUPS[group], `${group} is not in the catalogue`)
    assert.equal(ALWAYS_LOADED.includes(group), false, `${group} should be per task, not always loaded`)
  }
  // And the graph tools really are in there — a group that names nothing would
  // load silently and change nothing.
  assert.ok(TOOL_GROUPS.reconOps.tools.includes('graph_overview'))
  assert.ok(TOOL_GROUPS.reconOps.tools.includes('record_fact'))
})
