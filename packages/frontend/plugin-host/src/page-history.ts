import type {
  HistoryContent,
  HistoryEntry,
  HistoryFailure,
  HistoryMode,
  HistoryReview,
} from '@affine/realtime';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { type ConfirmChange, confirmedChange, stale } from './confirmed-change';
import { PluginError } from './errors';
import {
  checkCursor,
  compareBlocks,
  snapshotBytes,
} from './history-comparison';
import type { Host } from './host';
import { abortable } from './lifetime';
import { person } from './people';
import { isDenied } from './read-permission';
import {
  checkId,
  checkReview,
  reviewedNote,
  timestamp,
  validId,
} from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const read = ['members.read', 'history.read'] as const;
type Options = { signal?: AbortSignal };
const previews = new WeakSet<Host>();

function result<T extends object>(reply: T | HistoryFailure): T {
  if (!reply || typeof reply !== 'object') throw unavailable();
  if (!('error' in reply)) return reply;
  switch (reply.error) {
    case 'stale':
      throw stale();
    case 'not_found':
      throw new PluginError('not_found', 'Revision unavailable');
    case 'limit':
      throw new PluginError('limit', 'Revision too large');
    default:
      throw unavailable();
  }
}

function pageSize(limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new PluginError('invalid', 'Expected a limit between 1 and 50');
  return limit;
}
function when(value: number) {
  if (!timestamp(value))
    throw new PluginError('invalid', 'Expected a revision timestamp');
  return value;
}
function entry(row: HistoryEntry, expected?: number) {
  if (
    !row ||
    !timestamp(row.timestamp) ||
    !timestamp(row.expiresAt) ||
    row.expiresAt <= row.timestamp ||
    (expected !== undefined && row.timestamp !== expected) ||
    typeof row.version !== 'string' ||
    !/^\d{1,10}$/.test(row.version) ||
    (row.author !== null &&
      (!validId(row.author?.id) ||
        typeof row.author.name !== 'string' ||
        row.author.name.length > 65536))
  )
    throw unavailable();
  return {
    timestamp: row.timestamp,
    expiresAt: row.expiresAt,
    author: row.author
      ? person({ id: row.author.id, name: row.author.name })
      : null,
  };
}
function same(a: HistoryEntry, b: HistoryEntry) {
  return (
    a.version === b.version &&
    a.timestamp === b.timestamp &&
    a.expiresAt === b.expiresAt &&
    a.author?.id === b.author?.id &&
    a.author?.name === b.author?.name
  );
}

