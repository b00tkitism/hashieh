import { abortable } from './lifetime';
import { remoteError } from './organisation-shared';

// The native adapter and the extension host can be loaded by different
// bundles. Only translate these local cancellation reasons across them,
// never a code or message supplied by the remote endpoint.
const stale = Symbol.for('affine:plugin-host:record-access-changed');
const offline = Symbol.for('affine:plugin-host:record-access-offline');
const denied = Symbol.for('affine:plugin-host:record-access-denied');
export function recordReadCode(reason: unknown) {
  if (reason === stale) return 'stale';
  if (reason === offline) return 'offline';
  if (reason === denied) return 'permission_denied';
  return undefined;
}

type Watch = (
  topic: 'workspace.records.policy.changed',
  changed: () => void,
  end: (cause?: unknown) => void,
  connection: {
    ready: () => void;
    offline: () => void;
    quotaChanged: () => void;
  }
) => () => void;

export type RecordSave = {
  before?: () => void;
  redact: () => void;
};

/** Don't hand out a delayed read after a newer access notice arrived.
 * Share readiness among concurrent reads of this workspace and account.
 * Mutations carry committed receipts, so their replies must survive an
 * invalidation caused by their own transaction.
 */
export function recordReads(watch: Watch) {
  function observe(service: object, account: string | undefined) {
    const stop = new AbortController();
    const ready = Promise.withResolvers<void>();
    // The workspace access topic carries owner, membership and role changes.
    // Watching the member directory would also require Workspace.Users.Read.
    const release = watch(
      'workspace.records.policy.changed',
      () => stop.abort(stale),
      cause => {
        const { code } = remoteError(cause);
        stop.abort(
          code === 'permission_denied'
            ? denied
            : code === 'offline'
              ? offline
              : cause
        );
      },
      {
        ready: ready.resolve,
        offline: () => stop.abort(offline),
        quotaChanged: () => {},
      }
    );
    return {
      service,
      account,
      signal: stop.signal,
      ready: ready.promise,
      release,
      readers: 0,
    };
  }
  let active: ReturnType<typeof observe> | undefined;
  return async function protect<T>(
    service: object,
    account: string | undefined,
    signal: AbortSignal,
    send: (signal: AbortSignal) => Promise<T>,
    save?: RecordSave
  ): Promise<T> {
    signal.throwIfAborted();
    if (
      !active ||
      active.signal.aborted ||
      active.service !== service ||
      active.account !== account
    ) {
      active = observe(service, account);
    }
    const current = active;
    current.readers++;
    const pending = AbortSignal.any([signal, current.signal]);
    try {
      await abortable(pending, current.ready);
      pending.throwIfAborted();
      if (save) {
        save.before?.();
        pending.throwIfAborted();
        // Keep the operation's own lifetime once it is on the wire. An
        // access notice can withhold the projection without losing a receipt.
        const reply = await abortable(signal, send(signal));
        if (current.signal.aborted) save.redact();
        return reply;
      }
      try {
        const reply = await abortable(pending, send(pending));
        pending.throwIfAborted();
        return reply;
      } catch (error) {
        // A transport abort handler may reject synchronously, before our
        // listener. Preserve the access failure that caused the abort.
        pending.throwIfAborted();
        throw error;
      }
    } finally {
      if (--current.readers === 0) {
        if (active === current) active = undefined;
        current.release();
      }
    }
  };
}
