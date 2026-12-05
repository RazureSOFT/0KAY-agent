import * as fs from 'fs'
import * as path from 'path'
import { pathToFileURL } from 'url'
import { Tool, type ToolContext, type ToolResult } from '../tools/types.js'
import type { PluginManifest, LoadedPlugin } from './manifest.js'
import { scanPlugins } from './manifest.js'
import { Context, createRoot } from '../kernel/context.js'

/**
 * The surface a plugin module receives.
 *
 * Deliberately small. A plugin gets its own tools, a way to add prompt text,
 * and hooks that observe or veto a tool call. It does not get the agent, the
 * provider, the sandbox, or the Core connection: every capability it has is one
 * of these functions, and each is gated by a declared permission.
 */
export interface PluginApi {
  readonly name: string
  readonly dir: string
  /** Register a tool. Requires `tools:register`. */
  addTool(tool: PluginToolSpec): void
  /** Append text to the system prompt. Requires `hooks:prompt`. */
  addPrompt(text: string): void
  /** Log a line; shows in the plugin's row in settings. */
  log(message: string): void
  /** Read a file inside the plugin directory. Requires `filesystem:read`. */
  readFile(relative: string): string
  /** Write a file inside the plugin directory. Requires `filesystem:write`. */
  writeFile(relative: string, content: string): void
}

export interface PluginToolSpec {
  name: string
  description: string
  parameters?: Record<string, any>
  dangerous?: boolean
  execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> | ToolResult
}

export interface ToolCallVeto {
  /** When set, the call is refused and this text is returned to the model. */
  block?: string
  /** When set, the arguments are replaced before the tool runs. */
  args?: Record<string, any>
}

export interface PluginGateCheckInput {
  taskId: string
  intents: PluginIntentRow[]
  completion: number
  touched: string[]
  claim: string
  /** What the agent actually ran, in order. Lets a policy check for a real proof. */
  trace: Array<{ name: string; ok: boolean; evidence?: string }>
  delivery: { status: string; mutations: number; evidence: string[] }
}

export interface PluginIntentRow {
  id?: string
  description: string
  method?: string
  status?: 'pending' | 'in_progress' | 'done' | 'blocked'
  evidence?: string
}

export interface PluginHooks {
  /** Called once per task, after the system prompt is assembled. */
  onTaskStart?(input: { prompt: string; cwd: string; taskId: string; sessionId?: string }): void | Promise<void>
  /** Called before a tool runs; may block or rewrite it. Requires `hooks:tool`. */
  beforeToolCall?(input: { tool: string; args: Record<string, any>; cwd: string }): ToolCallVeto | void | Promise<ToolCallVeto | void>
  /**
   * Called after a tool ran; may replace the result the model is shown.
   *
   * `output` is what the model will read. Returning `{ output }` substitutes it,
   * and the runtime records three things the plugin cannot suppress:
   *
   *   - the original text, on the delivery supervisor's trace, where the gate and
   *     the audit read it;
   *   - a trailing marker naming the plugin and the original size, so the model
   *     knows it is reading a rewrite rather than the tool's own words;
   *   - the same two facts on the event stream, so the UI can offer the original.
   *
   * The reason the hook may rewrite at all: the side effect already happened, and
   * the agent has to act on what actually happened. A result that is too large to
   * read is the common case (a five-hundred-line grep), and summarising it is the
   * difference between a usable tool and one the model gives up on. The reason the
   * original is kept: without it, this hook would be a way to tell the model
   * anything, and the transcript would no longer be evidence.
   *
   * Requires `hooks:tool`.
   */
  afterToolCall?(input: { tool: string; args: Record<string, any>; success: boolean; output: string }):
    | { output?: string }
    | void
    | Promise<{ output?: string } | void>
  /** Called before each model turn; may add text to that turn only. */
  beforeModelCall?(input: { iteration: number; model: string }): { prompt?: string } | void | Promise<{ prompt?: string } | void>
  /**
   * Called whenever the intent ledger changes. May append intents the plugin
   * knows the task needs. Requires `hooks:gate`.
   *
   * It cannot mark anything done or clear a row: the ledger is the agent's
   * account of the work, and a plugin that could close items would be able to
   * satisfy the gate on the agent's behalf.
   */
  onIntentUpdate?(input: { taskId: string; intents: PluginIntentRow[]; completion: number; approach: string }): PluginIntentRow[] | void | Promise<PluginIntentRow[] | void>
  /**
   * Called before the reviewer runs on a 100% claim. May add a reason to reject
   * (a `block` string) or a note that goes to the reviewer. Requires `hooks:gate`.
   *
   * A block is a policy refusal, not a verdict: it comes back to the agent as
   * `source: "plugin"` so it can be told apart from a reviewer rejection.
   */
  onGateCheck?(input: PluginGateCheckInput): { block?: string; note?: string } | void | Promise<{ block?: string; note?: string } | void>
  /** Called once when a task ends, whatever the outcome. Requires `hooks:gate`. */
  onTaskEnd?(input: { taskId: string; status: 'success' | 'rejected' | 'failed' | 'cancelled'; completion: number }): void | Promise<void>
  /**
   * Called for every turn after the library stage, so a plugin can add a rule to
   * this turn only. Requires `hooks:library`.
   */
  onLibraryInjection?(input: { message: string; kind: 'chat' | 'task'; rules: string[] }): string[] | void | Promise<string[] | void>
}

