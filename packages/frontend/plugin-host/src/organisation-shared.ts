import type { CoreOrganisation } from './core-organisation';
import type { DataContext } from './doc-handle';
import { assertChangeable, authorize, services, whenSaved } from './doc-writes';
import { PluginError } from './errors';
import { abortable, type Disposable } from './lifetime';
import { callSignal, isDenied } from './read-permission';
import type { Workspace, WorkspaceInfo } from './workspace';

export type { CoreOrganisation };

/** The app's services behind journals, folders, people and comments. */
export function organisation(context: DataContext, workspace: Workspace) {
  const { organisation } = context.binding;
  if (!organisation) {
    throw new PluginError('unavailable', 'Notes are not ready');
  }
  return organisation(workspace);
}

/** Not in the Trash, and no note that the server refused this account. */
export function visible(
  context: DataContext,
  workspace: Workspace,
  id: string
) {
  const { binding } = context;
  return binding.hasDocument(id) && !isDenied(binding, workspace, id);
}

/**
 * Wait for work of the app. It ends with the plugin, the workspace or the
 * caller's signal, each with its own error.
 */
export async function waitFor<T>(
  context: DataContext,
  work: (signal: AbortSignal) => Promise<T>,
  external?: AbortSignal
): Promise<T> {
  const { binding, lifetime } = context;
  const { session } = binding;
  const signal = callSignal(binding, lifetime, external);
  try {
    signal.throwIfAborted();
    const result = await abortable(signal, work(signal));
    signal.throwIfAborted();
    return result;
  } catch (error) {
    external?.throwIfAborted();
    lifetime.assertActive();
    if (session.aborted) {
      throw new PluginError('closed', 'Workspace unavailable');
    }
    throw error;
  }
}

/** The services of an open workspace, once this device has read its lists. */
export async function readyOrganisation(
  context: DataContext,
  ws: WorkspaceInfo,
  external?: AbortSignal
) {
  context.check();
  const workspace = context.binding.require(ws);
  const core = organisation(context, workspace);
  await waitFor(context, signal => core.ready(signal), external);
  return { core, workspace };
}

/**
 * Change folders or collections, which belong to the workspace. `write` must
 * check what it needs and change it without waiting.
 */
export async function changeOrganisation<T>(
  context: DataContext,
  ws: WorkspaceInfo,
  write: (core: CoreOrganisation, workspace: Workspace) => T
): Promise<T> {
  assertChangeable(context, context.binding.require(ws));
  const { core, workspace } = await readyOrganisation(context, ws);
  await authorize(context, ws, 'Workspace_Properties_Update');
  const result = write(core, workspace);
  await whenSaved(
    context,
    workspace,
    core.storageIds,
    services(context, workspace).hold()
  );
  return result;
}

/**
 * Call `callback` when `read` gives something else. Several changes made
 * together give one call. It ends with the workspace.
 */
export function watchValue<T>(
  context: DataContext,
  ws: WorkspaceInfo,
  kind: string,
  subscribe: (core: CoreOrganisation, changed: () => void) => () => void,
  read: (core: CoreOrganisation, workspace: Workspace) => T,
  callback: (value: T) => void
): Disposable {
  const { binding, lifetime, check } = context;
  check();
  const workspace = binding.require(ws);
  const core = organisation(context, workspace);
  const notify = lifetime.timed(kind, callback);
  const snapshot = () => JSON.stringify(read(core, workspace)) ?? '';
  let active = true;
  let queued = false;
  let loaded = false;
  let last = '';
  const changed = () => {
    if (!active || !loaded || queued) {
      return;
    }
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!active || lifetime.disposed) {
        return;
      }
      const next = snapshot();
      if (next !== last) {
        last = next;
        notify(read(core, workspace));
      }
    });
  };
  const stops = [
    subscribe(core, changed),
    binding.accessChanged.subscribe(changed),
    binding.closed.subscribe(() => subscription.dispose()),
  ];
  const subscription = lifetime.add(() => {
    active = false;
    stops.forEach(stop => stop());
  }, kind);
  // What is not loaded yet is no change.
  waitFor(context, signal => core.ready(signal))
    .then(() => {
      if (active) {
        last = snapshot();
        loaded = true;
      }
    })
    .catch(error => {
      if (active) {
        lifetime.report(kind, error);
      }
    });
  return subscription;
}

/** What the server or the way to it said, as a code that plugins know. */
export function remoteError(error: unknown) {
  if (error instanceof PluginError) {
    return error;
  }
  const { name, message, status } = (error ?? {}) as {
    name?: unknown;
    message?: unknown;
    status?: unknown;
  };
  const text = `${String(name)} ${String(message)}`;
  const code =
    status === 401 ||
    status === 403 ||
    /denied|forbidden|unauthorized|authenticat|not_in_space/i.test(text)
      ? 'permission_denied'
      : status === 404 || /not[ _]found/i.test(text)
        ? 'not_found'
        : status === 429 || /too[ _]many/i.test(text)
          ? 'busy'
          : globalThis.navigator?.onLine === false ||
              /network|offline|failed to fetch/i.test(text)
            ? 'offline'
            : /time[ds]?[ _]?out/i.test(text)
              ? 'timeout'
              : 'unavailable';
  return new PluginError(
    code,
    typeof message === 'string' ? message : 'The server request failed',
    { cause: error }
  );
}
