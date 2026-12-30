import { type AccessContext, denied, openAccess } from './access-session';
import { PluginError } from './errors';
import type { WorkspaceInfo } from './workspace';

const wait = 5 * 60_000;
const stale = () =>
  new PluginError('stale', 'Prepare a fresh preview of these changes');

export function openBulkScope(
  access: AccessContext,
  workspace: WorkspaceInfo,
  release: () => void,
  archive?: {
    action: 'export' | 'import' | 'edit';
    files: boolean;
    native?: boolean;
  }
) {
  return openReviewScope(
    access,
    workspace,
    release,
    archive?.action === 'export'
      ? [
          'records.read',
          'records.export',
          ...(archive.files ? ['records.files.read' as const] : []),
          ...(archive.native
            ? ['notes.read' as const, 'notes.export' as const]
            : []),
        ]
      : [
          'records.read',
          'records.write',
          ...(archive?.files ? ['records.files.write' as const] : []),
        ],
    archive?.action !== 'export'
  );
}

/** Pin the release, native session and grant epochs throughout a held preview. */
export function openReviewScope(
  access: AccessContext,
  workspace: WorkspaceInfo,
  release: () => void,
  required: Parameters<typeof openAccess>[2],
  writable: boolean
) {
  const stop = new AbortController();
  const session = openAccess(access, workspace, required, stop.signal, true);
  const { host, entry } = access;
  const {
    installation,
    source: { approval },
  } = entry;
  const watchers: (() => void)[] = [];
  let closed = false;
  let receiptOnly = false;
  let invalidated = false;
  let deadline = Infinity,
    wall = Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expire = () => stop.abort(stale());
  function check() {
    if (performance.now() >= deadline || Date.now() >= wall) expire();
    session.validate();
    const { source, manifest } = entry;
    source.checkApproval?.();
    if (
      host.entries.get(manifest.id) !== entry ||
      !source.installed ||
      !source.enabled ||
      source.revoked ||
      source.approval !== approval ||
      entry.installation !== installation ||
      host.storage.getItem('installation:' + manifest.id) !== installation ||
      (writable && session.core.local && !host.binding.canWriteWorkspace)
    )
      throw denied();
  }
  async function watch(untilReconnect = false) {
    check();
    watchers.push(
      host.updates.subscribe(() => {
        try {
          check();
        } catch {
          stop.abort(denied());
        }
      })
    );
    if (session.core.local) return;
    await session.request(
      async () =>
        new Promise<void>(ready => {
          watchers.push(
            session.core.access.watchAccess(
              required.some(key => key.startsWith('records.'))
                ? 'workspace.records.policy.changed'
                : 'workspace.members.changed',
              () => {
                if (receiptOnly) invalidated = true;
                else stop.abort(stale());
              },
              () => stop.abort(denied()),
              {
                ready,
                untilReconnect,
                offline: () =>
                  stop.abort(
                    new PluginError('offline', 'Reconnect to review changes')
                  ),
                // Uploads invalidate the workspace quota, not its membership.
                quotaChanged: () => {},
              }
            )
          );
        })
    );
    check();
  }
  return {
    session,
    check,
    watch,
    // A committed subtree move can invalidate its own subscription before
    // the server reply arrives. Only a non-projecting receipt may cross that
    // boundary, and callers must re-read it under fresh authority on notice.
    trackReceipt() {
      check();
      receiptOnly = true;
      return () => invalidated;
    },
    revoke: () => stop.abort(denied()),
    validFor(ms: number) {
      deadline = Math.min(deadline, performance.now() + ms);
      wall = Math.min(wall, Date.now() + ms);
      clearTimeout(timer);
      check();
      timer = setTimeout(expire, Math.max(0, deadline - performance.now()));
    },
    cancelWith(signal?: AbortSignal) {
      const cancel = () => stop.abort(signal?.reason);
      signal?.addEventListener('abort', cancel, { once: true });
      return () => signal?.removeEventListener('abort', cancel);
    },
    close() {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      for (const unwatch of watchers) unwatch();
      stop.abort();
      session.dispose();
      release();
    },
  };
}

export type BulkScope = ReturnType<typeof openBulkScope>;

/** Keep the same account, grant epochs and native subscriptions continuously,
 * including while the caller holds a preview or a private inverse. */
export function bulkPlans<T>(access: AccessContext) {
  const held = new Map<
    symbol,
    { batch: T; scope: BulkScope; detach: () => void; expires: number }
  >();
  let live = 0;
  function drop(key: symbol) {
    const slot = held.get(key);
    if (slot) {
      slot.detach();
      slot.scope.close();
    }
  }
  return {
    begin(workspace: WorkspaceInfo, files = false) {
      if (live >= 8)
        throw new PluginError(
          'limit',
          'Dispose a record preview before starting another'
        );
      const scope = openBulkScope(
        access,
        workspace,
        () => {
          live--;
        },
        { action: 'edit', files }
      );
      live++;
      return scope;
    },
    hold(batch: T, scope: BulkScope) {
      scope.check();
      const key = Symbol();
      const { signal } = scope.session;
      const close = () => drop(key);
      const timer = setTimeout(close, wait);
      const detach = () => {
        held.delete(key);
        clearTimeout(timer);
        signal.removeEventListener('abort', close);
      };
      signal.addEventListener('abort', close, { once: true });
      held.set(key, {
        batch,
        scope,
        detach,
        expires: performance.now() + wait,
      });
      return key;
    },
    take(key: symbol) {
      const slot = held.get(key);
      if (!slot) throw stale();
      slot.detach();
      if (performance.now() >= slot.expires) {
        slot.scope.close();
        throw stale();
      }
      return slot;
    },
    drop,
  };
}
