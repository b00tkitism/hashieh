import { PluginError } from './errors';
import { abortable, type Lifetime } from './lifetime';
import type {
  LocalStorage,
  Workspace,
  WorkspaceBinding,
  WorkspaceInfo,
} from './workspace';

/** A published snapshot shares a workspace ID, never its private data. */
export function requireWorkspaceData(binding: WorkspaceBinding) {
  const workspace = binding.require();
  if (workspace.openOptions?.isSharedMode) {
    throw new PluginError(
      'permission_denied',
      'Published pages cannot access private workspace data'
    );
  }
  return workspace;
}

/** How long a plugin waits for a permission, in milliseconds. */
export const patience = 5000;

/**
 * Wait a limited time for an answer from the server. Gives undefined when it
 * fails or takes too long, and rejects only when the signal aborts.
 */
export async function answered<T>(
  signal: AbortSignal,
  ask: () => Promise<T> | T
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), patience);
  });
  const answer = Promise.resolve()
    .then(() => {
      signal.throwIfAborted();
      return ask();
    })
    .catch(() => undefined);
  try {
    return await abortable(signal, Promise.race([timeout, answer]));
  } finally {
    clearTimeout(timer);
  }
}

export function callSignal(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  external?: AbortSignal
) {
  const signals = [binding.session, lifetime.signal];
  if (external) signals.push(external);
  return AbortSignal.any(signals);
}

/** Read what this device has stored, once its database is open. */
export async function whenOpen<S extends LocalStorage, T>(
  storage: S,
  read: (storage: S) => Promise<T>
) {
  await storage.connection?.waitForConnected();
  return read(storage);
}

/** Whether the server refused this note. An unknown answer is no refusal. */
export function isDenied(
  binding: WorkspaceBinding,
  workspace: Workspace,
  id: string
) {
  return binding.access?.known(workspace, id).read === 'denied';
}

export function assertReadable(
  binding: WorkspaceBinding,
  workspace: Workspace,
  id: string
) {
  if (isDenied(binding, workspace, id)) {
    throw new PluginError('permission_denied', 'No access to this document');
  }
}

async function askRead(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  workspace: WorkspaceInfo,
  id: string,
  external?: AbortSignal
) {
  const signal = callSignal(binding, lifetime, external);
  signal.throwIfAborted();
  const bound = binding.bindDocument(workspace, id, lifetime);
  if (!bound) return;
  const allowed = await answered(signal, () => {
    bound.validate();
    return binding.docReadPermission?.(bound.workspace, id);
  });
  signal.throwIfAborted();
  bound.validate();
  return { bound, allowed };
}

export async function canReadDocument(
  ...args: Parameters<typeof askRead>
): Promise<boolean> {
  return (await askRead(...args))?.allowed === true;
}

export async function documentAccess(...args: Parameters<typeof askRead>) {
  const [binding, , , id] = args;
  // One answer covers reading and writing. If none came, the last one stands.
  const answer = await askRead(...args);
  if (!answer) {
    throw new PluginError('not_found', `Unknown document ${id}`);
  }
  return (
    binding.access?.known(answer.bound.workspace, id) ?? {
      read: 'unknown' as const,
      write: 'unknown' as const,
    }
  );
}
