import type { RecordData, RecordType } from '@affine/realtime/records';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { openReviewScope } from './record-bulk-scope';
import { identity } from './record-enrollment';
import {
  pageSlot,
  protectedPages,
  seal,
  unseal,
} from './record-offline-storage';
import type { WorkspaceInfo } from './workspace';

const grants = ['records.read', 'records.offline'] as const;
type Page = {
  items: RecordData[];
  validFor: number;
  authorize(): Promise<void>;
};
type Load = (session: AccessSession) => Promise<Page>;
type Slot = Awaited<ReturnType<typeof pageSlot>>;
type Lease = ReturnType<Slot['restore']>;
const stale = () =>
  new PluginError('stale', 'Reconnect to load a fresh record page');

export function offlineRecords(
  access: AccessContext,
  revision: (session: AccessSession) => string,
  confirm?: ConfirmChange
) {
  const { host, entry } = access;
  const retained = new Map<string, () => void>();
  let live = 0;
  // Only an embedded native deployment can start without resolving an
  // online catalog or authenticating the web page's server session.
  const supportsRestart = (session: AccessSession) =>
    !!entry.source.deployment &&
    host.featureCompatibility(['record-persistent-cache']).supported &&
    host.dataAccount === session.account?.id &&
    host.binding.policy?.supportsOfflineStart === true;
  async function localLogin(session: AccessSession) {
    if (!supportsRestart(session)) return;
    const origin = session.core.access.serverOrigin();
    const probe = host.recordSession;
    if (!origin?.startsWith('https://') || !probe) return;
    const stamp = await abortable(
      session.signal,
      probe({ origin }).catch(() => null)
    );
    session.validate();
    if (
      stamp &&
      typeof stamp.binding === 'string' &&
      /^[a-f0-9]{64}$/.test(stamp.binding) &&
      Number.isSafeInteger(stamp.until) &&
      stamp.until > Date.now() &&
      session.core.access.serverOrigin() === origin
    )
      return stamp;
    return;
  }
  function binding(session: AccessSession, spec: RecordType) {
    const origin = session.core.access.serverOrigin();
    if (
      !origin ||
      host.storage.getItem('installation:' + entry.manifest.id) !==
        entry.installation
    )
      throw unavailable();
    const principal = identity(access, session);
    return {
      origin,
      id: principal.extensionId,
      release: principal.packageDigest,
      key: JSON.stringify([
        principal,
        host.dataAccount,
        origin,
        session.workspace.flavour,
        entry.installation,
        !!entry.source.deployment,
        spec.type,
        spec.version,
      ]),
    };
  }
  async function cacheSupport(workspace: WorkspaceInfo) {
    const session = openAccess(access, workspace, grants, undefined, true);
    try {
      if (session.core.local || !globalThis.crypto?.subtle)
        return 'unavailable' as const;
      const supported =
        (await localLogin(session)) && (await protectedPages(host.storage));
      identity(access, session);
      return supported && supportsRestart(session)
        ? ('persistent' as const)
        : ('session' as const);
    } finally {
      session.dispose();
    }
  }
  async function forget(
    workspace: WorkspaceInfo,
    spec: RecordType,
    signal?: AbortSignal
  ) {
    const session = openAccess(access, workspace, grants, signal);
    try {
      if (!globalThis.crypto?.subtle) throw unavailable();
      const { id, key, release } = binding(session, spec);
      const slot = await pageSlot(host.storage, id, key, release);
      if (binding(session, spec).key !== key) throw denied();
      await slot.forget();
      retained.get(key)?.();
      session.validate();
    } finally {
      session.dispose();
    }
  }
  async function open(
    workspace: WorkspaceInfo,
    spec: RecordType,
    signal: AbortSignal | undefined,
    load?: Load,
    persist?: { fields: string[] }
  ) {
    signal?.throwIfAborted();
    if (live >= 4)
      throw new PluginError(
        'limit',
        'Dispose a cached page before opening another'
      );
    const scope = openReviewScope(access, workspace, () => {}, grants, false);
    live++;
    const { session } = scope;
    const cancel = scope.cancelWith(signal);
    let sealed: Awaited<ReturnType<typeof seal>> | undefined;
    let saved: Lease | undefined;
    let unsubscribe: (() => void) | undefined;
    let name: string | undefined;
    let closed = false;
    let detached = false;
    // A caller may put away its handle while the authorization remains
    // stored. Keep the online invalidation listener until expiry or unload.
    const dispose = () => {
      if (closed) return;
      closed = true;
      live--;
      if (sealed) new Uint8Array(sealed.ciphertext).fill(0);
      sealed = undefined;
      cancel();
      if (!saved) detach();
    };
    const detach = () => {
      if (detached) return;
      detached = true;
      if (name && retained.get(name) === detach) retained.delete(name);
      globalThis.removeEventListener?.('online', invalidate);
      globalThis.removeEventListener?.('pagehide', detach);
      session.signal.removeEventListener('abort', invalidate);
      unsubscribe?.();
      dispose();
      scope.close();
    };
    const invalidate = () => {
      saved?.forget();
      detach();
    };
    try {
      if (session.core.local || !globalThis.crypto?.subtle) throw unavailable();
      const restoring = !load;
      const persistent = !!persist || restoring;
      const login = persistent ? await localLogin(session) : undefined;
      if (persistent && (!login || !(await protectedPages(host.storage))))
        throw unavailable();
      scope.check();
      if (load) await scope.watch(true);
      else if (globalThis.navigator?.onLine !== false) throw stale();
      const target = persistent ? binding(session, spec) : undefined;
      name = target?.key;
      session.signal.addEventListener('abort', invalidate, { once: true });
      globalThis.addEventListener?.('online', invalidate, { once: true });
      globalThis.addEventListener?.('pagehide', detach, { once: true });
      // Charge connection, review and storage time to the same lease.
      const wall = Date.now();
      const elapsed = performance.now();
      let expiresAt = Infinity;
      const checkScope = () => {
        if (
          detached ||
          Date.now() < wall ||
          performance.now() < elapsed ||
          Date.now() >= expiresAt ||
          performance.now() - elapsed >= expiresAt - wall ||
          (restoring && globalThis.navigator?.onLine !== false)
        )
          throw stale();
        scope.check();
        if (target) {
          if (
            !supportsRestart(session) ||
            binding(session, spec).key !== target.key
          )
            throw denied();
        } else identity(access, session);
      };
      const checkLogin = async () => {
        if (!login) return;
        const current = await localLogin(session);
        if (
          !current ||
          current.binding !== login.binding ||
          current.until < expiresAt
        ) {
          if (saved) invalidate();
          throw stale();
        }
        checkScope();
      };
      const slot =
        target &&
        (await pageSlot(
          host.storage,
          target.id,
          target.key,
          target.release,
          login?.binding
        ));
      checkScope();
      let count: number;
      if (load) {
        const page = await load(session);
        count = page.items.length;
        expiresAt = Math.min(wall + page.validFor, login?.until ?? Infinity);
        checkScope();
        if (persist && slot && target) {
          const result = await confirmedChange(
            access,
            session,
            confirm,
            async () => ({
              proposal: {
                kind: 'record-persist',
                type: spec.type,
                fields: persist.fields,
                count,
                expiresAt,
                origin: target.origin,
              },
              authorize: async () => {
                checkScope();
                await page.authorize();
                await checkLogin();
              },
              commit: () => slot.save(page.items, wall, expiresAt, checkScope),
            })
          );
          if (result === 'cancelled') throw denied();
          saved = result;
        } else sealed = await seal(page.items);
      } else {
        if (!slot) throw unavailable();
        saved = slot.restore(checkScope);
        ({ count, expiresAt } = saved);
        // Authenticate the count and expiry before exposing either.
        await checkLogin();
        await saved.read();
        unsubscribe = host.updates.subscribe(() => {
          try {
            checkScope();
          } catch {
            invalidate();
          }
        });
      }
      const check = () => {
        if (closed) throw stale();
        try {
          checkScope();
          saved?.check();
        } catch (error) {
          invalidate();
          throw error;
        }
      };
      check();
      if (name && saved) {
        retained.get(name)?.();
        retained.set(name, detach);
      }
      scope.validFor(
        Math.min(
          expiresAt - Date.now(),
          expiresAt - wall - (performance.now() - elapsed)
        )
      );
      return Object.freeze({
        get count() {
          check();
          return count;
        },
        persistent,
        expiresAt,
        dispose,
        async read() {
          check();
          if (saved) await checkLogin();
          const items = saved
            ? await saved.read()
            : sealed
              ? await unseal(sealed, check)
              : undefined;
          check();
          if (!items) throw unavailable();
          // Only the durable policy and row revisions cross a restart. Attach
          // this activation's opaque prefix for a separately authorized draft.
          const prefix = revision(session);
          return items.map(row => ({ ...row, version: prefix + row.version }));
        },
      });
    } catch (error) {
      invalidate();
      throw error;
    }
  }
  return { open, forget, cacheSupport };
}
