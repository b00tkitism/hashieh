import { PluginError } from './errors';
import type { Host } from './host';
import { Signal } from './lifetime';
import type { Entry } from './plugin';

// An extension can keep its own cache and register its own tools. Neither the
// cache handle nor an AI tool context can be given to the other participant.
// Shared grants stay required after revocation, including optional grants.
// A provider cannot shed requirements while retaining earlier results.
export type ServiceGrant = Entry['manifest']['capabilities'][number];
const privateUse = new Set(['storage', 'ai.tools']);

export type ServiceContract = { requires: readonly ServiceGrant[] };
const changes = new WeakMap<Entry, Signal<void>>();

export function serviceChanges(owner: Entry) {
  let signal = changes.get(owner);
  if (!signal) {
    signal = new Signal<void>();
    changes.set(owner, signal);
  }
  return signal;
}

export function serviceRequirements(
  owner: Entry,
  extra: readonly ServiceGrant[] = []
) {
  const { capabilities, optionalCapabilities = [] } = owner.manifest;
  const live = [...new Set([...capabilities, ...optionalCapabilities])];
  return {
    live,
    requires: [
      ...new Set([...live.filter(key => !privateUse.has(key)), ...extra]),
    ].sort(),
  };
}

function denied(provider: string) {
  return new PluginError('permission_denied', 'Service access denied', {
    provider,
  });
}

/** Check the native ceiling too. Each protected action still goes through
 * its normal host and server checks. No token or authority is delegated. */
export function authorizeService(
  host: Host,
  entry: Entry,
  owner: Entry,
  extra?: readonly ServiceGrant[]
) {
  const { live, requires } = serviceRequirements(owner, extra);
  const id = owner.manifest.id;
  const { binding, grants } = host;
  try {
    binding.policy?.assert(entry.manifest);
    binding.policy?.assert(owner.manifest);
    for (const key of live) grants.check(owner, key);
    for (const key of requires) {
      grants.check(entry, key);
    }
    // A grant name alone does not establish a common destination, credential
    // or selected set of notes. Keep those providers out of delegation.
    if (
      requires.some(
        key =>
          key === 'net' ||
          key === 'notes.scoped' ||
          key === 'workspaces.cross' ||
          key === 'records.connections'
      )
    )
      throw denied(id);
    if (
      requires.includes('workspace.write') &&
      binding.workspace &&
      (binding.workspace.openOptions?.isSharedMode ||
        !binding.canWriteWorkspace)
    ) {
      throw denied(id);
    }
  } catch {
    throw denied(id);
  }
  return { live, requires };
}

/** A lease for a single call, command or callback registration. Rechecking
 * synchronously catches a suspended renderer that missed a grant event. */
export function serviceAccess(
  host: Host,
  entry: Entry,
  owner: Entry,
  current?: () => ServiceContract | undefined
) {
  const contract = current?.();
  const extra = contract?.requires;
  const { binding, grants } = host;
  const { id } = owner.manifest;
  const { workspaceRevision, policy } = binding;
  const account = host.dataAccount;
  const { live, requires } = authorizeService(host, entry, owner, extra);
  const controller = new AbortController();
  const { signal } = controller;
  const stale = () =>
    controller.abort(
      new PluginError('stale', 'Service context changed', { provider: id })
    );
  const refuse = () => controller.abort(denied(id));
  // A new offer can shadow a legacy export. Close only calls and listeners
  // bound to the old method, even if the new offer is withdrawn immediately.
  const checkContract = () => {
    if (current?.() !== contract) {
      controller.abort(
        new PluginError('closed', 'Service contract changed', { provider: id })
      );
    }
  };
  const refresh = () => {
    checkContract();
    if (signal.aborted) return;
    if (
      account !== host.dataAccount ||
      workspaceRevision !== binding.workspaceRevision ||
      policy !== binding.policy
    ) {
      stale();
      return;
    }
    try {
      authorizeService(host, entry, owner, extra);
    } catch {
      refuse();
    }
  };
  const cleanups: (() => void)[] = [];
  const watch = (end: AbortSignal, stop: () => void) => {
    end.addEventListener('abort', stop, { once: true });
    cleanups.push(() => end.removeEventListener('abort', stop));
    if (end.aborted) stop();
  };
  const close = () => {
    for (const off of cleanups.splice(0)) off();
  };
  try {
    for (const name of live) watch(grants.signal(owner, name), refuse);
    for (const name of requires) watch(grants.signal(entry, name), refuse);
    if (policy) watch(policy.signal, stale);
    if (current) cleanups.push(serviceChanges(owner).subscribe(checkContract));
    cleanups.push(
      binding.activeChanged.subscribe(refresh),
      binding.accessChanged.subscribe(refresh),
      host.updates.subscribe(refresh)
    );
  } catch {
    close();
    throw denied(id);
  }
  return {
    signal,
    check() {
      refresh();
      signal.throwIfAborted();
    },
    close,
  };
}
