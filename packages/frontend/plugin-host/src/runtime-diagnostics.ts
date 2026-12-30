import { z } from 'zod';

import type { AccessContext } from './access-session';
import { parse, PluginError } from './errors';
import { abortable, bounded, type Lifetime } from './lifetime';
import type { Options } from './plugin';
import { installRuntimeCounters } from './runtime-diagnostics-counters';
import {
  collectionUsage,
  deviceUsage,
  missingUsage,
  type RuntimeStorageUsage,
} from './runtime-diagnostics-storage';
import type { syncDiagnosticsAPI } from './sync-diagnostics';
import type { SyncSnapshot } from './sync-diagnostics-native';

type SyncRead = ReturnType<typeof syncDiagnosticsAPI>['status'];
type RuntimeFeature =
  | 'desktop-backups'
  | 'system-shortcuts'
  | 'native-actions'
  | 'mobile-actions'
  | 'local-collections';
type RuntimeStatus = SyncSnapshot['connection'] | 'denied' | 'unavailable';
type RuntimeRecovery =
  | 'refresh'
  | 'permissions'
  | 'reconnect'
  | 'tasks'
  | 'event-help'
  | 'storage-help'
  | 'desktop'
  | 'mobile'
  | 'native';
type RuntimeOptions = { signal?: AbortSignal };
const input = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
export type RuntimeReport = {
  platform: Options['platform'];
  device: 'online' | 'offline' | 'unknown';
  workspace: RuntimeStatus;
  queued: number;
  running: number;
  stalled: number;
  scheduledRetries: number;
  retriesWaiting: number;
  droppedEvents: number;
  deviceStorage: RuntimeStorageUsage;
  localCollections: RuntimeStorageUsage;
  unsupported: RuntimeFeature[];
  recovery: RuntimeRecovery[];
};

type RuntimeMonitor = {
  runtime: (options?: RuntimeOptions) => Promise<RuntimeReport>;
  watch: (invalidate: () => void) => () => void;
};
const monitors = new WeakMap<Lifetime, RuntimeMonitor>();
export const monitorFor = (lifetime: Lifetime) => monitors.get(lifetime);

function features({ host }: AccessContext) {
  const services: RuntimeFeature[] = [
    'desktop-backups',
    'system-shortcuts',
    'native-actions',
    'mobile-actions',
    'local-collections',
  ];
  const { missing } = host.featureCompatibility(services);
  // A desktop build can be compatible before its workspace adapter is mounted.
  return services.filter(
    service =>
      missing.includes(service) ||
      (service === 'desktop-backups' && !host.binding.desktopBackups)
  );
}

function guidance(report: Omit<RuntimeReport, 'recovery'>) {
  const result = new Set<RuntimeRecovery>();
  if (
    report.device === 'offline' ||
    ['offline', 'reconnecting'].includes(report.workspace)
  )
    result.add('reconnect');
  if (report.workspace === 'unknown' || report.workspace === 'unavailable')
    result.add('refresh');
  if (report.workspace === 'denied') result.add('permissions');
  if (report.stalled || report.queued || report.retriesWaiting)
    result.add('tasks');
  if (report.droppedEvents) result.add('event-help');
  for (const { status } of [report.deviceStorage, report.localCollections]) {
    if (status === 'denied') result.add('permissions');
    else if (status !== 'ready') result.add('storage-help');
  }
  for (const feature of report.unsupported) {
    switch (feature) {
      case 'desktop-backups':
      case 'system-shortcuts':
        result.add('desktop');
        break;
      case 'native-actions':
        result.add('native');
        break;
      case 'mobile-actions':
        result.add('mobile');
        break;
      case 'local-collections':
        result.add('storage-help');
        break;
    }
  }
  return [...result];
}

async function connection(
  status: SyncRead,
  id: string,
  signal: AbortSignal
): Promise<RuntimeStatus> {
  try {
    // No document sample, note identifiers, server text or other account data.
    const state = await bounded(() =>
      abortable(signal, status({ id }, { signal }))
    );
    if (state.status === 'ready') return state.connection;
    return state.status === 'permission_denied' ? 'denied' : state.status;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof PluginError) {
      if (error.code === 'permission_denied') return 'denied';
      if (error.code === 'offline') return 'offline';
    }
    return 'unavailable';
  }
}

