import { z } from 'zod';

import {
  recordErrorCode,
  recordId,
  recordKey,
  recordReview,
  recordScope,
  type Relationship,
} from './records';

export const edgeLimit = 128;
export const edgeDocumentLimit = 16;
export const edgeId = z
  .string()
  .regex(/^[A-Za-z0-9._~-]{1,512}$/)
  .refine(id => id !== '.' && id !== '..');
export const endpoint = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('record'), type: recordKey, id: recordId })
    .strict(),
  z.object({ kind: z.literal('note'), docId: edgeId }).strict(),
  z
    .object({ kind: z.literal('block'), docId: edgeId, blockId: edgeId })
    .strict(),
]);
export type Endpoint = z.infer<typeof endpoint>;

export const edgeDraft = z
  .object({ key: recordKey, from: endpoint, to: endpoint })
  .strict();
export const edge = edgeDraft.extend({ id: recordId });
export type Edge = z.infer<typeof edge>;
export type EdgeDraft = z.infer<typeof edgeDraft>;
export const selection = z
  .object({ key: recordKey, side: z.enum(['from', 'to']), endpoint })
  .strict();
export type Selection = z.infer<typeof selection>;

export function endKey(value: Endpoint) {
  switch (value.kind) {
    case 'record':
      return 'record/' + value.type + '/' + value.id;
    case 'note':
      return 'note/' + value.docId;
    case 'block':
      return 'block/' + value.docId + '/' + value.blockId;
  }
}
export function fits(
  workspaceId: string,
  relation: Relationship,
  side: 'from' | 'to',
  value: Endpoint
) {
  return (
    relation[side] === value.kind &&
    (value.kind === 'record'
      ? (side === 'from' ? relation.fromType : relation.toType) === value.type
      : workspaceId !== value.docId)
  );
}
export function matchesEdge(
  workspaceId: string,
  relation: Relationship,
  input: EdgeDraft
) {
  return (
    input.key === relation.key &&
    fits(workspaceId, relation, 'from', input.from) &&
    fits(workspaceId, relation, 'to', input.to) &&
    endKey(input.from) !== endKey(input.to)
  );
}

export const edgeChange = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('link'), value: edgeDraft }).strict(),
  z.object({ operation: z.literal('unlink'), value: edge }).strict(),
]);
export type EdgeChange = z.infer<typeof edgeChange>;
const batch = z.array(edgeChange).min(1).max(16);
export const edgeTask = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), selector: selection }).strict(),
  z.object({ action: z.literal('export') }).strict(),
  z.object({ action: z.literal('planCleanup') }).strict(),
  z.object({ action: z.literal('plan'), changes: batch }).strict(),
]);
export const edgeRequest = recordScope.extend({ task: edgeTask });
export type EdgeRequest = z.infer<typeof edgeRequest>;
export const edgeApply = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('commit'), changes: batch }).strict(),
    z.object({ action: z.literal('cleanup') }).strict(),
  ]),
  review: recordReview,
});
export type EdgeApply = z.infer<typeof edgeApply>;
export const edgeReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('cleaned'),
        count: z.number().int().min(0).max(edgeLimit),
      })
      .strict(),
    z
      .object({
        status: z.literal('cleanupReview'),
        count: z.number().int().positive().max(edgeLimit),
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
      })
      .strict(),
    z
      .object({
        status: z.literal('edges'),
        edges: z.array(edge).max(edgeLimit),
      })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        validFor: z.number().int().min(0).max(120000),
      })
      .strict(),
    z
      .object({
        status: z.literal('applied'),
        edges: z.array(edge).min(1).max(16),
      })
      .strict(),
  ]),
});
export type EdgeReply = z.infer<typeof edgeReply>;

// Shared by the server's locked mutation and the local IndexedDB writer.
// The identifier of an unlinked edge is never reused by a later link.
export function planEdges(
  workspaceId: string,
  relations: Relationship[],
  current: Edge[],
  changes: EdgeChange[],
  allocate: () => string
) {
  const next = current.slice();
  const affected: Edge[] = [];
  const seen = new Set<string>();
  for (const item of changes) {
    const value = item.value;
    const relation = relations.find(r => r.key === value.key);
    if (!relation || !matchesEdge(workspaceId, relation, value))
      return { status: 'error', code: 'invalid' } as const;
    const from = endKey(value.from),
      to = endKey(value.to);
    const key = JSON.stringify([value.key, from, to]);
    if (seen.has(key)) return { status: 'error', code: 'invalid' } as const;
    seen.add(key);
    const match = next.find(
      row =>
        row.key === value.key &&
        endKey(row.from) === from &&
        endKey(row.to) === to
    );
    if (item.operation === 'unlink') {
      if (!match || match.id !== item.value.id)
        return { status: 'error', code: 'stale' } as const;
      next.splice(next.indexOf(match), 1);
      affected.push(match);
    } else {
      if (
        match ||
        (relation.cardinality === 'one-to-many' &&
          next.some(row => row.key === value.key && endKey(row.to) === to))
      )
        return { status: 'error', code: 'conflict' } as const;
      if (next.length >= edgeLimit)
        return { status: 'error', code: 'limit' } as const;
      const created = { ...item.value, id: allocate() };
      next.push(created);
      affected.push(created);
    }
  }
  const docs = new Set<string>();
  for (const row of next) {
    for (const item of [row.from, row.to])
      if (item.kind !== 'record') docs.add(item.docId);
  }
  if (docs.size > edgeDocumentLimit)
    return { status: 'error', code: 'limit' } as const;
  return { status: 'applied' as const, edges: affected };
}
