import type { AccessSession } from './access-session';
import { unavailable } from './access-session';
import { affineWorkspace } from './affine-workspace';
import { stale } from './confirmed-change';
import { isRefusal } from './delivery';
import { abortable } from './lifetime';
import type { DocState, WorkspaceDocument } from './workspace';

export type SyncNoteState = {
  docId: string;
  status: 'synced' | 'saving' | 'syncing' | 'waiting' | 'stalled' | 'unknown';
  problem:
    | 'quota'
    | 'storage'
    | 'permission'
    | 'removed'
    | 'size'
    | 'network'
    | 'sync'
    | null;
  lastSuccessAt: number | null;
  retry: 'local' | 'note' | null;
};
export type SyncSnapshot = {
  status: 'ready' | 'offline' | 'permission_denied' | 'unavailable';
  connection:
    | 'local'
    | 'online'
    | 'connecting'
    | 'reconnecting'
    | 'offline'
    | 'unknown';
  pending: number | null;
  stalled: number | null;
  lastSuccessAt: number | null;
  notes: readonly SyncNoteState[];
};
type RecordOfDelivery = {
  document: WeakRef<WorkspaceDocument>;
  at: number;
  clock?: number;
  settled: boolean;
};
export type DeliveryHistory = Map<string, RecordOfDelivery>;

/** No document loads. Do not retain native error text, workspace inventory,
 * peer identifiers, unsent changes or counts that include inaccessible notes. */
