import { z } from 'zod';

import { page, pageOffset, pageOptions } from './record-query';
import {
  type RecordData,
  recordErrorCode,
  recordId,
  recordScope,
  type RecordType,
} from './records';

export const hierarchyDepth = 128;
export const hierarchyPosition = z
  .object({
    parent: recordId.nullable(),
    order: z
      .number()
      .finite()
      .min(Number.MIN_SAFE_INTEGER)
      .max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const hierarchyNode = hierarchyPosition.extend({
  id: recordId,
  version: recordId,
});
export type HierarchyNode = z.infer<typeof hierarchyNode>;

export function hierarchyEntry(
  spec: RecordType,
  row: RecordData
): HierarchyNode {
  const tree = spec.hierarchy;
  if (!tree || row.type !== spec.type || row.schemaVersion !== spec.version)
    throw new Error('Invalid hierarchy type');
  return hierarchyNode.parse({
    id: row.id,
    version: row.version,
    parent: row.values[tree.parent] ?? null,
    order: row.values[tree.order],
  });
}

export const hierarchyTask = z.discriminatedUnion('action', [
  pageOptions.extend({
    action: z.literal('children'),
    parent: recordId.nullable(),
  }),
  pageOptions.extend({ action: z.literal('ancestors'), id: recordId }),
]);
export const hierarchyRequest = recordScope.extend({ task: hierarchyTask });
export type HierarchyRequest = z.infer<typeof hierarchyRequest>;
export const hierarchyPage = page
  .pick({ total: true, next: true, snapshot: true })
  .extend({
    status: z.literal('page'),
    items: z.array(hierarchyNode).max(50),
  });
export const hierarchyReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    hierarchyPage,
  ]),
});
export type HierarchyReply = z.infer<typeof hierarchyReply>;

export function compareNodes(a: HierarchyNode, b: HierarchyNode) {
  return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}
export function hierarchySlice(
  task: HierarchyRequest['task'],
  entries: HierarchyNode[],
  snapshot: string
): HierarchyReply['result'] {
  const total = entries.length;
  const start = pageOffset(task, snapshot, total);
  if (start === undefined) return { status: 'error', code: 'stale' };
  const items = entries.slice(start, start + (task.first ?? 25));
  const end = start + items.length;
  return {
    status: 'page',
    items,
    total,
    snapshot,
    ...(end < total ? { next: snapshot + '.' + end } : {}),
  };
}