export interface LoadedModulePlugin extends LoadedPlugin {
  hooks: PluginHooks
  tools: PluginToolSpec[]
  promptText: string
  logs: string[]
  /** Set when the module failed; the declarative half still applies. */
  loadError?: string
}

export interface PluginRecord {
  manifest: PluginManifest
  dir: string
  enabled: boolean
  warnings: string[]
  tools: string[]
  hasModule: boolean
  loadError?: string
  logs: string[]
}

/**
 * Hook budget, in calls per task.
 *
 * A hook that runs on every tool call in a long task is a loop waiting to
 * happen: a plugin that throws, or that is just slow, can turn a 40-step task
 * into a hang. Past this the hook is skipped and the skip is reported once.
 */
const HOOK_BUDGET_PER_TASK = 2000

interface HookState {
  calls: number
  skipped: boolean
}

export class PluginHost {
  private plugins: LoadedModulePlugin[] = []
  private errors: Array<{ dir: string; error: string }> = []
  private hooks = new Map<string, HookState>()
  private loadedAt = 0
  private readonly roots: string[]
  /**
   * One kernel scope per loaded plugin, keyed by manifest name.
   *
   * `load()` rebuilds every plugin from disk, which is a reload, not an unload:
   * it also resets the plugins that were fine. With a scope per plugin, `unload`
   * can remove exactly one — its tools, its prompt text, its hooks — and leave
   * the rest untouched. That distinction is the reason this host has a kernel at
   * all; without it "disable this plugin" means "restart everything".
   */
  private scopes = new Map<string, Context>()
  private readonly kernel = createRoot()

  /**
   * @param roots Directories to read, in priority order. A name found in an
   *   earlier root wins, so a user's copy of a bundled plugin overrides it
   *   instead of loading twice.
   */
  constructor(roots: string | string[], private readonly enabled: Set<string> | null) {
    const list = Array.isArray(roots) ? roots : [roots]
    const seenDirs = new Set<string>()
    this.roots = []
    for (const root of list) {
      const resolved = path.resolve(root)
      if (seenDirs.has(resolved)) continue
      seenDirs.add(resolved)
      this.roots.push(resolved)
    }
  }

  async load(): Promise<void> {
    // Disposing the old scopes first is what keeps a reload from leaking: the
    // previous generation's hooks and services would otherwise stay registered
    // alongside the new ones, and every reload would double them.
    this.disposeScopes()
    this.plugins = []
    this.errors = []
    const seen = new Set<string>()
    for (const root of this.roots) {
      const { plugins, errors } = scanPlugins(root)
      for (const error of errors) this.errors.push(error)
      for (const plugin of plugins) {
        if (seen.has(plugin.manifest.name)) continue
        seen.add(plugin.manifest.name)
        if (this.enabled && !this.enabled.has(plugin.manifest.name)) continue
        this.plugins.push(await this.materialise(plugin))
      }
    }
    this.loadedAt = Date.now()
  }

