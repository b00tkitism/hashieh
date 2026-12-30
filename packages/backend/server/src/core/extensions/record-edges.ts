import { createHash, randomUUID } from 'node:crypto';

import {
  type Edge,
  edge,
  type EdgeApply,
  edgeApply,
  type EdgeChange,
  edgeLimit,
  type EdgeReply,
  type EdgeRequest,
  edgeRequest,
  endKey,
  type Endpoint,
  fits,
  matchesEdge,
  planEdges,
} from '@affine/realtime/record-edges';
import { recordType, sameDefinition } from '@affine/realtime/records';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { BackendRuntimeProvider } from '../backend-runtime';
import { DocReader } from '../doc/reader';
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime/registry';
import { ExtensionAuthority, identityOf, type Transaction } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import { cleanRecordEdges } from './record-edge-cleanup';
import { visibleEdgeDocuments } from './record-edge-documents';
import { mayEditRelation } from './record-edge-index';
import { allowedRelationship } from './record-rule-checks';
import { scopeOf } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;
const missing = { status: 'error', code: 'not_found' } as const;
type Result = EdgeReply['result'];
const hash = (item: Endpoint) =>
  createHash('sha256').update(endKey(item)).digest('hex');
const endpoints = (value: { from: Endpoint; to: Endpoint }) => [
  value.from,
  value.to,
];

// All callers validate the exact endpoints, authorization and cardinality
// under the same schema locks before persisting a planned relationship.
export async function persistEdgeRows(
  tx: Transaction,
  rights: RecordRights,
  rows: Edge[],
  changes: EdgeChange[]
) {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const type = rights.schema.type;
  const current = scopeOf({ ...rights.identity, type });
  const relation = (key: string) =>
    rights.schema.relationships?.find(item => item.key === key);
  for (const [index, row] of rows.entries()) {
    const { from, to, id, key } = row;
    if (changes[index].operation === 'unlink') {
      const count =
        await tx.$executeRaw`DELETE FROM extension_record_edges WHERE ${current}
         AND edge_id=${id}::uuid AND relation_id=${key}`;
      if (count !== 1) throw new Error('Relationship changed under lock');
    } else {
      const exclusive = relation(key)?.cardinality === 'one-to-many';
      await tx.$executeRaw`INSERT INTO extension_record_edges
          (workspace_id,extension_id,type_id,relation_id,edge_id,source,target,source_key,target_key,
            source_type,source_id,target_type,target_id,exclusive_target)
          VALUES (${w},${e},${type},${key},${id}::uuid,${JSON.stringify(from)}::jsonb,${JSON.stringify(to)}::jsonb,
            ${hash(from)},${hash(to)},${from.kind === 'record' ? from.type : null},${from.kind === 'record' ? from.id : null}::uuid,
            ${to.kind === 'record' ? to.type : null},${to.kind === 'record' ? to.id : null}::uuid,${exclusive})`;
    }
  }
}

