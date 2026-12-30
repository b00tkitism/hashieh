import type { AccessContext, AccessSession } from './access-session';
import { denied } from './access-session';
import { PluginError } from './errors';
import { database, folderKeys, read, transact } from './local-database';

// Use only the read-only subset. The native handle is never returned, even to
// a consumer that has the general file-picker or storage grants.
export type Folder = {
  kind: 'directory';
  name: string;
  queryPermission(options: { mode: 'read' }): Promise<PermissionState>;
  values(): AsyncIterableIterator<FileSystemHandle>;
  getFileHandle(
    name: string,
    options: { create: false }
  ): Promise<FileSystemFileHandle>;
};
export type SavedFolder = { id: string; folder: Folder; scope: string };

type Picker = (options: { mode: 'read' }) => Promise<Folder>;
export function folderPicker() {
  const target = globalThis as typeof globalThis & {
    showDirectoryPicker?: Picker;
  };
  if (
    typeof target.showDirectoryPicker !== 'function' ||
    typeof indexedDB === 'undefined'
  )
    throw new PluginError(
      'unavailable',
      'This device cannot remember a folder'
    );
  return target.showDirectoryPicker.bind(target);
}

export const invalidFolder = () =>
  new PluginError('invalid', 'Expected a plain file or folder name');
export const staleFolder = () =>
  new PluginError('stale', 'Check the selected folder again');
export function safeName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= 255 &&
    name !== '.' &&
    name !== '..' &&
    !/[\\/:]|\p{Cc}|\p{Bidi_Control}|\u2028|\u2029/u.test(name)
  );
}
export function folderError(error: unknown) {
  if (error instanceof PluginError) return error;
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return denied();
  if (name === 'NotFoundError' || name === 'TypeMismatchError')
    return new PluginError(
      'not_found',
      'The selected file or folder is missing'
    );
  if (name === 'NotReadableError') return staleFolder();
  // A platform exception can contain a path. Keep it on this side of the API.
  return new PluginError(
    'unavailable',
    'The folder is unavailable on this device'
  );
}
export async function allowed(folder: Folder) {
  if (folder.kind !== 'directory' || !safeName(folder.name))
    throw invalidFolder();
  if ((await folder.queryPermission({ mode: 'read' })) !== 'granted')
    throw denied();
}

/** The local storage API only uses array keys [workspace, collection, ...].
 * A string key cannot appear in its queries, snapshots or workspace moves.
 * A full uninstall drops this database including the private handle. */
export function folderStore(
  { host, entry }: AccessContext,
  session: AccessSession,
  create: boolean
) {
  const plugin = entry.manifest.id;
  const db = database(host.dataAccount, plugin);
  const workspace = session.workspace.id;
  const generation = host.grants.folderEpoch(plugin, create);
  const key = folderKeys(generation ?? '') + workspace;
  const scope = JSON.stringify([
    entry.installation,
    entry.source.approval,
    session.account?.id,
    generation,
  ]);
  const check = () => {
    session.validate();
    if (
      host.isShared ||
      host.binding.workspace !== session.workspace ||
      generation !== host.grants.folderEpoch(plugin)
    )
      throw staleFolder();
  };
  const existing = async (store: IDBObjectStore) => {
    const value = await read<SavedFolder | undefined>(store.get(key));
    check();
    if (generation && value?.scope === scope) return value;
    return undefined;
  };
  const load = async (expected?: string) => {
    check();
    const item = generation
      ? (await transact(db, 'readonly', existing))?.value
      : undefined;
    check();
    if (expected && item?.id !== expected) throw staleFolder();
    return item;
  };
  const update = async (expected: string | undefined, next?: SavedFolder) => {
    check();
    if (!generation) throw staleFolder();
    let interrupt: (() => void) | undefined;
    try {
      const changed = await transact(
        db,
        'readwrite',
        async store => {
          const current = await existing(store);
          if (current?.id !== expected) throw staleFolder();
          check();
          if (next) await read(store.put(next, key));
          else await read(store.delete(key));
          check();
        },
        {
          strict: true,
          ready: () => !session.signal.aborted,
          started: cancel => {
            interrupt = cancel;
            session.signal.addEventListener('abort', cancel, { once: true });
          },
        }
      );
      check();
      if (!changed) throw staleFolder();
    } finally {
      if (interrupt) session.signal.removeEventListener('abort', interrupt);
    }
  };
  return { load, update, check, scope };
}
export type FolderStore = ReturnType<typeof folderStore>;
