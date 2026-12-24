import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { callSignal, isDenied } from './read-permission';
import type { Workspace, WorkspaceInfo } from './workspace';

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
  external?: AbortSignal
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
        ? binding.permission(workspace, action, id)
        : binding.canWriteWorkspace
    )
  );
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
}
