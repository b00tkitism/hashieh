import { z } from 'zod';

import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  revisionScope,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { parse, PluginError } from './errors';
import { abortable, bounded, invoke } from './lifetime';
import { available, checkedRows, editable } from './page-actions-access';
import { checkId } from './reviewed-note';
import {
  type DeliveryHistory,
  observeSync,
  type SyncSnapshot,
} from './sync-diagnostics-native';
import type { WorkspaceInfo } from './workspace';

const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const query = options
  .extend({ docIds: z.array(z.string()).max(32).optional() })
  .strict();
const target = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('workspace') }).strict(),
  z.object({ kind: z.literal('note'), docId: z.string() }).strict(),
]);
type Query = { docIds?: readonly string[]; signal?: AbortSignal };
type Retry = z.infer<typeof target>;
type Listener = (snapshot: SyncSnapshot) => void;
const offline = () =>
  new PluginError('offline', 'Reconnect to check synchronization');
const tooMany = () => new PluginError('limit', 'Too many sync requests');

function inputs(ws: WorkspaceInfo, input: Query) {
  if (Array.isArray(input?.docIds) && input.docIds.length > 32)
    throw new PluginError('invalid', 'Too many note IDs');
  const { docIds: ids = [], signal } = parse(query, input);
  for (const id of ids) checkId(ws, id);
  if (new Set(ids).size !== ids.length)
    throw new PluginError('invalid', 'Duplicate note');
  return { ids, signal };
}
function hidden(error: unknown): SyncSnapshot {
  const code = error instanceof PluginError ? error.code : undefined;
  const status =
    code === 'offline' || code === 'permission_denied' ? code : 'unavailable';
  return {
    status,
    connection: status === 'offline' ? 'offline' : 'unknown',
    pending: null,
    stalled: null,
    lastSuccessAt: null,
    notes: [],
  };
}
function sessionFor(
  context: AccessContext,
  ws: WorkspaceInfo,
  ids: string[],
  signal: AbortSignal,
  retry = false
) {
  const needs: Parameters<typeof openAccess>[2][number][] = ['sync.read'];
  if (ids.length) needs.push('notes.read');
  if (retry) {
    needs.push('sync.retry');
    if (ids.length) needs.push('workspace.write');
  }
  return openAccess(context, ws, needs, signal, true);
}

/** Subscribe only after authorizing the exact IDs. Keep access watches for
 * the operation, and verify again before delivery, consent and dispatch. */
async function inspect(
  context: AccessContext,
  session: AccessSession,
  ids: string[],
  controller: AbortController,
  history: DeliveryHistory,
  changed: () => void,
  write = false
) {
  const { workspace, signal } = session;
  const check = () => {
    session.validate();
    if (!session.core.local && globalThis.navigator?.onLine === false)
      throw offline();
    if (
      ids.some(
        id => !available(context, id) || (write && !editable(context, id))
      )
    )
      throw denied();
  };
  check();
  const refresh = await checkedRows(
    context,
    workspace.id,
    ids,
    signal,
    disconnected => controller.abort(disconnected ? offline() : denied()),
    ids.length ? (write ? 'write' : 'read') : 'sync',
    () => {}
  );
  check();
  const native = observeSync(session, ids, history, changed, () =>
    controller.abort(unavailable())
  );
  await native.start();
  async function authorize() {
    check();
    await refresh();
    check();
  }
  return {
    native,
    authorize,
    async read() {
      check();
      await native.sample();
      await authorize();
      return native.snapshot();
    },
  };
}

