import { randomUUID } from 'node:crypto';

import {
  type CommitOutcome,
  edgeChangeOf,
  type RecordTransaction,
  type TransactionEdge,
} from '@affine/realtime/record-commit';
import {
  type Edge,
  edge,
  type EdgeChange,
  edgeLimit,
  matchesEdge,
  planEdges,
} from '@affine/realtime/record-edges';
import {
  type RecordResult,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import { mayEditRelation } from './record-edge-index';
import { persistEdgeRows } from './record-edges';
import {
  allowedRelationship,
  type ApprovalAuthority,
} from './record-rule-checks';
import { scopeOf } from './record-store';

type Result = Extract<CommitOutcome, { status: 'committed' }>;
type Applied = NonNullable<Result['relationships']>;
const invalid = { status: 'error', code: 'invalid' } as const;

// Reject undeclared and cross-store types before entering the write path.
// In particular, a note or block never participates in this SQL transaction.
export function checkTransactionShape(
  rights: RecordRights,
  plan: RecordTransaction,
  approval?: ApprovalAuthority
) {
  if (
    rights.access.background &&
    (plan.relationships || plan.operations.some(op => 'remove' in op))
  )
    return forbidden;
  const find = (type: string) =>
    rights.enrollment.definitions.find(d => d.type === type);
  for (const item of plan.relationships ?? []) {
    const owner = find(item.type);
    if (!owner || !find(item.from.type) || !find(item.to.type))
      return forbidden;
    if (owner.version !== item.version) return version;
    if (
      !allowedRelationship(
        rights.related(item.type),
        edgeChangeOf(item).value,
        approval
      )
    )
      return forbidden;
    const rel = owner.relationships?.find(r => r.key === item.key);
    if (
      !rel ||
      !matchesEdge(rights.identity.workspaceId, rel, edgeChangeOf(item).value)
    )
      return invalid;
    if (
      owner.scope &&
      item.from.type !== owner.type &&
      item.to.type !== owner.type
    )
      return forbidden;
  }
  return;
}

export function canWriteEdge(rights: RecordRights, item: TransactionEdge) {
  const owner = rights.related(item.type);
  const add = item.action === 'link';
  if (!mayEditRelation(owner, edgeChangeOf(item).value, item.action))
    return false;
  const rel = owner.schema.relationships?.find(r => r.key === item.key);
  if (
    !rel ||
    !matchesEdge(rights.identity.workspaceId, rel, edgeChangeOf(item).value)
  )
    return false;
  for (const end of [item.from, item.to]) {
    const target = rights.related(end.type);
    if (!target.can('view', end.id) || (add && !target.can('share', end.id)))
      return false;
  }
  if (
    add &&
    rel.cardinality === 'one-to-many' &&
    rights.related(item.from.type).excluded().length
  )
    return false;
  return true;
}

type Step = { index: number; item: TransactionEdge; change: EdgeChange };
type EdgeFailure = { index: number; error: RecordResult };
export async function stageTransactionEdges(
  tx: Transaction,
  rights: RecordRights,
  plan: RecordTransaction,
  items: Result['items'],
  approval?: ApprovalAuthority
): Promise<Applied | EdgeFailure> {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const edits = plan.relationships ?? [];
  const result: Applied = [];
  if (!edits.length) return result;
  const reject = (index: number, error: RecordResult) => ({
    index: index + plan.operations.length,
    error,
  });
  const groups = new Map<string, Step[]>();
  const targets = new Map<
    string,
    { type: string; id: string; expected: string; index: number }
  >();
  const schemaSet = new Set<string>();
  for (const [index, item] of edits.entries()) {
    if (
      !canWriteEdge(rights, item) ||
      !allowedRelationship(
        rights.related(item.type),
        edgeChangeOf(item).value,
        approval
      )
    )
      return reject(index, forbidden);
    schemaSet.add(item.type);
    for (const end of [item.from, item.to]) {
      schemaSet.add(end.type);
      // The parser binds an edited endpoint to the pre-batch revision.
      // Compare its staged revision if that write has already taken place.
      const saved = items.find(r => r?.type === end.type && r.id === end.id);
      const expected = saved?.version ?? end.expected;
      if (!expected) return reject(index, invalid);
      const key = end.type + '/' + end.id;
      const previous = targets.get(key);
      if (previous && previous.expected !== expected)
        return reject(index, stale);
      targets.set(key, { type: end.type, id: end.id, expected, index });
    }
    const group = groups.get(item.type) ?? [];
    group.push({ index, item, change: edgeChangeOf(item) });
    groups.set(item.type, group);
  }
  const schemas = await tx.$queryRaw<
    { type_id: string; definition: unknown }[]
  >`
    SELECT type_id,definition FROM extension_record_types WHERE workspace_id=${w}
       AND extension_id=${e} ORDER BY type_id FOR UPDATE`;
  for (const type of schemaSet) {
    const row = schemas.find(r => r.type_id === type);
    const parsed = recordType.safeParse(row?.definition);
    if (
      !parsed.success ||
      !sameDefinition(parsed.data, rights.related(type).schema)
    )
      return reject(
        edits.findIndex(edge =>
          [edge.type, edge.from.type, edge.to.type].includes(type)
        ),
        version
      );
  }
  const list = [...targets.values()];
  const rows = await tx.$queryRaw<
    { type_id: string; record_id: string; revision: string }[]
  >`
    SELECT type_id,record_id,revision FROM extension_records
      WHERE workspace_id=${w} AND extension_id=${e}
      AND (type_id,record_id) IN (${Prisma.join(list.map(t => Prisma.sql`(${t.type},${t.id}::uuid)`))}) FOR SHARE`;
  for (const target of list) {
    if (
      !rows.some(
        row =>
          row.type_id === target.type &&
          row.record_id === target.id &&
          row.revision === target.expected
      )
    )
      return reject(target.index, stale);
  }
  for (const [type, group] of groups) {
    const owner = rights.related(type);
    const source = owner.schema.relationships;
    const first = group[0].index;
    if (!source) return reject(first, invalid);
    const scope = scopeOf({ ...rights.identity, type });
    const raw = await tx.$queryRaw<
      unknown[]
    >`SELECT edge_id AS id,relation_id AS key,source AS "from",target AS "to"
      FROM extension_record_edges WHERE ${scope} ORDER BY edge_id ASC LIMIT ${edgeLimit + 1}`;
    if (raw.length > edgeLimit) return reject(first, limit);
    const stored: Edge[] = [];
    for (const value of raw) {
      const parsed = edge.safeParse(value);
      if (!parsed.success) return reject(first, unavailable);
      if (!source.some(rel => matchesEdge(w, rel, parsed.data)))
        return reject(first, version);
      stored.push(parsed.data);
    }
    // Detach first, so reassigning an exclusive target is one atomic edit.
    group.sort(
      (a, b) =>
        Number(a.item.action === 'link') - Number(b.item.action === 'link')
    );
    const changes = group.map(step => step.change);
    const applied = planEdges(w, source, stored, changes, randomUUID);
    if (applied.status === 'error') {
      const bad = changes.findIndex(
        (_, n) =>
          planEdges(w, source, stored, changes.slice(0, n + 1), randomUUID)
            .status === 'error'
      );
      return reject(group[Math.max(0, bad)].index, applied);
    }
    await persistEdgeRows(tx, owner, applied.edges, changes);
    group.forEach(({ index, item }, i) => {
      result[index] = { action: item.action, type, id: applied.edges[i].id };
    });
  }
  return result;
}