// The public API and the host panel use the same permission checks. Capture
// the read functions themselves, never a later property on a plugin object.
export function runtimeDiagnosticsAPI(
  context: AccessContext,
  options: Options,
  check: () => void,
  entries: () => unknown,
  status: SyncRead
) {
  const { host, entry } = context;
  const { lifetime } = entry;
  const { binding, grants } = host;
  const counters = installRuntimeCounters(
    lifetime,
    () => host.dataAccount,
    () => binding.session
  );
  let busy = false;

  function watch(invalidate: () => void) {
    const source = binding.workspace;
    const session = binding.session;
    const stop = grants.watch(entry, invalidate);
    lifetime.signal.addEventListener('abort', invalidate, { once: true });
    session.addEventListener('abort', invalidate, { once: true });
    let off: (() => void) | undefined;
    try {
      const org =
        source &&
        !host.isShared &&
        (grants.has(entry, 'storage') || grants.has(entry, 'sync.read')) &&
        binding.organisation?.(source);
      if (org && !org.local && org.people.me()?.id)
        off = org.access.watchAccount(invalidate);
    } catch {
      invalidate();
    }
    return () => {
      stop();
      off?.();
      lifetime.signal.removeEventListener('abort', invalidate);
      session.removeEventListener('abort', invalidate);
    };
  }

  async function runtime(raw: RuntimeOptions = {}): Promise<RuntimeReport> {
    const { signal: external } = parse(input, raw);
    external?.throwIfAborted();
    check();
    if (busy) throw new PluginError('busy', 'Runtime check in progress');
    const cancel = new AbortController();
    const signal = AbortSignal.any(
      external ? [external, cancel.signal] : [cancel.signal]
    );
    const current = binding.workspace;
    const owner = host.dataAccount;
    const outdated = () => new PluginError('closed', 'Runtime access changed');
    const stop = watch(() => cancel.abort(outdated()));
    busy = true;
    try {
      signal.throwIfAborted();
      const unsupported = features(context);
      const storage = !host.isShared && grants.has(entry, 'storage');
      const sync = !host.isShared && grants.has(entry, 'sync.read');
      let localCollections = missingUsage(!storage);
      if (storage && current && !unsupported.includes('local-collections')) {
        const scan = new AbortController();
        const reading = AbortSignal.any([signal, scan.signal]);
        try {
          localCollections = await bounded(
            () =>
              abortable(
                reading,
                collectionUsage(entry.manifest.id, owner, current.id, reading)
              ),
            2_000
          );
        } catch {
          signal.throwIfAborted();
        } finally {
          scan.abort();
        }
      }
      const workspace = !sync
        ? 'denied'
        : current
          ? await connection(status, current.id, signal)
          : 'unavailable';
      signal.throwIfAborted();
      check();
      if (
        host.dataAccount !== owner ||
        binding.workspace !== current ||
        (storage && (host.isShared || !grants.has(entry, 'storage'))) ||
        (sync && (host.isShared || !grants.has(entry, 'sync.read')))
      )
        throw outdated();
      const { queued, running, stalled } = entry.tasks.stats();
      const { retries, dropped, waiting } = counters();
      const network = globalThis.navigator?.onLine;
      const result: Omit<RuntimeReport, 'recovery'> = {
        platform: options.platform,
        device:
          typeof network === 'boolean'
            ? network
              ? 'online'
              : 'offline'
            : 'unknown',
        workspace,
        queued,
        running,
        stalled,
        scheduledRetries: retries,
        retriesWaiting: waiting,
        droppedEvents: dropped,
        deviceStorage: storage ? deviceUsage(entries) : missingUsage(true),
        localCollections,
        unsupported,
      };
      signal.throwIfAborted();
      return { ...result, recovery: guidance(result) };
    } finally {
      busy = false;
      stop();
      cancel.abort();
    }
  }
  monitors.set(lifetime, { runtime, watch });
  lifetime.signal.addEventListener('abort', () => monitors.delete(lifetime), {
    once: true,
  });
  return { runtime };
}
