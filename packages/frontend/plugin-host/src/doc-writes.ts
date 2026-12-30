import * as Y from 'yjs';

import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { abortable, awaitTables } from './lifetime';
import { callSignal, isDenied } from './read-permission';
import type { Workspace, WorkspaceInfo } from './workspace';

// Battery saving may defer the indexing of closed notes indefinitely.
// Remember only the most recent local saves by this extension so a query
// can ask the worker to prioritize these notes, never the entire workspace.
const savedIds = new WeakMap<
  AbortSignal,
  { session: AbortSignal; ids: string[] }
>();
export function recentSaves(
  lifetime: DataContext['lifetime'],
  session: AbortSignal
) {
  const saved = savedIds.get(lifetime.signal);
  return saved?.session === session ? saved.ids : [];
}

/** How long a change may take to reach the storage of this device. */
const savingLimit = 30_000;
/** How long that may go on after the user has left the workspace. */
const leavingLimit = 5000;

export function services(
  { binding }: Pick<DataContext, 'binding'>,
  workspace: Workspace
) {
  if (!binding.documents) {
    throw new PluginError('unavailable', 'Notes are not ready');
  }
  return binding.documents(workspace);
}

// On first sign-in the worker can finish reading its empty local store
// before the remote root arrives. Creating a replacement array here would
// compete with the server's note list. Inventory workspaces use another path.
export function hasDocumentList(workspace: Workspace) {
  return (
    workspace.docCollection.usesWorkspaceState ||
    workspace.rootYDoc.getMap('meta').get('pages') instanceof Y.Array
  );
}

/** Bind a create to its original grant and workspace before any async work.
 * A first sync may fill the list even while other local tables are loading. */
export function beginCreation(
  context: DataContext,
  ws: WorkspaceInfo,
  external?: AbortSignal
) {
  const workspace = context.binding.require(ws);
  assertChangeable(context, workspace);
  const grant = context.writeGrant?.();
  const scope = callSignal(context.binding, context.lifetime, external);
  const signal = grant ? AbortSignal.any([scope, grant]) : scope;
  let cold = !hasDocumentList(workspace);
  return {
    signal,
    async authorize() {
      signal.throwIfAborted();
      if (!hasDocumentList(workspace)) {
        cold = true;
        await waitForDocumentList(context, workspace, signal);
        signal.throwIfAborted();
      }
      const mode = cold && workspace.flavour !== 'local' ? 'fresh' : undefined;
      await authorize(
        context,
        ws,
        'Workspace_CreateDoc',
        undefined,
        signal,
        mode
      );
    },
  };
}

export function waitForDocumentList(
  context: Pick<DataContext, 'binding'>,
  workspace: Workspace,
  signal: AbortSignal
) {
  if (globalThis.navigator?.onLine === false && workspace.flavour !== 'local')
    throw new PluginError('offline', 'Reconnect to load the list of notes');
  const core = services(context, workspace);
  return awaitTables(signal, pending =>
    core.listed(() => hasDocumentList(workspace), pending)
  );
}

/** The app's services, once it has read what this device knows of the notes. */
export async function readyServices(
  context: DataContext,
  ws: WorkspaceInfo,
  external?: AbortSignal
) {
  context.check();
  const { binding, lifetime } = context;
  const workspace = binding.require(ws);
  const core = services(context, workspace);
  const signal = callSignal(binding, lifetime, external);
  signal.throwIfAborted();
  await abortable(signal, core.ready(signal));
  return core;
}

export function assertChangeable(context: DataContext, workspace: Workspace) {
  context.check('workspace.write');
  if (workspace.openOptions?.isSharedMode) {
    throw new PluginError('read_only', 'A published page cannot be changed');
  }
}

/**
 * Whether the account may do this. Call it last, and act without waiting for
 * anything else.
 */
export async function authorize(
  context: DataContext,
  ws: WorkspaceInfo,
  action: string,
  id?: string,
  external?: AbortSignal,
  mode?: 'fresh'
) {
  const { binding, lifetime } = context;
  const workspace = binding.require(ws);
  assertChangeable(context, workspace);
  const signal = callSignal(binding, lifetime, external);
  signal.throwIfAborted();
  const allowed = await abortable(
    signal,
    Promise.resolve(
      binding.permission
        ? binding.permission(workspace, action, id, mode)
        : mode === 'fresh'
          ? undefined
          : binding.canWriteWorkspace
    )
  );
  signal.throwIfAborted();
  // The user can have taken the permission back meanwhile.
  assertChangeable(context, workspace);
  if (allowed === undefined) {
    throw new PluginError(
      'offline',
      'The server has not said yet whether this is allowed'
    );
  }
  const isNote = id !== undefined && id !== workspace.id;
  if (!allowed || (isNote && isDenied(binding, workspace, id))) {
    throw new PluginError(
      'permission_denied',
      action === defineProperties
        ? 'Only an owner or admin of the workspace may change its properties'
        : 'This account may not change that'
    );
  }
}

/** Which properties notes have. The app leaves that to admins as well. */
export const defineProperties = 'Workspace_Properties_Update';

/**
 * The same for what notes share, such as tags, folders and collections. The
 * server asks whether the account may change the workspace's own document.
 */
export const authorizeShared = (
  context: DataContext,
  ws: WorkspaceInfo,
  external?: AbortSignal
) =>
  authorize(
    context,
    ws,
    'Doc_Update',
    context.binding.require(ws).id,
    external
  );

/**
 * Wait until changes are stored on this device, also if the user opens another
 * workspace meanwhile. `keep` is called at the end.
 */
export async function whenSaved(
  context: DataContext,
  workspace: Workspace,
  ids: string[],
  keep = services(context, workspace).hold()
) {
  const { binding, lifetime } = context;
  const limit = new AbortController();
  const stop = () =>
    limit.abort(
      new PluginError('timeout', 'This device has not confirmed the change yet')
    );
  const timers = [setTimeout(stop, savingLimit)];
  const { session } = binding;
  const leaving = () => {
    timers.push(setTimeout(stop, leavingLimit));
  };
  session.addEventListener('abort', leaving);
  const done = services(context, workspace)
    .saved(ids, limit.signal)
    .catch(error => {
      limit.signal.throwIfAborted();
      throw error;
    })
    .finally(() => {
      timers.forEach(clearTimeout);
      session.removeEventListener('abort', leaving);
      keep();
    });
  // The work goes on without the plugin.
  done.catch(() => {});
  await abortable(lifetime.signal, done);
  if (ids.length && !session.aborted && !lifetime.disposed) {
    const unique = new Set([
      ...ids.slice(-8).reverse(),
      ...recentSaves(lifetime, session),
    ]);
    savedIds.set(lifetime.signal, { session, ids: [...unique].slice(0, 8) });
  }
}
