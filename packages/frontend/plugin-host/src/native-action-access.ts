import type {
  NativeActionClient,
  NativeActionOperation,
  NativeActionResponse,
  NativeActionSupport,
} from '../types/preload';
import { scoped } from './access-control';
import { type AccessContext, denied, openAccess } from './access-session';
import { PluginError } from './errors';
import { abortable, invoke } from './lifetime';
import type { WorkspaceInfo } from './workspace';

export const unavailable = () =>
  new PluginError('unavailable', 'This native action is unavailable');
export const stale = () =>
  new PluginError('stale', 'Review this native action again');
export const conflict = () =>
  new PluginError('conflict', 'A native action is already registered');
export const limit = () =>
  new PluginError('limit', 'The native action limit was reached');

export function disabled(): NativeActionSupport {
  return {
    tray: false,
    badge: false,
    deepLink: false,
    shortcut: false,
    sharedFile: false,
  };
}

export async function nativeSend(
  native: NativeActionClient,
  operation: NativeActionOperation,
  signal?: AbortSignal
): Promise<NativeActionResponse> {
  signal?.throwIfAborted();
  const deadline = new AbortController();
  const timeout = setTimeout(
    () => deadline.abort(),
    operation.type === 'wait' ? 30000 : 12000
  );
  const during = signal
    ? AbortSignal.any([signal, deadline.signal])
    : deadline.signal;
  try {
    const call = native.send(operation);
    // A delayed platform registration may arrive after an abort. Release
    // it by its one-use ID even if the earlier release already returned.
    if (operation.type === 'bind') {
      const { id } = operation;
      call
        .then(reply => {
          if (reply.status === 'bound' && during.aborted)
            native.send({ type: 'release', id }).catch(() => {});
        })
        .catch(() => {});
    }
    const reply = await abortable(during, call);
    if (!reply) throw unavailable();
    return reply;
  } catch {
    signal?.throwIfAborted();
    if (deadline.signal.aborted)
      throw new PluginError('timeout', 'Native action timed out');
    // Platform messages can contain private file information.
    throw unavailable();
  } finally {
    clearTimeout(timeout);
  }
}

export async function support(
  native: NativeActionClient,
  signal?: AbortSignal
) {
  const reply = await nativeSend(native, { type: 'support' }, signal);
  if (reply.status !== 'support') throw unavailable();
  const { available } = reply;
  return {
    tray: available?.tray === true,
    badge: available?.badge === true,
    deepLink: available?.deepLink === true,
    shortcut: available?.shortcut === true,
    sharedFile: available?.sharedFile === true,
  };
}

export function nativeActionScope(
  context: AccessContext,
  ws: WorkspaceInfo,
  permission: 'native.actions' | 'files.shared',
  caller?: AbortSignal,
  target?: { command: string; token: symbol }
) {
  const { host, entry } = context;
  const end = new AbortController();
  const session = openAccess(
    context,
    ws,
    [permission],
    caller ? AbortSignal.any([caller, end.signal]) : end.signal,
    true
  );
  const { core, signal } = session;
  const cleanups: Array<() => void> = [];
  const subscription = entry.lifetime.add(() => {
    signal.removeEventListener('abort', close);
    end.abort(stale());
    for (const stop of cleanups.splice(0).reverse())
      invoke(stop, 'Native action cleanup failed');
    session.dispose();
  }, 'native-action');
  function close() {
    subscription.dispose();
  }
  function track(stop: () => void) {
    if (signal.aborted) stop();
    else cleanups.push(stop);
  }
  function check() {
    session.validate();
    if (
      host.isShared ||
      host.binding.workspace !== session.workspace ||
      (target &&
        (!host.ownsCommand(entry, target.command) ||
          host.commandRegistration(target.command) !== target.token))
    )
      throw stale();
    if (!core.local && globalThis.navigator?.onLine === false)
      throw new PluginError('offline', 'Reconnect to use native actions');
  }
  async function authorize() {
    check();
    if (!core.local) {
      const { access } = scoped(
        session,
        await session.request(core.access.workspace)
      );
      if (
        access?.permissions?.Workspace_Read !== true ||
        access.permissions.Workspace_Sync !== true
      )
        throw denied();
    }
    check();
  }
  async function start() {
    check();
    if (target)
      track(
        host.commandRemoved.subscribe(command => {
          if (command === target.command) close();
        })
      );
    if (!core.local) {
      globalThis.addEventListener?.('offline', close);
      track(() => globalThis.removeEventListener?.('offline', close));
      await session.request(
        async () =>
          new Promise<void>(ready => {
            track(
              core.access.watchAccess(
                'workspace.members.changed',
                close,
                close,
                {
                  ready,
                  offline: close,
                  quotaChanged: () => {},
                }
              )
            );
          })
      );
    }
    await authorize();
  }
  signal.addEventListener('abort', close, { once: true });
  return { session, signal, close, track, check, start, authorize };
}
export type NativeActionScope = ReturnType<typeof nativeActionScope>;
