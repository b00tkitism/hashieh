import {
  type Edge,
  edge,
  type EdgeChange,
  edgeLimit,
  endKey,
  type Endpoint,
  matchesEdge,
  planEdges,
  type Selection,
} from '@affine/realtime/record-edges';
import { type RecordType, sameDefinition } from '@affine/realtime/records';

import { denied, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import type { BulkScope } from './record-bulk-scope';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';
import { metadata } from './structured-records-local';

const mismatch = () =>
  new PluginError('version', 'Prepare the matching relationship types');

export function edgeStorage(
  data: DataContext,
  active: BulkScope,
  spec: RecordType
) {
  const { workspace, signal } = active.session;
  const root = [workspace.id, data.id];
  const base = ['data', ...root, spec.type, 'edges'];
  const relations = spec.relationships ?? [];
  async function run(
    wanted: Endpoint[],
    changes?: EdgeChange[],
    commit?: () => void
  ) {
    if (typeof indexedDB === 'undefined') throw unavailable();
    const result = await transact(
      recordDatabase,
      commit ? 'readwrite' : 'readonly',
      async store => {
        await assertLocalWorkspace(store, workspace.id);
        const types = new Set([spec.type]);
        for (const entry of relations) {
          if (entry.fromType) types.add(entry.fromType);
          if (entry.toType) types.add(entry.toType);
        }
        for (const type of types) {
          active.check();
          const raw: unknown = await read(store.get(['schema', ...root, type]));
          const current = data.contributions?.recordTypes.get(type);
          if (!raw || !current || !sameDefinition(current, metadata(raw).spec))
            throw mismatch();
        }
        const raw: unknown[] = await read(
          store.getAll(recordRange(...base), edgeLimit + 1)
        );
        if (raw.length > edgeLimit) throw mismatch();
        const rows: Edge[] = [];
        for (const item of raw) {
          const parsed = edge.safeParse(item);
          if (!parsed.success) throw mismatch();
          const value = parsed.data;
          const relation = relations.find(r => r.key === value.key);
          if (!relation || !matchesEdge(workspace.id, relation, value))
            throw mismatch();
          rows.push(value);
        }
        // Record deletion checks the inverse index in this same database.
        for (const value of wanted) {
          if (value.kind !== 'record') continue;
          if (
            !(await read(
              store.getKey(['data', ...root, value.type, 'row', value.id])
            ))
          )
            throw new PluginError(
              'not_found',
              'Relationship endpoint unavailable'
            );
        }
        active.check();
        if (!changes) return rows;
        if (!data.binding.canWriteWorkspace) throw denied();
        const plan = planEdges(workspace.id, relations, rows, changes, () =>
          crypto.randomUUID()
        );
        if (plan.status === 'error')
          throw new PluginError(
            plan.code,
            'Check relationship endpoints and cardinality'
          );
        if (!commit) return plan.edges;
        commit();
        for (const [index, row] of plan.edges.entries()) {
          const add = changes[index].operation === 'link';
          if (add) store.add(row, [...base, row.id]);
          else store.delete([...base, row.id]);
          for (const target of [row.from, row.to]) {
            if (target.kind !== 'record') continue;
            const key = [
              'data',
              ...root,
              target.type,
              'edges-at',
              target.id,
              spec.type,
              row.id,
            ];
            if (add) store.add(true, key);
            else store.delete(key);
          }
        }
        return plan.edges;
      },
      { ready: () => !signal.aborted, strict: !!commit }
    );
    active.check();
    if (!result) throw unavailable();
    return result.value;
  }
  return {
    async list(selector?: Selection) {
      const rows = await run(selector ? [selector.endpoint] : []);
      if (!selector) return rows;
      return rows.filter(
        row =>
          row.key === selector.key &&
          endKey(row[selector.side]) === endKey(selector.endpoint)
      );
    },
    apply: (changes: EdgeChange[], commit?: () => void) =>
      run(
        changes.flatMap(c => [c.value.from, c.value.to]),
        changes,
        commit
      ),
  };
}