export function pageHistoryAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { host } = context;
  const { binding } = host;
  function check(session: AccessSession, id: string) {
    session.validate();
    if (isDenied(binding, session.workspace, id)) throw denied();
  }
  async function inspect(
    session: AccessSession,
    id: string,
    time: number,
    mode: HistoryMode,
    original?: HistoryContent
  ) {
    check(session, id);
    const reply = await session.request(signal =>
      session.core.access.inspectHistory(id, time, mode, signal)
    );
    check(session, id);
    const data = scoped(session, result(reply));
    entry(data.selected, time);
    if (
      data.docId !== id ||
      !timestamp(data.updatedAt) ||
      typeof data.permissionGeneration !== 'string' ||
      !/^(0|[1-9]\d{0,18})$/.test(data.permissionGeneration) ||
      (mode === 'check'
        ? data.title !== null || data.snapshot !== null
        : typeof data.title !== 'string' ||
          data.title.length > 65536 ||
          !data.snapshot) ||
      (mode === 'compare' ? !data.current : data.current !== null)
    )
      throw unavailable();
    if (
      original &&
      (!same(original.selected, data.selected) ||
        original.permissionGeneration !== data.permissionGeneration)
    )
      throw stale();
    return data;
  }

  async function open(
    ws: WorkspaceInfo,
    id: string,
    time: number,
    options?: Options
  ): Promise<'closed'> {
    checkId(ws, id);
    when(time);
    if (previews.has(host))
      throw new PluginError('busy', 'Another revision is open');
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      read,
      options?.signal
        ? AbortSignal.any([options.signal, end.signal])
        : end.signal
    );
    previews.add(host);
    const { access } = session.core;
    let close: (() => void) | undefined;
    let stop: (() => void) | undefined;
    let unwatch: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const offline = () =>
      end.abort(new PluginError('offline', 'Reconnect to view history'));
    const revoke = () => end.abort(denied());
    try {
      const data = await inspect(session, id, time, 'preview');
      const { selected, title } = data;
      if (title === null) throw unavailable();
      // Keep the expiry deadline independent of slow access checks.
      const expire = () => {
        if (session.signal.aborted) return;
        const remaining = selected.expiresAt - Date.now();
        if (remaining <= 0) {
          end.abort(stale());
          return;
        }
        expiry = setTimeout(expire, Math.min(remaining, 2147483647));
      };
      expire();
      session.validate();
      const snapshot = snapshotBytes(data.snapshot);
      let checking = false;
      let again = false;
      const validate = async () => {
        if (Date.now() >= selected.expiresAt) throw stale();
        const connected = await session.request(() =>
          access.historyConnected()
        );
        if (!connected)
          throw new PluginError('offline', 'Reconnect to view history');
        await inspect(session, id, time, 'check', data);
        if (Date.now() >= selected.expiresAt) throw stale();
      };
      const refresh = () => {
        if (session.signal.aborted) return;
        if (checking) {
          again = true;
          return;
        }
        checking = true;
        clearTimeout(timer);
        validate().then(
          () => {
            if (session.signal.aborted) return;
            checking = false;
            if (again) {
              again = false;
              refresh();
              return;
            }
            timer = setTimeout(refresh, 15000);
          },
          error => end.abort(error)
        );
      };
      globalThis.addEventListener?.('offline', offline);
      stop = access.watchDocumentAccess(id, refresh, revoke, offline);
      unwatch = binding.changes.subscribe(change => {
        if (change.docId !== id) return;
        if (change.kind === 'deleted' || change.kind === 'access') revoke();
        else refresh();
      });
      // Cover access changes between reading the bytes and subscribing.
      await validate();
      check(session, id);
      const dismissed = new Promise<'closed'>((resolve, reject) => {
        close = access.openHistory(
          {
            docId: id,
            timestamp: time,
            title,
            author: selected.author?.name ?? null,
            snapshot,
          },
          status => {
            if (status === 'closed') resolve(status);
            else reject(unavailable());
          }
        );
        if (!close) reject(new PluginError('busy', 'Another revision is open'));
      });
      refresh();
      const value = await abortable(session.signal, dismissed);
      session.validate();
      return value;
    } catch (error) {
      session.validate();
      if (error instanceof PluginError) throw error;
      throw unavailable();
    } finally {
      end.abort();
      clearTimeout(timer);
      clearTimeout(expiry);
      globalThis.removeEventListener?.('offline', offline);
      unwatch?.();
      stop?.();
      session.dispose();
      previews.delete(host);
      close?.();
    }
  }

  return {
    async list(
      ws: WorkspaceInfo,
      id: string,
      options?: Options & { before?: number; limit?: number }
    ) {
      checkId(ws, id);
      const { before, limit, signal } = options ?? {};
      if (before !== undefined) when(before);
      const size = pageSize(limit);
      return readAccess(context, ws, read, signal, async session => {
        check(session, id);
        const reply = await session.request(signal =>
          session.core.access.listHistory(id, before, size, signal)
        );
        check(session, id);
        const data = scoped(session, result(reply));
        if (
          data.docId !== id ||
          typeof data.more !== 'boolean' ||
          !Array.isArray(data.items) ||
          data.items.length > size ||
          (data.more && data.items.length !== size)
        )
          throw unavailable();
        let cursor = before ?? Infinity;
        const items = data.items.map(row => {
          const item = entry(row);
          if (item.timestamp >= cursor) throw unavailable();
          cursor = item.timestamp;
          return item;
        });
        return { items, ...(data.more ? { nextBefore: cursor } : {}) };
      });
    },
    open,
    async compare(
      ws: WorkspaceInfo,
      id: string,
      time: number,
      options?: Options & { after?: string; limit?: number }
    ) {
      checkId(ws, id);
      when(time);
      const { after, limit, signal } = options ?? {};
      const size = pageSize(limit);
      checkCursor(after);
      return readAccess(context, ws, read, signal, async session => {
        const data = await inspect(session, id, time, 'compare');
        const page = await compareBlocks(data, after, size, session.signal);
        const fresh = await inspect(session, id, time, 'check', data);
        if (fresh.updatedAt !== data.updatedAt) throw stale();
        return page;
      });
    },
    async requestRestore(
      ws: WorkspaceInfo,
      id: string,
      time: number,
      options?: Options
    ) {
      checkId(ws, id);
      when(time);
      const session = openAccess(
        context,
        ws,
        [...read, 'workspace.write', 'history.restore'],
        options?.signal
      );
      const { access } = session.core;
      let note: Awaited<ReturnType<typeof reviewedNote>> | undefined;
      try {
        return await confirmedChange(context, session, confirm, async () => {
          const target = (note = await reviewedNote(context, session, id));
          if (target.doc.trashedAt !== undefined) throw stale();
          const review = async (previous?: HistoryReview) => {
            target.validate();
            const snapshot = result<{
              review: HistoryReview;
              sharedTitle: string | null;
            }>(
              await session.request(signal =>
                access.reviewHistory(id, time, signal)
              )
            );
            target.validate();
            const value = checkReview(session, target, snapshot, previous);
            entry(value.selected, time);
            if (
              typeof value.title !== 'string' ||
              value.title.length > 65536 ||
              typeof value.published !== 'boolean'
            )
              throw unavailable();
            if (
              value.selected.expiresAt <= value.reviewedAt ||
              (previous &&
                (!same(value.selected, previous.selected) ||
                  value.title !== previous.title ||
                  value.published !== previous.published))
            )
              throw stale();
            return value;
          };
          const first = structuredClone(await review());
          return {
            proposal: {
              kind: 'restore-history',
              doc: { id, title: target.doc.title },
              timestamp: time,
              author: first.selected.author,
              title: first.title,
              published: first.published,
            },
            authorize: async () => {
              await review(first);
            },
            commit: async () => {
              target.validate();
              const data = scoped(
                session,
                result(
                  await session.request(signal =>
                    access.applyHistory(first, signal)
                  )
                )
              );
              if (
                data.docId !== id ||
                data.timestamp !== time ||
                !timestamp(data.archivedAt) ||
                !timestamp(data.updatedAt) ||
                data.updatedAt <= first.revision.updatedAt
              )
                throw unavailable();
              return {
                status: 'restored' as const,
                archivedAt: data.archivedAt,
                updatedAt: data.updatedAt,
              };
            },
          };
        });
      } finally {
        note?.dispose();
        session.dispose();
      }
    },
  };
}
