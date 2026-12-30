import {
  hierarchyDepth,
  hierarchyEntry,
  type HierarchyNode,
  hierarchyNode,
} from '@affine/realtime/record-hierarchy';
import type {
  RecordData,
  RecordResult,
  RecordType,
} from '@affine/realtime/records';

import { PluginError } from './errors';
import { read } from './local-database';
import { recordRange } from './record-workspaces';
export const mismatch = () =>
  new PluginError(
    'version',
    'Prepare the matching hierarchy before traversing'
  );
const limit = { status: 'error', code: 'limit' } as const;

export async function hierarchyEntries(
  store: IDBObjectStore,
  base: string[],
  count: number
) {
  const values: unknown[] = await read(
    store.getAll(recordRange(...base, 'tree'), 10001)
  );
  if (values.length !== count || values.length > 10000) throw mismatch();
  const result = new Map<string, HierarchyNode>();
  for (const raw of values) {
    const value = hierarchyNode.safeParse(raw);
    if (!value.success || result.has(value.data.id)) throw mismatch();
    result.set(value.data.id, value.data);
  }
  return result;
}

/** Validate the candidate without updating either index on a preview. */
export async function inspectLocalHierarchy(
  store: IDBObjectStore,
  base: string[],
  count: number,
  spec: RecordType,
  row: RecordData,
  before?: RecordData
): Promise<RecordResult | undefined> {
  const tree = spec.hierarchy;
  if (!tree) return;
  const { parent } = hierarchyEntry(spec, row);
  if (!parent || parent === before?.values[tree.parent]) return;
  const nodes = before ? await hierarchyEntries(store, base, count) : undefined;
  const visited = new Set<string>();
  let id: string | null = parent;
  while (id) {
    if (id === row.id)
      return {
        status: 'invalid',
        issues: [{ field: tree.parent, code: 'cycle' }],
      };
    if (visited.has(id)) throw mismatch();
    visited.add(id);
    if (visited.size > hierarchyDepth) return limit;
    const value: unknown = nodes
      ? nodes.get(id)
      : await read(store.get([...base, 'tree', id]));
    const parsed = hierarchyNode.safeParse(value);
    if (!parsed.success || parsed.data.id !== id) throw mismatch();
    id = parsed.data.parent;
  }
  if (!nodes) return;
  const children = new Map<string, string[]>();
  for (const node of nodes.values()) {
    if (!node.parent) continue;
    const list = children.get(node.parent) ?? [];
    list.push(node.id);
    children.set(node.parent, list);
  }
  const queue = [{ id: row.id, depth: visited.size }];
  for (const item of queue) {
    if (item.depth > hierarchyDepth) return limit;
    if (visited.has(item.id)) throw mismatch();
    visited.add(item.id);
    for (const child of children.get(item.id) ?? [])
      queue.push({ id: child, depth: item.depth + 1 });
  }
  return;
}
