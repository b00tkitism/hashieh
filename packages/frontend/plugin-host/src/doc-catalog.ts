import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import type { CoreDocuments } from './core-documents';
import { type DocMeta, metaReader } from './doc-metadata';
import { hasDocumentList, services } from './doc-writes';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import type { DocState, WorkspaceInfo } from './workspace';

type CatalogOptions = {
  after?: string;
  limit?: number;
  waitMs?: number;
  signal?: AbortSignal;
};
type Reason = 'loading' | 'syncing' | 'offline' | 'error';
type Page =
  | { status: 'partial'; reason: Reason }
  | {
      status: 'ready';
      source: 'local' | 'synced';
      items: DocMeta[];
      nextAfter?: string;
    };

const partial = (reason: Reason): Page => ({ status: 'partial', reason });

/** Listen only while a call is in progress. A cloud response can arrive
 * after the app has lost its inventory, switched accounts or started a new
 * local edit. Re-evaluate the state immediately before reading metadata. */
function availability(session: AccessSession, ids: string[]) {
  const { workspace, signal } = session;
  const { doc } = workspace.engine;
  const states = new Map<string, DocState>();
  const subscriptions: { unsubscribe(): void }[] = [];
  const complete = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  let inventory = !workspace.docCollection.usesWorkspaceState;
  let inventorySeen = inventory;
  const dispose = () =>
    subscriptions.splice(0).forEach(item => item.unsubscribe());
  const reason = (): Reason | undefined => {
    if (!session.core.local && globalThis.navigator?.onLine === false)
      return 'offline';
    if (!workspace.docCollection.meta || !hasDocumentList(workspace))
      return 'loading';
    for (const id of ids) {
      const state = states.get(id);
      const local = doc.localState?.(id);
      if (state?.localError || local?.localError) return 'error';
      if (!state?.loaded) return 'loading';
      if (local?.loaded === false || state.updating || local?.updating)
        return 'loading';
      if (
        !session.core.local &&
        (!state.synced ||
          state.syncing ||
          state.syncRetrying ||
          state.syncRemoved ||
          state.syncErrorMessage ||
          state.syncErrorName)
      )
        return 'syncing';
    }
    if (!inventory) return 'syncing';
    return;
  };
  const notify = () => {
    if (inventorySeen && states.size === ids.length) first.resolve();
    const blocked = reason();
    if (!blocked || blocked === 'error') complete.resolve();
  };
  try {
    if (!hasDocumentList(workspace))
      subscriptions.push(
        workspace.docCollection.slots.docListUpdated.subscribe(notify)
      );
    if (!inventory) {
      if (!doc.workspaceState$) throw unavailable();
      subscriptions.push(
        doc.workspaceState$.subscribe(state => {
          inventorySeen = true;
          inventory = !!state?.ready;
          notify();
        })
      );
    }
    if (!doc.docState$) throw unavailable();
    for (const id of ids) {
      subscriptions.push(
        doc.docState$(id).subscribe(state => {
          states.set(id, state);
          notify();
        })
      );
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    dispose,
    reason,
    async wait(ms: number) {
      if (!reason()) return;
      // Even a zero-wait cloud probe needs the worker's first answer. It
      // arrives by postMessage. Never wait for a later transition in a probe.
      const sample = ms ? complete : first;
      const timer = setTimeout(() => sample.resolve(), ms || 5000);
      try {
        await abortable(signal, sample.promise);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export async function sample(
  session: AccessSession,
  core: CoreDocuments,
  waitMs: number,
  extraTables: string[] = []
): Promise<Reason | undefined> {
  const { workspace } = session;
  const { doc } = workspace.engine;
  const ids = [...new Set([...core.catalogIds(), ...extraTables])];
  if (session.core.local && waitMs === 0 && doc.localState) {
    if (!workspace.docCollection.meta || !hasDocumentList(workspace))
      return 'loading';
    for (const id of ids) {
      const local = doc.localState(id);
      if (local.localError) return 'error';
      if (!local.loaded || local.updating) return 'loading';
    }
    return;
  }
  if (!session.core.local && globalThis.navigator?.onLine === false)
    return 'offline';
  const state = availability(session, ids);
  try {
    await state.wait(waitMs);
    return state.reason();
  } finally {
    state.dispose();
  }
}

function options(input: CatalogOptions) {
  const { limit = 50, waitMs = 5000, after } = input ?? {};
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(waitMs) ||
    waitMs < 0 ||
    waitMs > 30000 ||
    (after !== undefined && !validId(after)) ||
    (input.signal !== undefined && !(input.signal instanceof AbortSignal))
  )
    throw new PluginError(
      'invalid',
      'Expected a catalog cursor, limit of 1–100 and wait of 0–30000 ms'
    );
  return { limit, waitMs, after };
}

export function documentCatalog(context: AccessContext) {
  return async (
    ws: WorkspaceInfo,
    input: CatalogOptions = {}
  ): Promise<Page> => {
    const { after, limit, waitMs } = options(input);
    const session = openAccess(context, ws, ['notes.read'], input.signal, true);
    const { workspace, binding } = session;
    try {
      const core = services({ binding }, workspace);
      const owner = session.core.local ? '__local__' : session.account?.id;
      if (!owner || !core.personalFavorites.matches(owner)) throw denied();
      const pending = await sample(session, core, waitMs);
      session.validate();
      if (pending) return partial(pending);
      let changed = false;
      const inputs = core.catalogIds();
      const stop = core.watchCatalog(() => {
        changed = true;
      });
      try {
        let ids: string[];
        let hasMore: boolean;
        if (session.core.local) {
          ids = [...workspace.docCollection.docs.keys()]
            .filter(
              id =>
                (!after || id > after) &&
                binding.hasDocument(id) &&
                !isDenied(binding, workspace, id)
            )
            .sort();
          hasMore = ids.length > limit;
          ids = ids.slice(0, limit);
        } else {
          const account = session.account?.id;
          if (!account) throw denied();
          const page = scoped(
            session,
            await session.request(signal =>
              session.core.access.documentPage(
                account,
                { limit, ...(after ? { after } : {}) },
                signal
              )
            )
          );
          ids = page.ids;
          hasMore = page.hasMore;
          if (
            !Array.isArray(ids) ||
            ids.length > limit ||
            typeof hasMore !== 'boolean' ||
            (hasMore && ids.length !== limit) ||
            ids.some(
              (id, i) =>
                !validId(id) ||
                id === workspace.id ||
                id <= (i ? ids[i - 1] : (after ?? ''))
            )
          )
            throw unavailable();
        }
        // A live sync stream can be throttled for a second. A new
        // subscription always starts with the worker's current state.
        if (!session.core.local) {
          const latest = await sample(session, core, 0);
          session.validate();
          if (latest) return partial(latest);
        }
        session.validate();
        if (!core.personalFavorites.matches(owner)) throw denied();
        const current = core.catalogIds();
        if (
          changed ||
          inputs.length !== current.length ||
          inputs.some((id, i) => current[i] !== id)
        )
          return partial('syncing');
        const read = metaReader(workspace, core);
        const items: DocMeta[] = [];
        for (const id of ids) {
          if (isDenied(binding, workspace, id)) throw denied();
          const note = read(id);
          if (!note || note.trashed || !binding.hasDocument(id))
            return partial('syncing');
          items.push(note);
        }
        return {
          status: 'ready',
          source: session.core.local ? 'local' : 'synced',
          items,
          ...(hasMore ? { nextAfter: ids.at(-1) } : {}),
        };
      } finally {
        stop();
      }
    } catch (error) {
      session.validate();
      if (error instanceof PluginError && error.code === 'offline')
        return partial('offline');
      throw error;
    } finally {
      session.dispose();
    }
  };
}
