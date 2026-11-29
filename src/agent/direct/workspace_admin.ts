// The panel's project manager, one action per case.
//
// This is the only route table in the direct path whose *branches* are the
// API — the settings page's project list calls `workspace_admin` with an
// `action`, and every case below is a button in that UI. It is separated from
// `agent.ts` because it needs nothing from the agent: a registry, a view
// function and the resolver for a bare name.
//
// Three rules, and each is a case where a naive implementation is wrong:
//
//   - **A selector is not an id.** `id || name || workspace || project` is what
//     the UI puts in the same field depending on which panel sent the call, and
//     `resolve` accepts either an id or a unique title prefix. `get` is the one
//     exception: it is the by-id path and must not fall back to a name, or a
//     title that happens to look like an id resolves to the wrong project.
//   - **A missing project is an error, not an empty result.** Reporting success
//     for a delete that deleted nothing makes the UI drop a row that is still
//     on disk. The `get`/`resolve` pair is the opposite — "is this path a
//     project?" is a question with a legitimate null answer.
//   - **`use` returns the resolver's answer, not the registry's.** It is how the
//     call site asks "where should this task run", so it has to go through the
//     same resolution a task does, including an unregistered directory.

import type { WorkspaceRegistry, Workspace } from '../../workspace/registry.js';

/** One project, as the panel renders it. */
export function workspaceView(workspace: Workspace, exists?: boolean): Record<string, unknown> {
  return {
    id: workspace.id,
    title: workspace.title,
    path: workspace.path,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    sessionIds: [...workspace.sessionIds],
    ...(exists === undefined ? {} : { exists }),
  };
}

export interface WorkspaceAdminDeps {
  workspaces: WorkspaceRegistry;
  /** Resolves a bare selector to a directory, whether or not it is registered. */
  resolveWorkspacePath(selector: string): Promise<string>;
}

export async function workspaceAdmin(parsed: Record<string, any>, deps: WorkspaceAdminDeps): Promise<any> {
  const { workspaces } = deps;
  await workspaces.init();
  const action = String(parsed.action || 'list').toLowerCase();
  const selector = String(parsed.id || parsed.name || parsed.workspace || parsed.project || '');
  const view = async (workspace: Workspace) => workspaceView(workspace, (await workspace.status()) === 'ok');
  /** The project a mutating action names, or a reason it cannot run. */
  const require = async (name: string) => {
    const workspace = await workspaces.resolve(name);
    if (!workspace) throw new Error(`unknown project '${name}'`);
    return workspace;
  };

  switch (action) {
    case 'list': {
      return { workspaces: await Promise.all(workspaces.list().map(view)) };
    }
    case 'create':
    case 'save': {
      const workspace = await workspaces.create(String(parsed.path || ''), String(parsed.title || parsed.name || ''));
      return { workspace: await view(workspace) };
    }
    case 'get': {
      // By id only: a title that looks like an id must not resolve here.
      const workspace = parsed.id ? workspaces.get(String(parsed.id)) : await workspaces.resolve(selector);
      return { workspace: workspace ? await view(workspace) : null };
    }
    case 'resolve':
    case 'path': {
      // A question, so null is a valid answer.
      const workspace = parsed.path != null
        ? await workspaces.resolveByPath(String(parsed.path))
        : await workspaces.resolve(selector);
      return { workspace: workspace ? await view(workspace) : null };
    }
    case 'use': {
      return { name: selector, path: await deps.resolveWorkspacePath(selector) };
    }
    case 'delete': {
      const workspace = await require(selector);
      return { deleted: await workspaces.delete(workspace.id) };
    }
    case 'rename': {
      const workspace = await require(selector);
      await workspace.setTitle(String(parsed.to || parsed.title || parsed.new_name || ''));
      return { workspace: await view(workspace) };
    }
    case 'reorder':
    case 'move': {
      const workspace = await require(selector);
      const beforeSelector = parsed.before == null || parsed.before === '' ? undefined : String(parsed.before);
      // An explicit `before` that does not resolve is an error rather than "put
      // it last": the caller meant a position and did not get it.
      const before = beforeSelector ? await workspaces.resolve(beforeSelector) : undefined;
      if (beforeSelector && !before) throw new Error(`unknown project '${beforeSelector}'`);
      const order = await workspaces.insertBefore(workspace.id, before?.id);
      return { order: order.map((id) => workspaces.get(id)?.title || id) };
    }
    case 'attach': {
      const workspace = await require(selector);
      await workspace.attachSession(String(parsed.session || parsed.session_id || ''), parsed.cwd == null ? undefined : String(parsed.cwd));
      return { workspace: await view(workspace) };
    }
    case 'detach': {
      const workspace = await require(selector);
      await workspace.detachSession(String(parsed.session || parsed.session_id || ''));
      return { workspace: await view(workspace) };
    }
    case 'move-session':
    case 'move_session': {
      const targetSelector = String(parsed.to || parsed.workspace || '');
      const workspace = await require(targetSelector);
      await workspaces.moveSession(String(parsed.session || parsed.session_id || ''), workspace.id);
      return { workspace: await view(workspace) };
    }
    case 'status': {
      const workspace = await require(selector);
      return { status: await workspace.status() };
    }
    case 'archive': {
      await workspaces.archiveSession(String(parsed.session || parsed.session_id || ''));
      return { archived: [...workspaces.archivedSessionIds] };
    }
    case 'unarchive': {
      await workspaces.unarchiveSession(String(parsed.session || parsed.session_id || ''));
      return { archived: [...workspaces.archivedSessionIds] };
    }
    default:
      throw new Error(`unknown workspace_admin action: ${action}`);
  }
}
