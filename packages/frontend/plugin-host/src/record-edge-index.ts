import { read } from './local-database';
import { recordRange } from './record-workspaces';

export async function hasLocalEdges(
  store: IDBObjectStore,
  base: string[],
  id: string
) {
  return !!(await read(store.getKey(recordRange(...base, 'edges-at', id))));
}
