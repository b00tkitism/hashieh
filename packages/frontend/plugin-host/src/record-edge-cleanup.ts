import { type Edge, type Endpoint } from '@affine/realtime/record-edges';
import type { RecordType } from '@affine/realtime/records';

import { unavailable } from './access-session';
import { stale } from './confirmed-change';
import type { DataContext } from './doc-handle';
import { services } from './doc-writes';
import { readyMetadata } from './metadata-session';
import { isDenied } from './read-permission';
import type { BulkScope } from './record-bulk-scope';
import { edgeStorage } from './record-edges-local';

/** Local metadata includes Trash. An unavailable inventory is never evidence
 * of deletion. Check both raw membership and the complete local metadata. */
export async function planLocalCleanup(
  data: DataContext,
  active: BulkScope,
  spec: RecordType
) {
  const { session } = active;
  const { workspace, binding } = session;
  const docs = services({ binding }, workspace);
  const store = edgeStorage(data, active, spec);
  function present(endpoint: Endpoint) {
    active.check();
    if (endpoint.kind === 'record') return true;
    const { docId } = endpoint;
    const { docCollection } = workspace;
    const meta = docCollection.meta;
    if (!meta || workspace.rootYDoc._transaction) throw unavailable();
    return !!(
      meta.getDocMeta(docId) ||
      docCollection.docs.has(docId) ||
      binding.hasDocument(docId) ||
      isDenied(binding, workspace, docId)
    );
  }
  const inspect = (rows: Edge[]) =>
    rows
      .map(row => ({ row, from: present(row.from), to: present(row.to) }))
      .filter(item => !item.from || !item.to);
  const sample = async () => {
    await readyMetadata(session, docs, 5000);
    const rows = await store.list();
    await readyMetadata(session, docs, 0);
    return inspect(rows);
  };
  const planned = await sample();
  const digest = JSON.stringify(planned);
  const changes = planned.map(({ row }) => ({
    operation: 'unlink' as const,
    value: row,
  }));
  return {
    count: planned.length,
    async authorize() {
      if (JSON.stringify(await sample()) !== digest) throw stale();
    },
    async commit(dispatch: () => void) {
      const rows = await store.apply(changes, () => {
        if (JSON.stringify(inspect(planned.map(item => item.row))) !== digest)
          throw stale();
        dispatch();
      });
      return rows.length;
    },
  };
}
