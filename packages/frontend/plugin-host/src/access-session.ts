import { PluginError } from './errors';
import type { Host } from './host';
import { abortable } from './lifetime';
import type { Manifest } from './manifest';
import { remoteError } from './organisation-shared';
import type { Entry } from './plugin';
import { recordReadCode } from './record-read-access';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

type Capability = Manifest['capabilities'][number];
export type AccessContext = {
  host: Host;
  /** A host-retained, read-only binding exclusively for an approved source. */
  reviewedSource?: WorkspaceBinding;
  /** Dynamic note membership can change while a native review is open. */
  recheckScope?: (signal: AbortSignal) => Promise<void>;
  entry: Entry;
  check: (capability: Capability) => void;
};

const closed = () =>
  new PluginError('closed', 'The account or workspace changed');
export const denied = () =>
  new PluginError('permission_denied', 'Access denied');
export const unavailable = () =>
  new PluginError('unavailable', 'Access information unavailable');

/** Scope opaque edit versions to one continuous read grant and account.
 * Switching away and back without another plugin read expires old versions.
 * Share one observer for all targets until access ends. */
export function revisionScope(
  { host, entry }: AccessContext,
  grant: Capability,
  onClose?: () => void
) {
  let active: { prefix: string; owner: string; close: () => void } | undefined;
  return (session: AccessSession) => {
    session.validate();
    const owner = host.dataAccount;
    if (active && active.owner !== owner) active.close();
    if (!active) {
      const stop = new AbortController();
      const close = () => stop.abort();
      const signal = AbortSignal.any([
        host.binding.session,
        entry.lifetime.signal,
        host.grants.signal(entry, grant),
        stop.signal,
      ]);
      const dispose = session.core.access.watchAccount(close);
      if (signal.aborted) {
        dispose();
        throw closed();
      }
      active = { prefix: crypto.randomUUID() + '.', owner, close };
      signal.addEventListener(
        'abort',
        () => {
          active = undefined;
          dispose();
          onClose?.();
        },
        { once: true }
      );
    }
    return active.prefix;
  };
}

/**
 * Bind work to one installation, workspace, server, account and set of grants.
 * Each can change while a request or a confirmation is open. An account change
 * invalidates a request even when the user switches right back.
 */
export function openAccess(
  { host, entry, check, reviewedSource }: AccessContext,
  ws: WorkspaceInfo,
  required: readonly Capability[],
  external?: AbortSignal,
  allowLocal = false
) {
  required.forEach(check);
  if (!ws || typeof ws.id !== 'string' || !ws.id) {
    throw new PluginError('invalid', 'Expected a workspace');
  }
  external?.throwIfAborted();
  const binding = reviewedSource ?? host.binding;
  const workspace = binding.require(ws);
  if (workspace.openOptions?.isSharedMode) throw denied();
  const core = binding.organisation?.(workspace);
  if (!core || (core.local && !allowLocal)) throw unavailable();
  const account = core.people.me();
  if (!core.local && !account?.id) throw denied();

  const active = binding.session;
  const { lifetime } = entry;
  const end = new AbortController();
  const signal = AbortSignal.any([
    active,
    lifetime.signal,
    end.signal,
    ...required.map(name => host.grants.signal(entry, name)),
    ...(external ? [external] : []),
  ]);
  const owner = host.dataAccount;
  const validate = () => {
    lifetime.assertActive();
    if (
      active.aborted ||
      host.dataAccount !== owner ||
      core.people.me()?.id !== account?.id
    ) {
      throw closed();
    }
    signal.throwIfAborted();
    required.forEach(check);
    signal.throwIfAborted();
    if (workspace.openOptions?.isSharedMode) throw denied();
  };
  const dispose = core.access.watchAccount(() => end.abort(closed()));
  try {
    validate();
  } catch (error) {
    dispose();
    throw error;
  }

  /** No response cache or authorization fallback. Keep native errors private. */
  async function request<T>(
    run: (signal: AbortSignal) => Promise<T>,
    timeoutMs = 10_000
  ): Promise<T> {
    validate();
    if (globalThis.navigator?.onLine === false) {
      throw new PluginError('offline', 'Reconnect to check access');
    }
    const timer = new AbortController();
    const timeout = setTimeout(
      () => timer.abort(new PluginError('timeout', 'Access request timed out')),
      timeoutMs
    );
    const pending = AbortSignal.any([signal, timer.signal]);
    try {
      const result = await abortable(pending, run(pending));
      validate();
      return result;
    } catch (error) {
      validate();
      timer.signal.throwIfAborted();
      throw new PluginError(
        recordReadCode(error) ?? remoteError(error).code,
        'The server request failed'
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    binding,
    workspace,
    core,
    account,
    signal,
    request,
    validate,
    dispose,
  };
}

export type AccessSession = ReturnType<typeof openAccess>;

export async function readAccess<T>(
  context: AccessContext,
  ws: WorkspaceInfo,
  required: readonly Capability[],
  signal: AbortSignal | undefined,
  read: (session: AccessSession) => Promise<T>
): Promise<T> {
  const session = openAccess(context, ws, required, signal);
  try {
    const value = await read(session);
    session.validate();
    return value;
  } finally {
    session.dispose();
  }
}

/** Deliver invalidations only. A reconnect always means "read again". */
export function observeAccess(
  context: AccessContext,
  ws: WorkspaceInfo,
  required: readonly Capability[],
  name: string,
  callback: () => void,
  watch: (
    session: AccessSession,
    changed: () => void,
    end: () => void
  ) => () => void
) {
  if (typeof callback !== 'function')
    throw new PluginError('invalid', 'Expected a callback');
  const controller = new AbortController();
  const session = openAccess(context, ws, required, controller.signal);
  const { lifetime } = context.entry;
  const deliver = lifetime.timed(name, callback);
  let stop: (() => void) | undefined;
  let queued = false;
  let ended = false;
  let disposed = false;
  const sub = lifetime.add(() => {
    disposed = true;
    session.signal.removeEventListener('abort', sub.dispose);
    controller.abort(closed());
    session.dispose();
    stop?.();
  }, name);
  session.signal.addEventListener('abort', sub.dispose, { once: true });
  const changed = () => {
    if (disposed || queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (disposed) return;
      try {
        session.validate();
      } catch {
        sub.dispose();
        return;
      }
      try {
        deliver();
      } catch {
        // timed() reports failures.
      }
      if (ended) sub.dispose();
    });
  };
  try {
    stop = watch(session, changed, () => {
      ended = true;
      changed();
    });
    if (disposed) stop();
  } catch {
    sub.dispose();
    throw unavailable();
  }
  return sub;
}
