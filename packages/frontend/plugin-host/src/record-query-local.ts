import {
  pageOffset,
  type RecordPage,
  type RecordQuery,
} from '@affine/realtime/record-query';
import {
  dataOfRecord,
  type RecordType,
  sameDefinition,
} from '@affine/realtime/records';

import { type AccessSession, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';
import { metadata } from './structured-records-local';

const broken = () =>
  new PluginError(
    'version',
    'Prepare the matching local definition before querying'
  );

export async function localPage(
  data: DataContext,
  session: AccessSession,
  spec: RecordType,
  q: RecordQuery,
  prefix: string
): Promise<RecordPage> {
  if (typeof indexedDB === 'undefined') throw unavailable();
  if (
    q.filters?.length ||
    q.search ||
    q.sort ||
    q.groupBy ||
    q.measure ||
    q.grouping ||
    q.where
  )
    throw new PluginError(
      'unavailable',
      'Advanced queries require a connected workspace'
    );
  const { workspace, validate, signal } = session;
  const scope = [workspace.id, data.id, spec.type];
  const result = await transact(
    recordDatabase,
    'readonly',
    async store => {
      await assertLocalWorkspace(store, workspace.id);
      const raw: unknown = await read(store.get(['schema', ...scope]));
      if (raw === undefined)
        throw new PluginError('not_found', 'Prepare records first');
      const { spec: stored, revision, count: total } = metadata(raw);
      if (!revision || !sameDefinition(spec, stored)) throw broken();
      const snapshot = prefix.slice(0, 36).replaceAll('-', '') + revision;
      const start = pageOffset(q, snapshot, total);
      if (start === undefined)
        throw new PluginError('stale', 'Repeat the query from the first page');
      const items: RecordPage['items'] = [];
      const request = store.openCursor(recordRange('data', ...scope, 'row'));
      let cursor = await read(request);
      if (start && cursor) {
        cursor.advance(start);
        cursor = await read(request);
      }
      const size = q.first ?? 25;
      let bytes = 0;
      while (cursor && items.length < size) {
        validate();
        const row = dataOfRecord.safeParse(cursor.value);
        if (
          !row.success ||
          !Array.isArray(cursor.key) ||
          cursor.key.at(-1) !== row.data.id ||
          row.data.type !== spec.type ||
          row.data.schemaVersion !== spec.version
        )
          throw broken();
        bytes += new TextEncoder().encode(JSON.stringify(row.data)).length;
        if (items.length && bytes > 512 * 1024) break;
        items.push(row.data);
        cursor.continue();
        cursor = await read(request);
      }
      const end = start + items.length;
      if (Boolean(cursor) !== end < total || end > total) throw broken();
      return {
        snapshot,
        total,
        items,
        ...(end < total ? { next: snapshot + '.' + end } : {}),
      };
    },
    { ready: () => !signal.aborted }
  );
  validate();
  if (!result) throw unavailable();
  return result.value;
}