export function observeSync(
  session: AccessSession,
  ids: readonly string[],
  history: DeliveryHistory,
  changed: () => void,
  lost: () => void
) {
  const { workspace, core, signal } = session;
  const { engine } = affineWorkspace(workspace);
  const doc = engine.doc;
  const local = core.local;
  const documents = workspace.docCollection.docs;
  const subscriptions: { unsubscribe(): void }[] = [];
  const states = new Map<string, DocState>();
  const refusals = new Map<string, number>();
  let retrying: boolean | undefined = local ? false : undefined;
  let inventory: boolean | undefined =
    local || !engine.usesWorkspaceState ? true : undefined;
  const first = Promise.withResolvers<void>();
  let listening = false;
  function notify() {
    if (
      states.size === ids.length &&
      inventory !== undefined &&
      retrying !== undefined
    )
      first.resolve();
    if (listening) changed();
  }
  function stop() {
    listening = false;
    signal.removeEventListener('abort', stop);
    while (subscriptions.length) subscriptions.pop()?.unsubscribe();
  }
  const connection = (): SyncSnapshot['connection'] =>
    local
      ? 'local'
      : globalThis.navigator?.onLine === false
        ? 'offline'
        : retrying === true
          ? 'reconnecting'
          : inventory === false
            ? 'connecting'
            : retrying === false && inventory === true
              ? 'online'
              : 'unknown';
  function previous(id: string) {
    const value = history.get(id);
    return value && value.document.deref() === documents.get(id)
      ? value
      : undefined;
  }
  function note(id: string): SyncNoteState {
    const row: SyncNoteState = {
      docId: id,
      status: 'unknown',
      problem: null,
      retry: null,
      lastSuccessAt: previous(id)?.at ?? null,
    };
    const state = states.get(id);
    const device = doc.localState?.(id);
    const error = device?.localError ?? state?.localError;
    if (error) {
      row.status = 'stalled';
      row.problem = error.name === 'QuotaExceededError' ? 'quota' : 'storage';
      if (doc.canRetryHeldDoc?.(id)) row.retry = 'local';
    } else if (device?.updating || state?.updating) {
      row.status = 'saving';
    } else if (state && (local || !state.syncRemoved)) {
      if (!local && (state.syncRetrying || connection() === 'reconnecting')) {
        row.status = 'waiting';
        row.problem = 'network';
      } else if (!local && (state.syncErrorName || state.syncErrorMessage)) {
        row.status = 'stalled';
        if (isRefusal(state.syncErrorName)) {
          row.problem = 'permission';
          if (
            typeof engine.client?.refusedDelivery === 'function' &&
            connection() === 'online'
          )
            row.retry = 'note';
        } else
          row.problem =
            state.syncErrorName === 'DOC_UPDATE_TOO_LARGE' ? 'size' : 'sync';
      } else if (!local && state.syncing) row.status = 'syncing';
      else if (
        state.updating === false &&
        state.synced === true &&
        state.syncing === false &&
        state.syncRetrying === false &&
        (local || connection() === 'online')
      )
        row.status = 'synced';
      else if (!local && connection() === 'connecting') row.status = 'waiting';
    } else if (state?.syncRemoved) {
      row.status = 'stalled';
      row.problem = 'removed';
    }
    return row;
  }

  // A fresh start positively checks delivery too. Date.now is the device's
  // observation time, never an edit timestamp or a server commit timestamp.
  async function sample(id: string) {
    const old = previous(id);
    if (note(id).status !== 'synced') {
      if (old) old.settled = false;
      return;
    }
    const document = documents.get(id);
    if (!document || !doc.waitForSynced) return;
    const pending = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    try {
      const storage = workspace.engine.doc.storage;
      const stamp = storage.getDocTimestamp
        ? await abortable(pending, storage.getDocTimestamp(id))
        : undefined;
      const clock = stamp?.timestamp?.getTime();
      if (old?.settled && old.clock === clock) return;
      await abortable(
        pending,
        doc.waitForSynced(id, pending, { delivered: true })
      );
      if (
        pending.aborted ||
        documents.get(id) !== document ||
        note(id).status !== 'synced'
      )
        return;
      if (local && clock === undefined && !states.get(id)?.loaded) return;
      const other = previous(id);
      if (other?.settled && other.clock === clock) return;
      history.delete(id);
      history.set(id, {
        document: new WeakRef(document),
        at: Date.now(),
        clock,
        settled: true,
      });
      if (history.size > 512) {
        const oldest = history.keys().next().value;
        if (oldest !== undefined) history.delete(oldest);
      }
    } catch {
      signal.throwIfAborted();
      if (old) old.settled = false;
    }
  }

  function snapshot(): SyncSnapshot {
    const notes = ids.map(id => {
      const row = note(id);
      if (row.status === 'synced' && !previous(id)?.settled)
        row.status = 'unknown';
      return row;
    });
    const known =
      notes.length > 0 && notes.every(row => row.status !== 'unknown');
    const times = notes.flatMap(row =>
      row.lastSuccessAt === null ? [] : [row.lastSuccessAt]
    );
    return {
      status: 'ready',
      connection: connection(),
      notes,
      pending: known
        ? notes.filter(
            row => row.status !== 'synced' && row.status !== 'stalled'
          ).length
        : null,
      stalled: known
        ? notes.filter(row => row.status === 'stalled').length
        : null,
      lastSuccessAt: times.length ? Math.max(...times) : null,
    };
  }

  function subscribe() {
    signal.throwIfAborted();
    try {
      const end = { error: lost, complete: lost };
      if (!local && doc.state$)
        subscriptions.push(
          doc.state$.subscribe({
            ...end,
            next: value => {
              if (value.syncRetrying !== retrying) {
                retrying = value.syncRetrying;
                notify();
              }
            },
          })
        );
      if (inventory === undefined && doc.workspaceState$)
        subscriptions.push(
          doc.workspaceState$.subscribe({
            ...end,
            next: value => {
              const ready = value?.ready === true;
              if (ready !== inventory) {
                inventory = ready;
                notify();
              }
            },
          })
        );
      for (const id of ids) {
        signal.throwIfAborted();
        subscriptions.push(
          doc.docState$(id).subscribe({
            ...end,
            next: value => {
              const reason = value.syncErrorName;
              const prior = states.get(id);
              if (
                prior &&
                isRefusal(prior.syncErrorName) &&
                (reason !== prior.syncErrorName ||
                  value.syncRemoved ||
                  value.syncRetrying ||
                  value.updating ||
                  value.localError ||
                  value.synced)
              ) {
                refusals.set(id, (refusals.get(id) ?? 0) + 1);
              }
              states.set(id, {
                ready: value.ready,
                loaded: value.loaded,
                updating: value.updating,
                synced: value.synced,
                syncing: value.syncing,
                syncRetrying: value.syncRetrying,
                syncRemoved: value.syncRemoved,
                syncErrorMessage: value.syncErrorMessage ? 'error' : null,
                syncErrorName: reason
                  ? isRefusal(reason) || reason === 'DOC_UPDATE_TOO_LARGE'
                    ? reason
                    : 'error'
                  : null,
                localError: value.localError
                  ? {
                      name:
                        value.localError.name === 'QuotaExceededError'
                          ? 'QuotaExceededError'
                          : 'error',
                      message: '',
                    }
                  : null,
              });
              if (note(id).status !== 'synced') {
                const old = previous(id);
                if (old) old.settled = false;
              }
              notify();
            },
          })
        );
      }
      signal.throwIfAborted();
      notify();
      signal.addEventListener('abort', stop, { once: true });
    } catch {
      stop();
      session.validate();
      throw unavailable();
    }
  }
  subscribe();

  return {
    stop,
    snapshot,
    async start() {
      try {
        await abortable(
          AbortSignal.any([signal, AbortSignal.timeout(3000)]),
          first.promise
        );
      } catch {
        signal.throwIfAborted();
      }
      listening = true;
    },
    async sample() {
      await Promise.all(ids.map(sample));
    },
    async retry(id?: string) {
      const client = engine.client;
      const accountId = session.account?.id;
      if (!id) {
        const protocol2 = !!engine.usesWorkspaceState;
        if (
          local ||
          !accountId ||
          (protocol2
            ? !doc.refreshWorkspaceState
            : !client?.retryWorkspaceInventory)
        )
          throw unavailable();
        const valid = () =>
          engine.client === client &&
          engine.doc === doc &&
          !!engine.usesWorkspaceState === protocol2;
        return {
          kind: 'workspace' as const,
          valid,
          recheck: undefined,
          async dispatch() {
            if (!valid()) throw stale();
            if (protocol2) await doc.refreshWorkspaceState();
            else {
              if (!client) throw unavailable();
              await client.retryWorkspaceInventory(
                workspace.id,
                accountId,
                signal
              );
            }
          },
        };
      }
      const kind = note(id).retry;
      const error = doc.localState?.(id)?.localError;
      const refusal = states.get(id)?.syncErrorName;
      const interruption = refusals.get(id);
      if (!kind || (kind === 'local' && !error)) throw unavailable();
      const request =
        kind === 'note' && accountId && refusal
          ? { workspaceId: workspace.id, accountId, docId: id, reason: refusal }
          : undefined;
      const ticket = request
        ? await client?.refusedDelivery(request, signal)
        : undefined;
      if (kind === 'note' && !ticket) throw stale();
      const valid = () =>
        engine.client === client &&
        engine.doc === doc &&
        kind === note(id).retry &&
        (kind === 'note'
          ? interruption === refusals.get(id) &&
            refusal === states.get(id)?.syncErrorName
          : error === doc.localState(id).localError);
      return {
        kind,
        valid,
        async recheck() {
          if (!valid()) throw stale();
          if (kind === 'local') return;
          // The existing status stream is throttled. Read a fresh first value
          // after consent and the final update grant.
          const latest = Promise.withResolvers<DocState>();
          const subscription = doc.docState$(id).subscribe({
            next: latest.resolve,
            error: () => latest.reject(unavailable()),
            complete: () => latest.reject(unavailable()),
          });
          try {
            const state = await abortable(
              AbortSignal.any([signal, AbortSignal.timeout(3000)]),
              latest.promise
            );
            if (
              state.syncErrorName !== refusal ||
              state.synced ||
              state.updating ||
              state.localError ||
              state.syncRemoved ||
              state.syncRetrying
            )
              throw stale();
          } finally {
            subscription.unsubscribe();
          }
        },
        async dispatch() {
          if (!valid()) throw stale();
          if (kind === 'local') {
            if (!error || !doc.retryHeldDoc(id, error)) throw stale();
          } else {
            // The worker verifies and consumes this refusal in one turn, even
            // if two identical denials occurred inside the display throttle.
            if (
              !request ||
              !ticket ||
              (await client?.refusedDelivery(
                { ...request, ticket },
                signal
              )) !== ticket
            )
              throw stale();
          }
        },
      };
    },
  };
}
