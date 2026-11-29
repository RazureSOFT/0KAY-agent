// The kernel: effect scopes and a service table.
//
// `loop/events.ts` already answers "who gets to speak, and in what order". It
// does not answer the question that makes a plugin system work: **when a plugin
// goes away, what does it take with it?** Today the answer is "nothing" — a
// plugin's tools, prompt text and hooks are pushed into a `PluginRecord` and the
// only way to remove them is `host.load()`, which rebuilds every plugin from
// disk. That is fine for three built-in plugins and wrong for anything a user
// installs, because a reload is not an unload: it also resets the plugins that
// were fine.
//
// So this file adds one idea, in the shape cordis uses it:
//
//   Every capability a plugin acquires is registered through a `Context`, and
//   disposing that context undoes all of it, in reverse order.
//
// That is the whole innovation. It is about 250 lines rather than a dependency
// because the surface is small and because the alternative — `cordis@4.0.0-rc.14`
// plus four `@cordisjs/*` peers — is a release candidate standing between this
// loop and every task it runs. The API shape is deliberately the same, so
// swapping it later is a file, not a rewrite.
//
// Three rules, each with a test:
//
//   1. Disposal is reverse order. A service that another service depended on
//      must not disappear first, or the dependent's disposer runs against a
//      removed service.
//   2. Disposal is idempotent. A context disposed twice runs its effects once —
//      a `finally` and an explicit `dispose()` both fire on the failure path.
//   3. A disposer that throws does not stop the rest. One broken plugin must not
//      leave the other nine half-unloaded, which is the state where a prompt
//      says a tool exists and the tool does not.

/** Something to undo. Runs once, on dispose. */
export type Disposer = () => void;

/** A plugin is a function that installs capabilities into a context. */
export type Plugin<C = unknown> = (ctx: Context<C>) => void | Disposer | Promise<void | Disposer>;

/**
 * A scope of effects.
 *
 * `provide` and `on` return disposers, but the context also collects them: a
 * plugin does not have to thread those returns anywhere, and `dispose()` on the
 * context undoes everything it registered. That is the difference between a
 * plugin that cleans up and one that is only *able* to.
 */
export class Context<State = unknown> {
  private effects: Array<{ what: string; run: Disposer }> = [];
  private disposed = false;
  private children = new Set<Context<any>>();

  constructor(
    /** The parent, if any. Disposing a parent disposes its children first. */
    readonly parent?: Context<any>,
    /** Mutable shared state, visible to this context and its children. */
    readonly state: State = {} as State,
  ) {
    parent?.children.add(this);
  }

  /** True once `dispose()` has run. A disposed context refuses new effects. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** Every effect this scope currently holds, for diagnostics and tests. */
  get effects_(): readonly string[] {
    return this.effects.map((effect) => effect.what);
  }

  /**
   * Register one undoable effect.
   *
   * `what` is a label, not decoration: when a disposer throws, the message has
   * to say which plugin's effect it was, or the log line is unactionable.
   */
  effect(what: string, run: Disposer): Disposer {
    if (this.disposed) {
      // Registering into a disposed scope is a bug in the caller, and silently
      // accepting it is how a plugin leaks: the effect would never be undone.
      throw new Error(`cannot register "${what}" on a disposed context`);
    }
    const entry = { what, run };
    this.effects.push(entry);
    return () => {
      const at = this.effects.indexOf(entry);
      if (at < 0) return;
      this.effects.splice(at, 1);
      this.safeRun(entry);
    };
  }

  // --- services ------------------------------------------------------------

  /**
   * Register a service.
   *
   * A later `provide` of the same name replaces the earlier one, and its
   * disposer restores the previous value rather than deleting the key: a scope
   * that overrode a service for one task must put the old one back, or the next
   * task sees a missing service instead of the default.
   */
  provide<T>(name: string, value: T): Disposer {
    const table = this.ownServices();
    const had = table.has(name);
    const previous = table.get(name);
    table.set(name, value);
    return this.effect(`provide:${name}`, () => {
      // Restore rather than delete: a scope that overrode a service for one task
      // must put the old one back, or the next task sees a missing service.
      if (had) table.set(name, previous);
      else table.delete(name);
    });
  }