export function syncDiagnosticsAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { host, entry } = context;
  const { lifetime } = entry;
  const scope = revisionScope(context, 'sync.read', () => history.clear());
  let owner: string | undefined;
  let previous: AbortSignal | undefined;
  let history: DeliveryHistory = new Map();
  function journal(session: AccessSession, ids: string[]) {
    if (!ids.length) return new Map() as DeliveryHistory;
    const generation = scope(session);
    const notes = host.grants.signal(entry, 'notes.read');
    if (generation !== owner || notes !== previous) {
      owner = generation;
      previous = notes;
      history = new Map();
    }
    return history;
  }
  let reads = 0;
  let subscriptions = 0;
  async function status(
    ws: WorkspaceInfo,
    input: Query = {}
  ): Promise<SyncSnapshot> {
    const { ids, signal } = inputs(ws, input);
    if (reads >= 8) throw tooMany();
    const controller = new AbortController();
    const session = sessionFor(
      context,
      ws,
      ids,
      signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    );
    reads++;
    try {
      const probe = await inspect(
        context,
        session,
        ids,
        controller,
        journal(session, ids),
        () => {}
      );
      const result = await probe.read();
      session.validate();
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      const reason = controller.signal.reason ?? error;
      if (reason instanceof PluginError && reason.code === 'offline')
        return hidden(reason);
      if (reason instanceof PluginError) throw reason;
      throw unavailable();
    } finally {
      reads--;
      controller.abort();
      session.dispose();
    }
  }

  function watch(ws: WorkspaceInfo, input: Query, callback: Listener) {
    if (typeof callback !== 'function')
      throw new PluginError('invalid', 'Expected a sync listener');
    const { ids, signal } = inputs(ws, input);
    if (subscriptions >= 8) throw tooMany();
    const close = new AbortController();
    const outer = sessionFor(
      context,
      ws,
      ids,
      signal ? AbortSignal.any([signal, close.signal]) : close.signal
    );
    const current = { id: outer.workspace.id };
    const notify = lifetime.timed('event:sync', callback);
    let last: string | undefined;
    let active: AbortController | undefined;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let waiting = false;
    const publish = (snapshot: SyncSnapshot) => {
      if (outer.signal.aborted) return;
      const key = JSON.stringify(snapshot);
      if (last === key) return;
      last = key;
      invoke(() => notify(snapshot), 'Sync listener failed');
    };
    const connect = () => {
      if (outer.signal.aborted) return;
      clearTimeout(scheduled);
      waiting = false;
      const run = new AbortController();
      active = run;
      const live = AbortSignal.any([run.signal, outer.signal]);
      let session: AccessSession | undefined;
      let probe: Awaited<ReturnType<typeof inspect>> | undefined;
      let sampling = false;
      let dirty = false;
      function lost() {
        session?.dispose();
        if (outer.signal.aborted || run !== active) return;
        active = undefined;
        clearTimeout(scheduled);
        waiting = true;
        publish(hidden(live.reason));
        if (!outer.signal.aborted) scheduled = setTimeout(connect, 10000);
      }
      live.addEventListener('abort', lost, { once: true });
      const schedule = () => {
        if (live.aborted) return;
        dirty = true;
        if (!sampling && !scheduled)
          scheduled = setTimeout(() => void tick(), 500);
      };
      async function tick() {
        scheduled = undefined;
        if (live.aborted) return;
        sampling = true;
        dirty = false;
        try {
          if (!session) {
            session = sessionFor(context, current, ids, live);
            probe = await inspect(
              context,
              session,
              ids,
              run,
              journal(session, ids),
              schedule
            );
          }
          if (!probe) throw unavailable();
          const result = await probe.read();
          session.validate();
          if (!live.aborted) publish(result);
        } catch (error) {
          run.abort(error);
        } finally {
          sampling = false;
          if (dirty) schedule();
        }
      }
      tick().catch(() => run.abort(unavailable()));
    };
    const reconnect = () => {
      if (waiting) connect();
    };
    const disconnect = () => active?.abort(offline());
    subscriptions++;
    const sub = lifetime.add(() => {
      subscriptions--;
      outer.signal.removeEventListener('abort', sub.dispose);
      close.abort();
      clearTimeout(scheduled);
      outer.dispose();
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', reconnect);
        window.removeEventListener('offline', disconnect);
      }
    }, 'sync.watch');
    outer.signal.addEventListener('abort', sub.dispose, { once: true });
    if (!outer.core.local && typeof window !== 'undefined') {
      window.addEventListener('online', reconnect);
      window.addEventListener('offline', disconnect);
    }
    connect();
    return sub;
  }

  async function requestRetry(
    ws: WorkspaceInfo,
    raw: Retry,
    input: z.infer<typeof options> = {}
  ): Promise<'requested' | 'cancelled'> {
    const request = parse(target, raw);
    const { signal } = parse(options, input);
    const ids = request.kind === 'note' ? [request.docId] : [];
    for (const id of ids) checkId(ws, id);
    const stop = new AbortController();
    const session = sessionFor(
      context,
      ws,
      ids,
      signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
      true
    );
    const { workspace } = session;
    const id = ids[0];
    const { docCollection } = workspace;
    try {
      return await confirmedChange<'requested'>(
        context,
        session,
        confirm,
        async () => {
          const live = await inspect(
            context,
            session,
            ids,
            stop,
            journal(session, ids),
            () => {},
            !!id
          );
          await live.authorize();
          const retry = await bounded(() =>
            abortable(session.signal, live.native.retry(id))
          );
          const document = id ? docCollection.docs.get(id) : undefined;
          const title = id
            ? (docCollection.meta?.getDocMeta(id)?.title ?? '')
            : '';
          const validate = () => {
            session.validate();
            if (!session.core.local && globalThis.navigator?.onLine === false)
              throw offline();
            if (id && (!available(context, id) || !editable(context, id)))
              throw denied();
            if (
              !retry.valid() ||
              (id &&
                (!document ||
                  docCollection.docs.get(id) !== document ||
                  (docCollection.meta?.getDocMeta(id)?.title ?? '') !== title))
            )
              throw stale();
          };
          validate();
          return {
            proposal: {
              kind: 'sync-retry',
              target: retry.kind,
              ...(id && { note: { id, name: title } }),
            },
            async authorize() {
              await live.authorize();
              await retry.recheck?.();
              validate();
            },
            async commit() {
              validate();
              await bounded(() => abortable(session.signal, retry.dispatch()));
              return 'requested';
            },
          };
        }
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      stop.abort();
      session.dispose();
    }
  }
  return { status, watch, requestRetry };
}
