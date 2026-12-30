import type { AccessContext } from './access-session';
import { database, read, transact } from './local-database';
import type { Workspace } from './workspace';

const keyOf = (workspace: string, id: string) =>
  'host:storage-put:' + JSON.stringify([workspace, id]);
type Metadata = { size: number; mime: string };

/** A shared hold is an untrusted claim, not evidence that the caller supplied
 * the bytes. Keep local upload receipts outside the collections namespace.
 * Neither a download nor a retain can mint one. */
export function uploadReceipts({ host, entry, check }: AccessContext) {
  return (workspace: Workspace) => {
    const owner = host.dataAccount;
    const signal = host.binding.session;
    const id = entry.manifest.id;
    const installation = entry.installation;
    return async (key: string, value: Metadata) => {
      if (typeof indexedDB === 'undefined') return;
      const ready = () => {
        check('storage');
        return (
          !signal.aborted &&
          owner === host.dataAccount &&
          host.binding.workspace === workspace &&
          installation === entry.installation
        );
      };
      if (!ready()) return;
      await transact(
        database(owner, id),
        'readwrite',
        async store => {
          if (ready()) await read(store.put(value, keyOf(workspace.id, key)));
        },
        { ready }
      );
    };
  };
}

export async function uploadProof(
  access: AccessContext,
  workspace: string,
  keys: string[]
) {
  if (typeof indexedDB === 'undefined') return undefined;
  const db = database(access.host.dataAccount, access.entry.manifest.id);
  const receipts = await transact(db, 'readonly', async store => {
    const found = new Map<string, Metadata>();
    for (const key of keys) {
      const item = await read<Metadata | undefined>(
        store.get(keyOf(workspace, key))
      );
      if (item) found.set(key, item);
    }
    return found;
  });
  return receipts?.value;
}