@Injectable()
export class WorkspaceRecordEdges implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    private readonly permissions: PermissionAccess,
    private readonly reader: DocReader,
    private readonly runtime: BackendRuntimeProvider,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.edges',
      input: edgeRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.edges.apply',
      input: edgeApply,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }
  async run(
    actor: string,
    request: EdgeRequest | EdgeApply,
    connection?: string
  ): Promise<EdgeReply> {
    const { type, version, authority } = request;
    const result = await this.authority.run<Result>(
      actor,
      request,
      connection,
      (tx, rights) =>
        connection
          ? this.process(tx, rights, request, connection)
          : Promise.resolve(forbidden)
    );
    return { ...identityOf(request), type, version, authority, result };
  }

  private async process(
    tx: Transaction,
    rights: RecordRights,
    request: EdgeRequest | EdgeApply,
    connection: string
  ): Promise<Result> {
    const {
      workspaceId: w,
      extensionId: e,
      type,
      task,
      authority: lease,
    } = request;
    const relations = rights.schema.relationships;
    if (!relations) return invalid;
    const current = scopeOf(request);
    const writing = task.action === 'plan' || task.action === 'commit';
    const cleanup = task.action === 'planCleanup' || task.action === 'cleanup';
    const archive = task.action === 'export';
    const add =
      writing && task.changes.some(change => change.operation === 'link');
    const remove =
      writing && task.changes.some(change => change.operation === 'unlink');
    if (
      (archive && !rights.can('export')) ||
      (add && (!rights.can('share') || !rights.can('create'))) ||
      (remove && !rights.can('delete'))
    )
      return forbidden;
    const relation = (key: string) =>
      relations.find(candidate => candidate.key === key);

    let filter = Prisma.empty;
    const wanted: Endpoint[] = [];
    if (task.action === 'list') {
      const { key, endpoint, side } = task.selector;
      const valid = relation(key);
      if (!valid || !fits(w, valid, side, endpoint)) return invalid;
      wanted.push(endpoint);
      filter =
        side === 'from'
          ? Prisma.sql`AND relation_id=${key} AND source_key=${hash(endpoint)}`
          : Prisma.sql`AND relation_id=${key} AND target_key=${hash(endpoint)}`;
    } else if (writing) {
      for (const { value, operation } of task.changes) {
        const valid = relation(value.key);
        if (!valid || !matchesEdge(w, valid, value)) return invalid;
        if (
          !mayEditRelation(rights, value, operation) ||
          !allowedRelationship(rights, value)
        )
          return forbidden;
        wanted.push(...endpoints(value));
        if (valid.cardinality === 'one-to-many' && add) {
          // A uniqueness conflict must not be a probe for a hidden owner.
          if (valid.fromType) {
            const owners = rights.related(valid.fromType);
            if (!owners.can('view') || owners.excluded().length)
              return forbidden;
          } else if (!rights.can('administer')) return forbidden;
        }
      }
    }

    // Lock in the same order used by record removal and schema migration.
    const schemas = await tx.$queryRaw<
      { type_id: string; definition: unknown }[]
    >`
      SELECT type_id,definition FROM extension_record_types WHERE workspace_id=${w}
       AND extension_id=${e} ORDER BY type_id
       ${writing || cleanup ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
    const types = new Set([type]);
    for (const entry of relations) {
      if (entry.fromType) types.add(entry.fromType);
      if (entry.toType) types.add(entry.toType);
    }
    for (const key of types) {
      const info = schemas.find(s => s.type_id === key);
      if (!info) return missing;
      const parsed = recordType.safeParse(info.definition);
      if (
        !parsed.success ||
        !sameDefinition(parsed.data, rights.related(key).schema)
      )
        return version;
    }
    const raw = await tx.$queryRaw<unknown[]>`
      SELECT edge_id AS id,relation_id AS key,source AS "from",target AS "to"
      FROM extension_record_edges WHERE ${current} ${filter} ORDER BY edge_id ASC LIMIT ${edgeLimit + 1}`;
    if (raw.length > edgeLimit) return limit;
    const stored: Edge[] = [];
    for (const item of raw) {
      const parsed = edge.safeParse(item);
      if (!parsed.success) return unavailable;
      const row = parsed.data;
      const valid = relation(row.key);
      if (!valid || !matchesEdge(w, valid, row)) return version;
      if (
        task.action === 'list' &&
        endKey(row[task.selector.side]) !== endKey(task.selector.endpoint)
      )
        return unavailable;
      stored.push(row);
      if (!writing) wanted.push(...endpoints(row));
    }
    if (cleanup)
      return cleanRecordEdges(
        tx,
        rights,
        this.authority,
        request,
        connection,
        stored,
        items =>
          visibleEdgeDocuments(
            this.permissions,
            this.reader,
            this.runtime,
            rights,
            items,
            false,
            false
          )
      );
    const docs = await visibleEdgeDocuments(
      this.permissions,
      this.reader,
      this.runtime,
      rights,
      wanted,
      add || archive,
      add || archive
    );
    const allowed = (value: Endpoint) => {
      if (value.kind !== 'record') return docs.has(value.docId);
      const target = rights.related(value.type);
      return (
        target.can('view', value.id) &&
        (!archive || target.can('export', value.id)) &&
        (!add || target.can('share', value.id))
      );
    };
    if (task.action === 'list' && !allowed(task.selector.endpoint))
      return forbidden;
    if ((writing || archive) && !wanted.every(allowed)) return forbidden;
    if (!writing) {
      const edges = stored.filter(
        value => allowed(value.from) && allowed(value.to)
      );
      return { status: 'edges', edges };
    }
    const keys = new Map<string, Prisma.Sql>();
    for (const value of wanted)
      if (value.kind === 'record')
        keys.set(endKey(value), Prisma.sql`(${value.type},${value.id}::uuid)`);
    if (keys.size) {
      const rows = await tx.$queryRaw<{ record_id: string }[]>`
        SELECT record_id FROM extension_records WHERE workspace_id=${w} AND extension_id=${e}
          AND (type_id,record_id) IN (${Prisma.join([...keys.values()])}) FOR SHARE`;
      if (rows.length !== keys.size) return missing;
    }
    const outcome = planEdges(w, relations, stored, task.changes, randomUUID);
    if (outcome.status === 'error') return outcome;
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          'edge',
          rights.identity,
          lease.enrollmentId,
          lease.policyVersion,
          type,
          request.version,
          task.changes,
          [...docs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ])
      )
      .digest('hex');
    if (task.action === 'plan') {
      const deadline = Math.min(Date.now() + 120000, rights.until);
      const review = this.authority.reserve(
        connection,
        rights.access.generation,
        digest,
        deadline
      );
      if (!review) return limit;
      return {
        status: 'review',
        review,
        validFor: Math.max(0, deadline - Date.now()),
      };
    }
    if (!('review' in request)) return forbidden;
    const until = this.authority.consume(
      connection,
      rights.access.generation,
      digest,
      request.review
    );
    if (!until) return stale;
    await persistEdgeRows(tx, rights, outcome.edges, task.changes);
    this.authority.checkDeadline(until);
    return outcome;
  }
}
