import { z } from 'zod';

import { scoped } from './access-control';
import { type AccessContext, denied, openAccess } from './access-session';
import { type ConfirmChange, confirmedChange } from './confirmed-change';
import {
  allowed,
  folderError,
  folderPicker,
  folderStore,
  safeName,
  type SavedFolder,
  staleFolder,
} from './directory-handles';
import { details, type FileDetails, watchDirectory } from './directory-watch';
import { parse, PluginError } from './errors';
import { abortable, bounded, invoke } from './lifetime';
import type { WorkspaceInfo } from './workspace';

const grant = 'files.directory';
const options = z
  .object({ signal: z.instanceof(AbortSignal).optional() })
  .strict();
const uuid = z.string().uuid();
const listing = options.extend({
  cursor: uuid.optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const file = z
  .object({
    name: z.string().refine(safeName),
    size: z.number().int().nonnegative().safe(),
    lastModified: z.number().int().safe(),
  })
  .strict();
type Options = z.infer<typeof options>;
type Change = 'changed' | 'closed' | 'permission_denied' | 'unavailable';
type Iterator = AsyncIterableIterator<FileSystemHandle>;
type Cursor = {
  iterator: Iterator;
  id: string;
  scope: string;
  dispose: () => void;
};
const limit = () => new PluginError('limit', 'Too many folder requests');
const closeIterator = (iterator: Iterator) => {
  iterator.return?.().catch(() => {});
};

export function directoriesAPI(
  context: AccessContext,
  confirm?: ConfirmChange
) {
  const { host, entry } = context;
  const { lifetime } = entry;
  const cursors = new Map<string, Cursor>();
  const watchers = new Map<string, () => void>();
  let work = 0;
  let selecting = false;
  function invalidate(id: string) {
    for (const cursor of cursors.values())
      if (cursor.id === id) cursor.dispose();
    watchers.get(id)?.();
  }
  function start(ws: WorkspaceInfo, raw: Options, create = false) {
    const { signal } = parse(options, raw);
    context.check(grant);
    const picker = folderPicker();
    const end = new AbortController();
    const session = openAccess(
      context,
      ws,
      [grant],
      signal ? AbortSignal.any([end.signal, signal]) : end.signal,
      true
    );
    const stop = () => {
      end.abort();
      session.dispose();
    };
    try {
      const ledger = folderStore(context, session, create);
      const verify = async () => {
        ledger.check();
        if (!session.core.local) {
          if (globalThis.navigator?.onLine === false)
            throw new PluginError(
              'offline',
              'Reconnect to check workspace access'
            );
          const { access } = scoped(
            session,
            await session.request(session.core.access.workspace)
          );
          if (
            access?.permissions?.Workspace_Read !== true ||
            access.permissions.Workspace_Sync !== true
          )
            throw denied();
        }
        ledger.check();
      };
      const requireFolder = async (id: string) => {
        const saved = await ledger.load(id);
        if (!saved) throw staleFolder();
        await allowed(saved.folder);
        // Forgetting a folder while the native permission query waits also
        // invalidates this result, including across tabs.
        await ledger.load(id);
        return saved;
      };
      ledger.check();
      return { picker, session, ledger, verify, requireFolder, stop };
    } catch (error) {
      stop();
      throw folderError(error);
    }
  }
  type Open = ReturnType<typeof start>;
  async function access<T>(
    ws: WorkspaceInfo,
    input: Options,
    fn: (scope: Open) => Promise<T>
  ) {
    if (work >= 4) throw limit();
    const scope = start(ws, input);
    const { session } = scope;
    work++;
    try {
      return await bounded(
        () =>
          abortable(
            session.signal,
            (async () => {
              await scope.verify();
              return fn(scope);
            })()
          ),
        30000
      );
    } catch (error) {
      session.validate();
      throw folderError(error);
    } finally {
      work--;
      scope.stop();
    }
  }

  async function request(ws: WorkspaceInfo, raw: Options = {}) {
    if (selecting)
      throw new PluginError('busy', 'A folder is already being selected');
    const { picker, ledger, session, verify, stop } = start(ws, raw, true);
    selecting = true;
    try {
      // The browser requires a user gesture here, before any async work.
      const picked = picker({ mode: 'read' });
      // Some platforms leave the chooser unresolved for a restricted
      // system location. Ignore late results and let the user retry.
      const selected = await bounded(
        () =>
          abortable(
            session.signal,
            picked.catch((error: unknown) => {
              if (error instanceof Error && error.name === 'AbortError')
                return null;
              throw error;
            })
          ),
        120000
      );
      if (!selected) return null;
      await verify();
      await bounded(() => allowed(selected));
      const previous = await ledger.load();
      const saved: SavedFolder = {
        id: crypto.randomUUID(),
        folder: selected,
        scope: ledger.scope,
      };
      const name = selected.name;
      const result = await confirmedChange(
        context,
        session,
        confirm,
        async () => ({
          proposal: {
            kind: 'remember-directory',
            previous: previous?.folder.name ?? null,
            name,
          },
          authorize: async () => {
            await verify();
            await bounded(() => allowed(selected));
            if (selected.name !== name) throw staleFolder();
          },
          commit: async () => {
            await ledger.update(previous?.id, saved);
            if (previous) invalidate(previous.id);
            return { id: saved.id, name };
          },
        })
      );
      return result === 'cancelled' ? null : result;
    } catch (error) {
      session.validate();
      throw folderError(error);
    } finally {
      selecting = false;
      stop();
    }
  }

  function remember(scope: Open, id: string, iterator: Iterator) {
    if (cursors.size >= 4) throw limit();
    const cursor = crypto.randomUUID();
    const account = new AbortController();
    const unbind = scope.session.core.access.watchAccount(() =>
      account.abort()
    );
    const signal = AbortSignal.any([
      account.signal,
      host.binding.session,
      lifetime.signal,
      host.grants.signal(entry, grant),
    ]);
    if (signal.aborted) {
      unbind();
      throw staleFolder();
    }
    const close = () => registration.dispose();
    const timer = setTimeout(close, 60000);
    const registration = lifetime.add(() => {
      clearTimeout(timer);
      unbind();
      signal.removeEventListener('abort', close);
      if (cursors.delete(cursor)) closeIterator(iterator);
    }, 'directory-page');
    cursors.set(cursor, {
      id,
      scope: scope.ledger.scope,
      iterator,
      dispose: close,
    });
    signal.addEventListener('abort', close, { once: true });
    return cursor;
  }
  const list = async (
    ws: WorkspaceInfo,
    rawId: string,
    raw: z.infer<typeof listing> = {}
  ) => {
    const id = parse(uuid, rawId);
    const { signal, limit: count = 50, cursor } = parse(listing, raw);
    return access(ws, { signal }, async scope => {
      const { folder } = await scope.requireFolder(id);
      let iterator: Iterator;
      if (cursor) {
        const previous = cursors.get(cursor);
        if (
          !previous ||
          previous.id !== id ||
          previous.scope !== scope.ledger.scope
        )
          throw staleFolder();
        cursors.delete(cursor);
        previous.dispose();
        iterator = previous.iterator;
      } else iterator = folder.values();
      const items: FileDetails[] = [];
      let keep = false;
      try {
        let done = false;
        for (
          let seen = 0;
          seen < Math.max(100, count * 2) && items.length < count;
          seen++
        ) {
          scope.ledger.check();
          const item = await iterator.next();
          if (item.done) {
            done = true;
            break;
          }
          if (item.value.kind !== 'file' || !safeName(item.value.name))
            continue;
          const source = await folder.getFileHandle(item.value.name, {
            create: false,
          });
          const current = await source.getFile();
          if (current.name !== item.value.name) throw staleFolder();
          items.push(details(current));
        }
        // Nothing may be published, including the cursor, before both
        // cloud authority and the device grant have been checked again.
        await scope.verify();
        await scope.requireFolder(id);
        const next = done ? undefined : remember(scope, id, iterator);
        keep = !!next;
        return { items, next };
      } finally {
        if (!keep) closeIterator(iterator);
      }
    });
  };
  const readFile = async (
    ws: WorkspaceInfo,
    rawId: string,
    expected: FileDetails,
    raw: Options = {}
  ) => {
    const id = parse(uuid, rawId);
    const { name, size, lastModified } = parse(file, expected);
    return access(ws, raw, async scope => {
      const { folder } = await scope.requireFolder(id);
      const handle = await folder.getFileHandle(name, { create: false });
      const source = await handle.getFile();
      const check = (f: File) => {
        if (
          f.name !== name ||
          f.size !== size ||
          f.lastModified !== lastModified
        )
          throw staleFolder();
        if (f.size > 32 * 1024 * 1024)
          throw new PluginError('limit', 'File exceeds 32 MiB');
      };
      check(source);
      const bytes = await source.arrayBuffer();
      check(await handle.getFile());
      await scope.verify();
      await scope.requireFolder(id);
      return new File([bytes], name, { type: source.type, lastModified });
    });
  };

  async function onDidChange(
    ws: WorkspaceInfo,
    rawId: string,
    listener: (event: Change) => void,
    raw: Options = {}
  ) {
    const id = parse(uuid, rawId);
    if (typeof listener !== 'function')
      throw new PluginError('invalid', 'Expected a folder listener');
    if (watchers.has(id))
      throw new PluginError('busy', 'Already watching this folder');
    const { session, verify, requireFolder, stop } = start(ws, raw);
    const { signal } = session;
    const deliver = lifetime.timed('directory:changed', listener);
    const close = () => registration.dispose();
    const registration = lifetime.add(() => {
      signal.removeEventListener('abort', close);
      watchers.delete(id);
      stop();
    }, 'directory-watch');
    watchers.set(id, close);
    signal.addEventListener('abort', close, { once: true });
    const notify = (event: Change) => {
      if (signal.aborted) return;
      invoke(() => {
        session.validate();
        return deliver(event);
      }, 'Folder change');
    };
    try {
      await verify();
      const { folder } = await bounded(() =>
        abortable(signal, requireFolder(id))
      );
      await watchDirectory(
        folder,
        signal,
        async () => {
          await verify();
          await bounded(() => abortable(signal, requireFolder(id)));
        },
        () => notify('changed'),
        error => {
          const code = folderError(error).code;
          notify(
            code === 'permission_denied'
              ? 'permission_denied'
              : code === 'stale' || code === 'not_found'
                ? 'closed'
                : 'unavailable'
          );
          close();
        }
      );
      return registration;
    } catch (error) {
      try {
        session.validate();
        throw folderError(error);
      } finally {
        close();
      }
    }
  }
  return {
    request,
    list,
    read: readFile,
    onDidChange,
    current: (ws: WorkspaceInfo, raw: Options = {}) =>
      access(ws, raw, async scope => {
        const saved = await scope.ledger.load();
        if (!saved) return null;
        await scope.verify();
        const permission = await saved.folder.queryPermission({ mode: 'read' });
        await scope.ledger.load(saved.id);
        if (permission !== 'granted') return { id: saved.id, permission };
        if (!safeName(saved.folder.name)) throw staleFolder();
        return { id: saved.id, name: saved.folder.name, permission };
      }),
    async forget(ws: WorkspaceInfo, rawId: string) {
      const id = parse(uuid, rawId);
      const scope = start(ws, {});
      try {
        await scope.ledger.update(id);
        invalidate(id);
      } catch (error) {
        scope.session.validate();
        throw folderError(error);
      } finally {
        scope.stop();
      }
    },
  };
}
