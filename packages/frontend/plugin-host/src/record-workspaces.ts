import { PluginError } from './errors';
import { type Inside, read, transact } from './local-database';

// Use a separate database. A local workspace can outlive an installation,
// and converting it to a shared workspace must never upload private rows.
export const recordDatabase = 'affine-workspace-records-v1';
export const recordRange = (...prefix: string[]) =>
  IDBKeyRange.bound(prefix, [...prefix, []], false, true);

const ended = (workspace: string) => ['closed', workspace];

export async function assertLocalWorkspace(
  store: IDBObjectStore,
  workspace: string
) {
  if (await read(store.getKey(ended(workspace))))
    throw new PluginError('closed', 'The local workspace was moved or deleted');
}

/** Called inside the same writer lock as local collection conversion.
 * Leave a fence if the original can now be deleted. A stale renderer
 * cannot register a schema between the check and removal. */
export function prepareRecordMove(inside: Inside, from: string, to: string) {
  return inside(recordDatabase, async store => {
    if (await read(store.count(recordRange('schema', from))))
      throw new PluginError(
        'conflict',
        'Keep the local workspace for its private records'
      );
    const prior: unknown = await read(store.get(ended(from)));
    if (prior === false) throw new PluginError('closed', 'Workspace deleted');
    store.put(to, ended(from));
  });
}

export async function cancelRecordMove(workspace: string, destination: string) {
  if (typeof indexedDB === 'undefined') return;
  await transact(
    recordDatabase,
    'readwrite',
    async store => {
      if ((await read(store.get(ended(workspace)))) === destination)
        store.delete(ended(workspace));
    },
    { strict: true }
  );
}

export async function deleteLocalRecords(workspace: string) {
  if (typeof indexedDB === 'undefined') return;
  await transact(
    recordDatabase,
    'readwrite',
    async store => {
      store.put(false, ended(workspace));
      store.delete(recordRange('data', workspace));
      store.delete(recordRange('schema', workspace));
    },
    { strict: true }
  );
}