  /**
   * Remove one plugin without touching the others.
   *
   * This is the operation the kernel exists for. `load()` is a reload — it
   * rebuilds every plugin from disk — so before this method the only way to
   * disable one plugin was to reload all of them, and there was no way at all to
   * remove one whose tools had already been handed to the registry.
   */
  unload(name: string): boolean {
    const scope = this.scopes.get(name)
    const listed = this.plugins.some((plugin) => plugin.manifest.name === name)
    // A plugin whose module failed to load has no scope but is still listed.
    // Returning early on the missing scope made it impossible to remove, which
    // left a broken plugin occupying the list with no way to dismiss it.
    if (!scope && !listed) return false
    // The scope owns the plugin's effects; disposing it is the whole removal.
    scope?.dispose()
    this.scopes.delete(name)
    this.plugins = this.plugins.filter((plugin) => plugin.manifest.name !== name)
    return true
  }

  /** Names currently loaded, in load order. */
  loaded(): string[] {
    return this.plugins.map((plugin) => plugin.manifest.name)
  }

  private disposeScopes(): void {
    for (const scope of this.scopes.values()) scope.dispose()
    this.scopes.clear()
  }

  private async materialise(plugin: LoadedPlugin): Promise<LoadedModulePlugin> {
    const record: LoadedModulePlugin = {
      ...plugin,
      hooks: {},
      tools: [],
      promptText: plugin.manifest.behaviour?.prompt || '',
      logs: [],
    }
    if (!plugin.manifest.entry) {
      // A declarative-only plugin (manifest with `behaviour.prompt`, no module)
      // still gets a scope: it contributes prompt text, and unloading it has to
      // remove that text the same way a module plugin's is removed.
      this.scopes.set(plugin.manifest.name, this.kernel.plugin(`plugin:${plugin.manifest.name}`, () => {}))
      return record
    }
    const granted = new Set(plugin.manifest.permissions || [])
    const dir = plugin.dir
    const api: PluginApi = {
      name: plugin.manifest.name,
      dir,
      addTool: (tool) => {
        this.require(granted, 'tools:register', plugin.manifest.name)
        if (!tool || typeof tool.name !== 'string' || !tool.name.trim()) {
          throw new Error('addTool needs a name')
        }
        if (typeof tool.execute !== 'function') {
          throw new Error(`tool ${tool.name} has no execute function`)
        }
        record.tools.push({
          name: tool.name.trim(),
          description: tool.description || `Tool from plugin ${plugin.manifest.name}.`,
          parameters: tool.parameters,
          dangerous: !!tool.dangerous,
          execute: tool.execute,
        })
      },
      addPrompt: (text) => {
        this.require(granted, 'hooks:prompt', plugin.manifest.name)
        const clean = String(text || '').trim()
        if (clean) record.promptText = record.promptText ? `${record.promptText}\n\n${clean}` : clean
      },
      log: (message) => {
        if (record.logs.length < 50) record.logs.push(String(message).slice(0, 400))
      },
      readFile: (relative) => {
        this.require(granted, 'filesystem:read', plugin.manifest.name)
        return fs.readFileSync(this.inside(dir, relative, plugin.manifest.name), 'utf-8')
      },
      writeFile: (relative, content) => {
        this.require(granted, 'filesystem:write', plugin.manifest.name)
        const target = this.inside(dir, relative, plugin.manifest.name)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, String(content), 'utf-8')
      },
    }
    try {
      // The cache-busting suffix is the load time, so a reload after editing
      // picks up the new module instead of the one already in the module graph.
      const url = pathToFileURL(path.join(dir, plugin.manifest.entry!)).href + `?t=${Date.now()}`
      const module = await import(url)
      const factory = module.default ?? module.register
      if (typeof factory !== 'function') {
        throw new Error('module must export a default function (or `register`)')
      }
      const returned = await factory(api)
      // The scope owns this plugin's record. Unloading it has to remove what the
      // record adds to the host — its tools, its prompt text, its hooks — and
      // the record is what those readers look at, so the scope clears it.
      //
      // `unload()` disposes the scope and drops the record from `this.plugins`,
      // but a caller that took a reference to the record (the tool registry, for
      // one) would keep seeing the tools. Clearing in place is what makes the
      // removal visible through every reference.
      this.scopes.set(plugin.manifest.name, this.kernel.plugin(`plugin:${plugin.manifest.name}`, (scope) => {
        scope.effect('record', () => {
          record.tools = []
          record.promptText = ''
          record.hooks = {}
        })
      }))
      if (returned && typeof returned === 'object') {
        const hooks = returned as Record<string, unknown>
        // A plugin that hangs out a hook without the permission does not get to
        // use it; the declarative half of the plugin still loads.
        const allowed = (permission: string) => granted.has(permission)
        if (typeof hooks.onTaskStart === 'function') record.hooks.onTaskStart = hooks.onTaskStart as PluginHooks['onTaskStart']
        if (typeof hooks.beforeModelCall === 'function') {
          record.hooks.beforeModelCall = allowed('hooks:prompt') ? hooks.beforeModelCall as PluginHooks['beforeModelCall'] : undefined
        }
        if (typeof hooks.beforeToolCall === 'function') {
          record.hooks.beforeToolCall = allowed('hooks:tool') ? hooks.beforeToolCall as PluginHooks['beforeToolCall'] : undefined
        }
        if (typeof hooks.afterToolCall === 'function') {
          record.hooks.afterToolCall = allowed('hooks:tool') ? hooks.afterToolCall as PluginHooks['afterToolCall'] : undefined
        }
        if (typeof hooks.onIntentUpdate === 'function') {
          record.hooks.onIntentUpdate = allowed('hooks:gate') ? hooks.onIntentUpdate as PluginHooks['onIntentUpdate'] : undefined
        }
        if (typeof hooks.onGateCheck === 'function') {
          record.hooks.onGateCheck = allowed('hooks:gate') ? hooks.onGateCheck as PluginHooks['onGateCheck'] : undefined
        }
        if (typeof hooks.onTaskEnd === 'function') {
          record.hooks.onTaskEnd = allowed('hooks:gate') ? hooks.onTaskEnd as PluginHooks['onTaskEnd'] : undefined
        }
        if (typeof hooks.onLibraryInjection === 'function') {
          record.hooks.onLibraryInjection = allowed('hooks:library') ? hooks.onLibraryInjection as PluginHooks['onLibraryInjection'] : undefined
        }
      }
    } catch (error) {
      record.loadError = error instanceof Error ? error.message : String(error)
      // A plugin that failed to load must not keep a scope: it would be listed as
      // unloadable while contributing nothing, and `unload()` would report a
      // removal that had no effect.
      this.scopes.get(plugin.manifest.name)?.dispose()
      this.scopes.delete(plugin.manifest.name)
    }
    return record
  }

  private require(granted: Set<string>, permission: string, name: string): void {
    if (!granted.has(permission)) {
      throw new Error(`plugin "${name}" used ${permission} without declaring it`)
    }
  }

  private inside(dir: string, relative: string, name: string): string {
    const target = path.resolve(dir, String(relative || ''))
    const rel = path.relative(path.resolve(dir), target)
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`plugin "${name}" tried to reach outside its directory: ${relative}`)
    }
    return target
  }

  /** Reset the per-task hook counters. Called when a task starts. */
  startTask(): void {
    this.hooks.clear()
  }

  /** Whether a hook may run again in this task. */
  private spend(name: string, hook: string): boolean {
    const key = `${name}:${hook}`
    let state = this.hooks.get(key)
    if (!state) {
      state = { calls: 0, skipped: false }
      this.hooks.set(key, state)
    }
    if (state.calls >= HOOK_BUDGET_PER_TASK) {
      if (!state.skipped) {
        state.skipped = true
        const plugin = this.plugins.find((p) => p.manifest.name === name)
        if (plugin && plugin.logs.length < 50) {
          plugin.logs.push(`${hook} exceeded ${HOOK_BUDGET_PER_TASK} calls in one task; skipped from here on`)
        }
      }
      return false
    }
    state.calls++
    return true
  }

  /** Prompt text from every enabled plugin, in load order. */
  promptBlock(): string {
    const parts: string[] = []
    for (const plugin of this.plugins) {
      const text = plugin.promptText.trim()
      if (!text) continue
      parts.push(`### Plugin: ${plugin.manifest.title || plugin.manifest.name}\n${text}`)
    }
    return parts.join('\n\n')
  }

  /** Rules contributed by plugins, in the shape the rule library expects. */
  rules(): Array<{ trigger: string; text: string; source: string }> {
    const out: Array<{ trigger: string; text: string; source: string }> = []
    for (const plugin of this.plugins) {
      for (const rule of plugin.manifest.behaviour?.rules || []) {
        out.push({ trigger: rule.trigger, text: rule.text, source: `plugin:${plugin.manifest.name}` })
      }
    }
    return out
  }

  /**
   * The `behaviour.rules` texts whose trigger matches this message.
   *
   * The trigger is compared the way the rule library compares a rule: after
   * lowercasing and splitting on non-word characters, a phrase that appears in
   * the message wins, and otherwise any one word of two or more characters is
   * enough. That is deliberately loose — a plugin trigger is a topic ("refactor",
   * "migration"), not an expression — but it is the same looseness the library
   * already applies to a rule it learned, so a plugin rule behaves like a rule.
   *
   * Order is preserved: the manifest lists the rules in the order the author
   * meant, and re-sorting by score would make the injected block change between
   * two messages that scored the same.
   */
  matchingRules(message: string): string[] {
    const hay = String(message || '').toLowerCase()
    if (!hay.trim()) return []
    const words = new Set(hay.split(/[^a-z0-9_\u4e00-\u9fa5]+/).filter((word) => word.length >= 2))
    const out: string[] = []
    for (const rule of this.rules()) {
      const trigger = rule.trigger.toLowerCase().trim()
      if (!trigger) continue
      const parts = trigger.split(/[^a-z0-9_\u4e00-\u9fa5]+/).filter((word) => word.length >= 2)
      const hit = hay.includes(trigger) || parts.some((word) => words.has(word) || hay.includes(word))
      if (hit) out.push(rule.text)
    }
    return out
  }


  /** Tool names hidden by any enabled plugin. */
  hiddenTools(): Set<string> {
    const hidden = new Set<string>()
    for (const plugin of this.plugins) {
      for (const name of plugin.manifest.behaviour?.tools?.hide || []) hidden.add(name)
    }
    return hidden
  }

  /**
   * Group membership declared by plugins, as tool → group.
   *
   * Exists because the group index in `tools/groups.ts` is a static map built
   * from the built-in catalogue, so a plugin tool is in no group at all. With
   * progressive disclosure on, "in no group" reads as "always loaded" for
   * visibility and as "in no group" for the deferred index — so a tool the
   * plugin meant to put in `core` is neither loaded nor mentioned.
   *
   * A plugin may only move its *own* tools. Grouping a built-in would let a
   * plugin hide a tool by burying it in a group nobody loads, which is a
   * capability the declared half deliberately does not have.
   */
  declaredGroups(): Map<string, string> {
    const out = new Map<string, string>()
    for (const plugin of this.plugins) {
      const own = new Set(plugin.tools.map((tool) => tool.name))
      for (const [group, names] of Object.entries(plugin.manifest.behaviour?.tools?.group || {})) {
        if (!group) continue
        for (const name of names) {
          if (own.has(name)) out.set(name, group)
        }
      }
    }
    return out
  }

  /** Tools registered by plugin modules, ready for the registry. */
  toolImplementations(): Array<{ plugin: string; spec: PluginToolSpec }> {
    const out: Array<{ plugin: string; spec: PluginToolSpec }> = []
    for (const plugin of this.plugins) {
      for (const spec of plugin.tools) out.push({ plugin: plugin.manifest.name, spec })
    }
    return out
  }

  modelDefaults(): { temperature?: number; max_tokens?: number } {
    const out: { temperature?: number; max_tokens?: number } = {}
    // First plugin to declare wins: a later plugin must not silently loosen a
    // limit an earlier one set, and load order is stable because it is sorted.
    for (const plugin of this.plugins) {
      const model = plugin.manifest.behaviour?.model
      if (!model) continue
      if (out.temperature === undefined && model.temperature !== undefined) out.temperature = model.temperature
      if (out.max_tokens === undefined && model.max_tokens !== undefined) out.max_tokens = model.max_tokens
    }
    return out
  }

  async taskStart(input: { prompt: string; cwd: string; taskId: string; sessionId?: string }): Promise<void> {
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.onTaskStart
      if (!hook || !this.spend(plugin.manifest.name, 'onTaskStart')) continue
      try {
        await hook(input)
      } catch (error) {
        this.note(plugin, `onTaskStart failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async beforeModelCall(input: { iteration: number; model: string }): Promise<string> {
    const parts: string[] = []
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.beforeModelCall
      if (!hook || !this.spend(plugin.manifest.name, 'beforeModelCall')) continue
      try {
        const result = await hook(input)
        const text = result && typeof result.prompt === 'string' ? result.prompt.trim() : ''
        if (text) parts.push(text)
      } catch (error) {
        this.note(plugin, `beforeModelCall failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return parts.join('\n\n')
  }

  /**
   * Run the veto hooks in order.
   *
   * A block from any plugin stops the chain: later plugins do not get to argue
   * with a refusal, and the first refusal is what the model sees.
   */
  async beforeToolCall(input: { tool: string; args: Record<string, any>; cwd: string }): Promise<ToolCallVeto> {
    let current = input.args
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.beforeToolCall
      if (!hook || !this.spend(plugin.manifest.name, 'beforeToolCall')) continue
      try {
        const verdict = await hook({ ...input, args: current })
        if (!verdict) continue
        if (typeof verdict.block === 'string' && verdict.block.trim()) {
          return { block: verdict.block.trim() }
        }
        if (verdict.args && typeof verdict.args === 'object') current = verdict.args
      } catch (error) {
        // A failing plugin must not fail the task, and must not be able to
        // approve anything either: the call continues with its original args.
        this.note(plugin, `beforeToolCall failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return current === input.args ? {} : { args: current }
  }

  /**
   * Run the post-call hooks and collect a rewrite, if one was offered.
   *
   * The first rewrite wins, for the same reason the first tool veto wins: a
   * second plugin reading the *original* output has nothing to add to a rewrite
   * it never saw, and letting it overwrite would make the reported result depend
   * on load order in a way the operator cannot see.
   *
   * An empty or non-string `output` is not a rewrite. Treating `{ output: '' }`
   * as "the tool produced nothing" would let a plugin make a failed command look
   * successful by erasing its error, and the failure is the part the agent most
   * needs to see.
   */
  async afterToolCall(input: { tool: string; args: Record<string, any>; success: boolean; output: string }):
    Promise<{ output: string; plugin: string } | null> {
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.afterToolCall
      if (!hook || !this.spend(plugin.manifest.name, 'afterToolCall')) continue
      try {
        const verdict = await hook(input)
        const output = verdict && typeof verdict.output === 'string' ? verdict.output : ''
        if (output.trim()) return { output, plugin: plugin.manifest.name }
      } catch (error) {
        this.note(plugin, `afterToolCall failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return null
  }

  /**
   * Ask plugins whether the ledger is missing anything they know about.
   *
   * Only additions are honoured, and only with a description. A plugin cannot
   * mark a row done or remove one, which keeps the completion score something
   * the agent has to earn.
   */
  async intentUpdate(input: { taskId: string; intents: PluginIntentRow[]; completion: number; approach: string }): Promise<PluginIntentRow[]> {
    const added: PluginIntentRow[] = []
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.onIntentUpdate
      if (!hook || !this.spend(plugin.manifest.name, 'onIntentUpdate')) continue
      try {
        const rows = await hook(input)
        if (!Array.isArray(rows)) continue
        for (const row of rows) {
          const description = String(row?.description ?? '').replace(/\s+/g, ' ').trim()
          if (!description) continue
          added.push({
            description: description.slice(0, 400),
            method: row.method ? String(row.method).slice(0, 600) : undefined,
            ...(row.id ? { id: String(row.id).slice(0, 64) } : {}),
            // Forced: whatever the plugin said, it can only add pending work.
            status: 'pending',
          })
        }
      } catch (error) {
        this.note(plugin, `onIntentUpdate failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return added
  }

  /**
   * Policy check before the reviewer is paid for.
   *
   * The first block wins, for the same reason the first tool veto wins: a
   * refusal that later plugins may argue with is not a refusal.
   */
  async gateCheck(input: PluginGateCheckInput): Promise<{ block?: string; notes: string[] }> {
    const notes: string[] = []
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.onGateCheck
      if (!hook || !this.spend(plugin.manifest.name, 'onGateCheck')) continue
      try {
        const verdict = await hook(input)
        if (!verdict) continue
        if (typeof verdict.block === 'string' && verdict.block.trim()) {
          return { block: verdict.block.trim(), notes }
        }
        if (typeof verdict.note === 'string' && verdict.note.trim()) notes.push(verdict.note.trim())
      } catch (error) {
        this.note(plugin, `onGateCheck failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { notes }
  }

  async taskEnd(input: { taskId: string; status: 'success' | 'rejected' | 'failed' | 'cancelled'; completion: number }): Promise<void> {
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.onTaskEnd
      if (!hook || !this.spend(plugin.manifest.name, 'onTaskEnd')) continue
      try {
        await hook(input)
      } catch (error) {
        this.note(plugin, `onTaskEnd failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** Rules a plugin wants injected into this turn, on top of the matched ones. */
  async libraryInjection(input: { message: string; kind: 'chat' | 'task'; rules: string[] }): Promise<string[]> {
    const out: string[] = []
    for (const plugin of this.plugins) {
      const hook = plugin.hooks.onLibraryInjection
      if (!hook || !this.spend(plugin.manifest.name, 'onLibraryInjection')) continue
      try {
        const rows = await hook(input)
        if (!Array.isArray(rows)) continue
        for (const row of rows) {
          const text = String(row ?? '').replace(/\s+/g, ' ').trim()
          if (text) out.push(text.slice(0, 400))
        }
      } catch (error) {
        this.note(plugin, `onLibraryInjection failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return out
  }

  /** Every rule the declarative half declares, matched or not. */
  alwaysRules(): string[] {
    const out: string[] = []
    for (const plugin of this.plugins) {
      for (const text of plugin.manifest.behaviour?.always_rules || []) out.push(text)
    }
    return out
  }

  /** Intents a plugin declares the task always needs. */
  declaredIntents(): PluginIntentRow[] {
    const out: PluginIntentRow[] = []
    for (const plugin of this.plugins) {
      for (const row of plugin.manifest.behaviour?.intents || []) out.push({ ...row })
    }
    return out
  }

  /**
   * Whether the enabled plugins want the gate off, or on.
   *
   * `undefined` means nobody expressed an opinion and the operator's setting
   * stands. A disagreement resolves to "on": a plugin that wants the gate
   * cannot switch off a gate another plugin relies on.
   */
  gatePreference(): boolean | undefined {
    let sawOff = false
    let sawOn = false
    for (const plugin of this.plugins) {
      const enabled = plugin.manifest.behaviour?.gate?.enabled
      if (enabled === true) sawOn = true
      if (enabled === false) sawOff = true
    }
    if (sawOn) return true
    if (sawOff) return false
    return undefined
  }

  private note(plugin: LoadedModulePlugin, message: string): void {
    if (plugin.logs.length < 50) plugin.logs.push(message.slice(0, 400))
  }

  /** What the settings page shows. */
  describe(): { plugins: PluginRecord[]; errors: Array<{ dir: string; error: string }>; loaded_at: number } {
    return {
      plugins: this.plugins.map((plugin) => ({
        manifest: plugin.manifest,
        dir: plugin.dir,
        enabled: true,
        warnings: plugin.warnings,
        tools: plugin.tools.map((tool) => tool.name),
        hasModule: !!plugin.manifest.entry,
        loadError: plugin.loadError,
        logs: plugin.logs.slice(-10),
      })),
      errors: this.errors,
      loaded_at: this.loadedAt,
    }
  }

  get count(): number {
    return this.plugins.length
  }
}

/**
 * Wrap a plugin tool so the registry can hold it next to the built-ins.
 *
 * A plugin that throws is reported as a failed tool call rather than escaping
 * into the loop: the model can then react to the failure, which is the same
 * contract a built-in tool has.
 */
class PluginRegistryTool extends Tool {
  constructor(private readonly plugin: string, private readonly spec: PluginToolSpec) {
    super()
  }
  get name(): string { return this.spec.name }
  get description(): string { return this.spec.description || `Tool from plugin ${this.plugin}.` }
  get parameters(): Record<string, any> { return this.spec.parameters || { type: 'object', properties: {} } }
  get dangerous(): boolean { return !!this.spec.dangerous }
  async execute(args: Record<string, any>, context: ToolContext): Promise<ToolResult> {
    try {
      return await this.spec.execute(args || {}, context)
    } catch (error) {
      return { success: false, data: null, error: error instanceof Error ? error.message : String(error) }
    }
  }
}

export function toRegistryTool(plugin: string, spec: PluginToolSpec): Tool {
  return new PluginRegistryTool(plugin, spec)
}
