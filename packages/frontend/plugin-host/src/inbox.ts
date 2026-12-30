import type { InboxCursor, InboxEntry } from '@affine/realtime';
import { count, cursor, entry, page } from '@affine/realtime/inbox';

import { scoped } from './access-control';
import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
  readAccess,
  unavailable,
} from './access-session';
import { PluginError } from './errors';
import { assertReadable } from './read-permission';
import { validId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

const read = ['inbox.read'] as const;
type Options = { signal?: AbortSignal };
type Listing = Options & {
  after?: InboxCursor;
  limit?: number;
  unreadOnly?: boolean;
};
type UnreadState =
  | { status: 'ready'; count: number }
  | { status: 'offline' | 'permission_denied' | 'unavailable' };
type Listener = (state: UnreadState) => void;

function notificationId(id: string) {
  if (!validId(id))
    throw new PluginError('invalid', 'Expected a notification ID');
}

function account(session: AccessSession) {
  if (!session.account?.id) throw denied();
  return session.account.id;
}

function missing() {
  return new PluginError('not_found', 'Notification unavailable');
}

async function unread(session: AccessSession) {
  const result = scoped(
    session,
    await session.request(signal =>
      session.core.access.unreadNotifications(account(session), signal)
    )
  );
  const value = count.safeParse(result.count);
  if (!value.success) throw unavailable();
  return value.data;
}

/** One live query per extension and workspace, regardless of listener count.
 * Do not pass app-wide counts, events or cached answers to subscribers. */
function watchInbox(context: AccessContext) {
  const {
    entry: { lifetime },
  } = context;
  const name = 'inbox.watchUnread';
  let active: ReturnType<typeof start> | undefined;
  function start(ws: WorkspaceInfo) {
    const controller = new AbortController();
    const session = openAccess(context, ws, read, controller.signal);
    const listeners = new Set<{
      notify: Listener;
      dispose: () => void;
      previous?: number | string;
    }>();
    let running = false;
    let version = 0;
    let dirty = false;
    let nextRefresh = 0;
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    let stop: (() => void) | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    function close() {
      if (controller.signal.aborted) return;
      if (active?.session === session) active = undefined;
      session.signal.removeEventListener('abort', close);
      controller.abort();
      clearTimeout(scheduled);
      clearInterval(timer);
      globalThis.removeEventListener?.('offline', invalidate);
      globalThis.removeEventListener?.('online', invalidate);
      stop?.();
      session.dispose();
      for (const listener of listeners) listener.dispose();
    }
    function publish(state: UnreadState) {
      const current = state.status === 'ready' ? state.count : state.status;
      // A callback may replace a listener. New listeners need a fresh count.
      const currentListeners = Array.from(listeners);
      for (const listener of currentListeners) {
        if (session.signal.aborted) return;
        if (!listeners.has(listener) || listener.previous === current) continue;
        listener.previous = current;
        try {
          listener.notify({ ...state });
        } catch {
          // The extension's timer reports errors. Keep other listeners live.
        }
      }
    }
    function invalidate() {
      // Only a scope or connection change invalidates a count in flight.
      version++;
      changed();
    }
    function changed() {
      if (session.signal.aborted) return;
      dirty = true;
      // Coalesce bursts. Events can concern an unrelated workspace and
      // must not continually discard this workspace's authorized result.
      if (!running && scheduled === undefined)
        scheduled = setTimeout(
          () => {
            refresh().catch(end);
          },
          Math.max(25, nextRefresh - performance.now())
        );
    }
    async function refresh() {
      scheduled = undefined;
      if (session.signal.aborted) return;
      running = true;
      dirty = false;
      nextRefresh = performance.now() + 250;
      const attempt = version;
      try {
        const value = await unread(session);
        session.validate();
        if (attempt === version) publish({ status: 'ready', count: value });
      } catch (error) {
        if (!session.signal.aborted && attempt === version) {
          const code =
            error instanceof PluginError ? error.code : 'unavailable';
          publish({
            status:
              code === 'offline' || code === 'permission_denied'
                ? code
                : 'unavailable',
          });
          if (code === 'permission_denied') close();
        }
      } finally {
        running = false;
        if (dirty) changed();
      }
    }
    function end() {
      if (session.signal.aborted) return;
      publish({ status: 'unavailable' });
      close();
    }
    try {
      session.signal.addEventListener('abort', close, { once: true });
      globalThis.addEventListener?.('offline', invalidate);
      globalThis.addEventListener?.('online', invalidate);
      // A revoked note grant or removed reply need not change the app's
      // global unread total. Periodically check for these changes as well.
      timer = setInterval(changed, 30000);
      stop = session.core.access.watchNotifications(changed, invalidate, end);
      if (session.signal.aborted) {
        stop();
        throw unavailable();
      }
    } catch {
      close();
      throw unavailable();
    }
    return {
      session,
      add(callback: Listener) {
        const notify = lifetime.timed(name, callback);
        const listener = { notify, dispose: () => sub.dispose() };
        const sub = lifetime.add(() => {
          listeners.delete(listener);
          if (!listeners.size) close();
        }, name);
        listeners.add(listener);
        changed();
        return sub;
      },
    };
  }
  return (ws: WorkspaceInfo, callback: Listener) => {
    if (typeof callback !== 'function')
      throw new PluginError('invalid', 'Expected a notification listener');
    if (!active) active = start(ws);
    active.session.validate();
    if (context.host.binding.require(ws) !== active.session.workspace)
      throw denied();
    return active.add(callback);
  };
}

export function inboxAPI(context: AccessContext) {
  const {
    host: { binding },
  } = context;
  return {
    async page(ws: WorkspaceInfo, options: Listing = {}) {
      const { limit = 25, unreadOnly = false, signal } = options;
      const parsed = cursor.optional().safeParse(options.after);
      if (
        !parsed.success ||
        typeof unreadOnly !== 'boolean' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        throw new PluginError(
          'invalid',
          'Expected an inbox cursor and a page size from 1 to 50'
        );
      const after = parsed.data;
      return readAccess(context, ws, read, signal, async session => {
        const response = scoped(
          session,
          await session.request(signal =>
            session.core.access.inboxPage(
              account(session),
              { after, limit, unreadOnly },
              signal
            )
          )
        );
        const result = page.safeParse({
          items: response.items,
          hasMore: response.hasMore,
        });
        if (!result.success) throw unavailable();
        const { items, hasMore } = result.data;
        if (items.length > limit || (hasMore && items.length !== limit))
          throw unavailable();
        const seen = new Set<string>();
        let previous = after;
        for (const item of items) {
          if (
            seen.has(item.id) ||
            (unreadOnly && item.read) ||
            ('docId' in item && item.docId === ws.id) ||
            (previous &&
              (item.createdAt > previous.createdAt ||
                (item.createdAt === previous.createdAt &&
                  item.id >= previous.id)))
          )
            throw unavailable();
          previous = { createdAt: item.createdAt, id: item.id };
          seen.add(item.id);
        }
        return { items, ...(hasMore && { nextAfter: previous }) };
      });
    },
    async unread(ws: WorkspaceInfo, options?: Options) {
      return readAccess(context, ws, read, options?.signal, unread);
    },
    watchUnread: watchInbox(context),
    async markRead(ws: WorkspaceInfo, id: string, options?: Options) {
      notificationId(id);
      return readAccess(
        context,
        ws,
        ['inbox.read', 'inbox.write'],
        options?.signal,
        async session => {
          const { changed } = scoped(
            session,
            await session.request(signal =>
              session.core.access.readNotification(account(session), id, signal)
            )
          );
          if (changed === null) throw missing();
          if (typeof changed !== 'boolean') throw unavailable();
          return { changed };
        }
      );
    },
    async open(ws: WorkspaceInfo, id: string, options?: Options) {
      notificationId(id);
      return readAccess(context, ws, read, options?.signal, async session => {
        if (!binding.waitForNavigation || !binding.openDoc) throw unavailable();
        await session.request(binding.waitForNavigation);
        const response = scoped(
          session,
          await session.request(signal =>
            session.core.access.inboxEntry(account(session), id, signal)
          )
        );
        if (response.item === null) throw missing();
        const parsed = entry.safeParse(response.item);
        if (!parsed.success || parsed.data.id !== id) throw unavailable();
        const item: InboxEntry = parsed.data;
        if (!('docId' in item))
          throw new PluginError('unavailable', 'This notification has no note');
        const { docId, mode } = item;
        if (docId === session.workspace.id || !binding.hasDocument(docId))
          throw missing();
        assertReadable(binding, session.workspace, docId);
        session.validate();
        if ('threadId' in item) {
          try {
            binding.openDoc(docId, { mode, commentId: item.threadId });
            return { kind: 'comment' as const, docId, threadId: item.threadId };
          } catch (error) {
            if (!(error instanceof PluginError && error.code === 'unavailable'))
              throw error;
            // Small screens without a native thread panel can show the note.
            session.validate();
          }
        }
        binding.openDoc(docId, {
          mode,
          blockId: item.kind === 'mention' ? item.blockId : undefined,
        });
        return { kind: 'note' as const, docId };
      });
    },
  };
}