  /** Read a service, walking up to the parent chain. */
  get<T = unknown>(name: string): T | undefined {
    for (let scope: Context<any> | undefined = this; scope; scope = scope.parent) {
      // Peek without creating: a lookup on a scope that never provided anything
      // must not allocate a table for it, or every read walks a chain of empties.
      const table = scope.state?.['__services'] as Map<string, unknown> | undefined;
      if (table?.has(name)) return table.get(name) as T;
    }
    return undefined;
  }

  /** Read a service or throw. For services a plugin cannot work without. */
  require<T = unknown>(name: string): T {
    const value = this.get<T>(name);
    if (value === undefined) throw new Error(`missing service: ${name}`);
    return value;
  }

  // --- events --------------------------------------------------------------

  /**
   * A notification listener, scoped to this context.
   *
   * The `listen` function is injected so the kernel does not depend on the loop
   * bus: the same scope mechanism should serve the plugin bus, the task bus and
   * anything else that grows a listener list later.
   */
  on(name: string, fn: (...args: any[]) => void, listen: (name: string, fn: any) => Disposer): Disposer {
    return this.effect(`on:${name}`, listen(name, fn));
  }

  // --- child scopes --------------------------------------------------------

  /**
   * A child scope.
   *
   * The child gets a **fresh** state object by default, so its `provide` lands in
   * its own table. Sharing the parent's state would make a plugin's service
   * visible to its siblings and survive its own disposal — the leak this file
   * exists to prevent. Pass an explicit state to share something on purpose.
   */
  fork<ChildState = State>(state?: ChildState): Context<ChildState> {
    return new Context<ChildState>(this as Context<any>, (state ?? {}) as ChildState);
  }

  /** Run one plugin in a child scope, returning the scope so it can be disposed. */
  plugin<P = unknown>(name: string, plugin: Plugin<P>): Context<any> {
    const scope = this.fork();
    try {
      const returned = plugin(scope as unknown as Context<P>);
      // A plugin may return a disposer instead of using `ctx.effect`. Support
      // both, because a `register()` style plugin naturally has one to give.
      if (typeof returned === 'function') scope.effect(`plugin:${name}`, returned);
    } catch (error: any) {
      // A plugin that fails to install leaves nothing behind. Installing half a
      // plugin is worse than installing none: the surviving half is what makes
      // the failure look like a bug in the host.
      scope.dispose();
      throw new Error(`plugin ${name} failed to install: ${error?.message || error}`);
    }
    return scope;
  }

  // --- disposal ------------------------------------------------------------

  /**
   * Undo everything, in reverse order.
   *
   * Idempotent: the second call is a no-op. A `finally` and an explicit dispose
   * both fire on the failure path, and running every disposer twice is how a
   * plugin removes a file that is already gone.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Children first: a child may hold a service this scope is about to remove.
    for (const child of [...this.children].reverse()) {
      try { child.dispose() } catch (error: any) {
        console.warn(`[kernel] child dispose failed: ${error?.message || error}`);
      }
    }
    this.children.clear();
    // Reverse order, so a dependent is undone before what it depended on.
    for (const entry of [...this.effects].reverse()) {
      this.safeRun(entry);
    }
    this.effects = [];
    this.parent?.children.delete(this);
    // Only clear a table that exists. `ownServices()` would create one on a
    // scope that never provided anything, which turns every disposed child into
    // a leak of one empty Map.
    const table = (this.state as Record<string, unknown> | undefined)?.['__services'] as Map<string, unknown> | undefined;
    table?.clear();
  }

  private safeRun(entry: { what: string; run: Disposer }): void {
    try { entry.run() } catch (error: any) {
      // One broken disposer must not leave the rest half-undone.
      console.warn(`[kernel] disposer "${entry.what}" failed: ${error?.message || error}`);
    }
  }

  private ownServices(): Map<string, unknown> {
    const state = this.state as Record<string, unknown>;
    let table = state.__services as Map<string, unknown> | undefined;
    if (!table) {
      table = new Map<string, unknown>();
      state.__services = table;
    }
    return table;
  }
}

/**
 * A root scope with a fresh service table.
 *
 * Not a process-wide singleton: two agents in one process must not share a
 * service table, or one agent's `provide('sandbox', ...)` would be visible to the
 * other.
 */
export function createRoot<State = unknown>(state?: State): Context<State> {
  return new Context<State>(undefined, state ?? ({} as State));
}
