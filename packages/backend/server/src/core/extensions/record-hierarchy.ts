import { createHash } from 'node:crypto';

import {
  compareNodes,
  hierarchyDepth,
  type HierarchyNode,
  hierarchyNode,
  type HierarchyReply,
  type HierarchyRequest,
  hierarchyRequest,
  hierarchySlice,
} from '@affine/realtime/record-hierarchy';
import { quotaMax } from '@affine/realtime/record-quota';
import {
  type RecordData,
  type RecordResult,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RealtimeRegistry } from '../realtime/registry';
import { ExtensionAuthority, identityOf, type Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  unavailable,
  version,
} from './permissions';
import { scopeOf } from './record-store';

type Result = HierarchyReply['result'];
const missing = { status: 'error', code: 'not_found' } as const;
const invalid = { status: 'error', code: 'invalid' } as const;

function scope(rights: RecordRights) {
  return scopeOf({ ...rights.identity, type: rights.schema.type });
}

function projection(parent: string, order: string) {
  return Prisma.sql`record_id AS id,revision AS version,
    fields->>${parent}::text AS parent,
    (fields->>${order}::text)::double precision AS "order"`;
}

// UNION visits an existing node at most once even if the stored chain is
// malformed. The type lock protects the chain through the calling write.
async function path(tx: Transaction, rights: RecordRights, id: string) {
  const tree = rights.schema.hierarchy;
  if (!tree) return invalid;
  const fields = projection(tree.parent, tree.order);
  const target = scope(rights);
  const rows = await tx.$queryRaw<HierarchyNode[]>`
    WITH RECURSIVE chain(id,version,parent,"order") AS (
      SELECT ${fields} FROM extension_records
       WHERE ${target} AND record_id=${id}::uuid
      UNION
      SELECT ${fields} FROM extension_records JOIN chain c
        ON record_id=c.parent::uuid WHERE ${target}
    ) SELECT * FROM chain LIMIT ${hierarchyDepth + 2}`;
  if (!rows.length) return missing;
  if (rows.length > hierarchyDepth + 1) return limit;
  const byId = new Map(rows.map(row => [row.id, hierarchyNode.parse(row)]));
  const result: HierarchyNode[] = [];
  let key: string | null = id;
  while (key) {
    const row: HierarchyNode | undefined = byId.get(key);
    if (!row) return unavailable;
    if (!rights.can('view', key) || !rights.can('view', key, tree.parent))
      return forbidden;
    result.push(row);
    byId.delete(key);
    key = row.parent;
  }
  return result;
}

export async function inspectHierarchy(
  tx: Transaction,
  rights: RecordRights,
  row: RecordData,
  before?: RecordData
): Promise<RecordResult | undefined> {
  const tree = rights.schema.hierarchy;
  if (!tree) return;
  const destination = row.values[tree.parent];
  if (
    typeof destination !== 'string' ||
    destination === before?.values[tree.parent]
  )
    return;
  // Subtree height includes every descendant. A depth-limit response must
  // not reveal the existence of an otherwise hidden parent relationship.
  // Inherited moves already check every descendant in RecordRights.proposed.
  if (
    before &&
    !rights.schema.scope?.inherit &&
    (!rights.can('view', undefined, tree.parent) ||
      rights.excluded('view', tree.parent).length)
  )
    return forbidden;
  const ancestors = await path(tx, rights, destination);
  if (!Array.isArray(ancestors)) return ancestors;
  if (ancestors.some(item => item.id === row.id))
    return {
      status: 'invalid',
      issues: [{ field: tree.parent, code: 'cycle' }],
    };
  if (ancestors.length > hierarchyDepth) return limit;
  if (!before) return;
  // A move can push the deepest existing descendant over the same cap.
  // Descend via the inverse reference index only as far as necessary.
  const allowed = hierarchyDepth - ancestors.length;
  const [cut] = await tx.$queryRaw<{ depth: number }[]>`
    WITH RECURSIVE branch(id,depth) AS (
      SELECT ${row.id}::uuid,0
      UNION ALL
      SELECT r.record_id,b.depth+1 FROM extension_record_references r
      JOIN branch b ON b.id=r.target_id
      WHERE ${scope(rights)} AND r.target_type=${row.type}
      AND r.field_id=${tree.parent} AND b.depth<=${allowed}
    ) SELECT depth FROM branch WHERE depth>${allowed} LIMIT 1`;
  return cut ? limit : undefined;
}

async function traverse(
  tx: Transaction,
  rights: RecordRights,
  task: HierarchyRequest['task']
): Promise<Result> {
  const tree = rights.schema.hierarchy;
  if (!tree) return invalid;
  if (
    !rights.can('view', undefined, tree.parent) ||
    !rights.can('view', undefined, tree.order)
  )
    return forbidden;
  const target = scope(rights);
  const [meta] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${target} FOR SHARE`;
  if (!meta) return missing;
  const live = recordType.safeParse(meta.definition);
  if (!live.success || !sameDefinition(live.data, rights.schema))
    return version;
  const anchor = task.action === 'ancestors' ? task.id : task.parent;
  if (anchor && !rights.can('view', anchor)) return forbidden;
  let nodes: HierarchyNode[];
  if (task.action === 'ancestors') {
    const chain = await path(tx, rights, task.id);
    if (!Array.isArray(chain)) return chain;
    nodes = chain.slice(1);
    if (nodes.some(node => !rights.can('view', node.id, tree.order)))
      return forbidden;
  } else {
    const { parent } = task;
    if (parent) {
      const [exists] = await tx.$queryRaw<{ id: string }[]>`
        SELECT record_id AS id FROM extension_records
         WHERE ${target} AND record_id=${parent}::uuid`;
      if (!exists) return missing;
    }
    const selected = parent
      ? Prisma.sql`record_id IN (
      SELECT record_id FROM extension_record_references
      WHERE ${target} AND target_type=${rights.schema.type}
        AND target_id=${parent}::uuid AND field_id=${tree.parent}
    )`
      : Prisma.sql`fields->>${tree.parent}::text IS NULL`;
    const rows = await tx.$queryRaw<HierarchyNode[]>`
      SELECT ${projection(tree.parent, tree.order)} FROM extension_records
       WHERE ${target} AND ${selected} LIMIT ${quotaMax.rows + 1}`;
    if (rows.length > quotaMax.rows) return limit;
    nodes = [];
    for (const row of rows) {
      if (
        !rights.can('view', row.id) ||
        !rights.can('view', row.id, tree.parent) ||
        !rights.can('view', row.id, tree.order)
      )
        continue;
      if (row.parent !== parent) return unavailable;
      nodes.push(hierarchyNode.parse(row));
    }
    nodes.sort(compareNodes);
  }
  const stamp = createHash('sha256')
    .update(
      JSON.stringify([
        rights.identity,
        rights.enrollment.policyVersion,
        String(rights.access.generation),
        rights.schema.type,
        rights.schema.version,
        task.action,
        anchor,
        nodes,
      ])
    )
    .digest('hex');
  return hierarchySlice(task, nodes, stamp);
}

@Injectable()
export class WorkspaceRecordHierarchy implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.hierarchy',
      input: hierarchyRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }
  async run(
    actor: string,
    request: HierarchyRequest,
    connection?: string
  ): Promise<HierarchyReply> {
    const { type, version, authority } = request;
    const result = await this.authority.run<Result>(
      actor,
      request,
      connection,
      (tx, rights) => traverse(tx, rights, request.task)
    );
    return { ...identityOf(request), type, version, authority, result };
  }
}
