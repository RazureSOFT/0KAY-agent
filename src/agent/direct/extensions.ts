// The plugin routes the settings page calls: list, reload, unload.
//
// Three routes, and the reason they are together is that they share one piece of
// state which is easy to get wrong: **what "disabled" means**.
//
//   - `plugins_enabled` is the operator's file-level allow-list. An empty list
//     means *everything*, so narrowing it to exclude one plugin re-enables all
//     the others — the opposite of what "unload this one" asks for.
//   - `pluginsDisabled` is therefore an exclusion set, a subtraction from the
//     allow-list, and it lives for the process rather than being persisted: an
//     unload must not silently rewrite which plugins a machine is configured to
//     run.
//   - The exclusion has to survive the next reload or it never happened.
//     `applySettings()` ends in an unconditional `reloadExtensions()`, which
//     fires on the settings poll, so a reload that rebuilt from disk alone would
//     resurrect every unloaded plugin within one poll interval.
//
// Only an explicit `enabled` clears the exclusions, and it is the route that
// clears them — not `reloadExtensions()` — because a poll that calls reload
// without one must not resurrect anything.

export interface ExtensionsRouteDeps {
  /** The loaded host, or undefined when no plugin has ever loaded. */
  host(): {
    unload(name: string): boolean;
    toolImplementations(): Array<{ plugin: string; spec: { name: string } }>;
  } | undefined;
  /** Reloads from disk, honouring the exclusions. */
  reload(): Promise<void>;
  /** The current report, as the panel reads it. */
  report(): { plugins: Array<{ manifest: { name: string } }> } & Record<string, unknown>;
  /** Writes the operator's allow-list, for the re-enable path. */
  setEnabled(value: string): void;
  /** Clears the runtime exclusions, for the re-enable path only. */
  clearDisabled(): void;
  addDisabled(name: string): void;
  /** Drops a tool from the registry. */
  unregisterTool(name: string): void;
  /** Replaces the tool names the current plugin generation registered. */
  setPluginTools(keep: (name: string) => boolean): void;
}

export interface ExtensionsResult {
  success: boolean;
  result: string;
  error: string;
}

const ok = (payload: unknown): ExtensionsResult => ({ success: true, result: JSON.stringify(payload), error: '' });

/** Serve one plugin route, or `null` when the tool belongs to someone else. */
export async function extensionsRoute(
  tool: string,
  parsed: Record<string, any>,
  deps: ExtensionsRouteDeps,
): Promise<ExtensionsResult | null> {
  if (tool === 'extensions_list') return ok(deps.report());

  if (tool === 'extensions_reload') {
    // The settings page's toggle path: rewrite the enabled list, reload from
    // disk, and report what actually came up rather than what was requested.
    //
    // Only an explicit `enabled` is a re-enable request, and it clears the
    // runtime exclusions that would otherwise survive it — a settings poll that
    // calls this without an `enabled` must not resurrect them.
    if (typeof parsed.enabled === 'string') {
      deps.setEnabled(parsed.enabled.trim());
      deps.clearDisabled();
    }
    await deps.reload();
    const report = deps.report();
    return ok({ ...report, loaded: report.plugins.map((plugin) => plugin.manifest.name) });
  }

  if (tool === 'extensions_unload') {
    // Removing one plugin without touching the others. This is the reason the
    // plugin host has a kernel: `extensions_reload` rebuilds every plugin from
    // disk, so it can only say "these are enabled", never "this one is not".
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    if (!name) return { success: false, result: '', error: 'extensions_unload needs a name' };
    const host = deps.host();
    // Captured before the removal: afterwards the host no longer lists the
    // plugin, so there is nothing left to name its tools by.
    const owned = host ? host.toolImplementations().filter((entry) => entry.plugin === name).map((entry) => entry.spec.name) : [];
    if (!host || !host.unload(name)) {
      // "Not loaded" and "never existed" look the same from here, and both mean
      // nothing was removed. Reporting success for a plugin that is still running
      // is the one outcome worse than an error.
      return { success: false, result: '', error: `plugin not loaded: ${name}` };
    }
    for (const toolName of owned) deps.unregisterTool(toolName);
    deps.setPluginTools((toolName) => !owned.includes(toolName));
    deps.addDisabled(name);
    const report = deps.report();
    return ok({ ...report, unloaded: name, removedTools: owned });
  }

  return null;
}
