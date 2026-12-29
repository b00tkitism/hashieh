import { randomUUID } from 'node:crypto';

import {
  approvalApply,
  approvalRequest,
} from '@affine/realtime/record-approval';
import {
  commitApply,
  commitRequest,
  type RecordTransaction,
  transaction,
} from '@affine/realtime/record-commit';
import { fileRequest } from '@affine/realtime/record-files';
import { historyRequest } from '@affine/realtime/record-history';
import {
  migrationApply,
  migrationRequest,
} from '@affine/realtime/record-migration';
import { queryRequest } from '@affine/realtime/record-query';
import { removalApply, removalRequest } from '@affine/realtime/record-remove';
import { syncApply, syncRequest } from '@affine/realtime/record-sync';
import {
  applyRecordPatch,
  policyApply,
  policyRequest,
  type RecordData,
  recordIdentity,
  type RecordIssue,
  type RecordReply,
  type RecordRequest,
  recordRequest,
  type RecordResult,
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RealtimeRegistry } from '../realtime/registry';
import { realtimeWorkspaceRoom } from '../realtime/rooms';
import { ExtensionAuthority, type Transaction } from './authority';
import { forbidden, limit, type RecordRights, version } from './permissions';
import { handleApproval } from './record-approval';
import { executeTransaction, handleCommit } from './record-commit';
import { eventCapacity, type Operation, recordChange } from './record-events';
import {
  checkRecordFiles,
  commitRecordFiles,
  recordFile,
} from './record-files';
import { readHistory } from './record-history';
import { handleMigration } from './record-migration';
import { queryRecords } from './record-query';
import { inspectReferences, persistReferences } from './record-references';
import { handleRemoval } from './record-remove';
import { readRow, scopeOf, type Stored } from './record-store';
import { handleSync } from './record-sync';

@Injectable()
export class ExtensionRecords implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerTopic({
      name: 'workspace.records.policy.changed',
      input: recordIdentity.pick({ workspaceId: true }),
      authorize: (user, { workspaceId }) =>
        this.authority.authorizeObserver(user.id, workspaceId),
      room: (_, { workspaceId }) =>
        realtimeWorkspaceRoom(workspaceId, 'record-policy'),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.remove',
      input: removalRequest,
      handle: (user, input, ctx) =>
        handleRemoval(this.authority, user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.remove.apply',
      input: removalApply,
      handle: (user, input, ctx) =>
        handleRemoval(this.authority, user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.commit',
      input: commitRequest,
      handle: (user, input, ctx) =>
        handleCommit(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.commit.apply',
      input: commitApply,
      handle: (user, input, ctx) =>
        handleCommit(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.access',
      input: policyRequest,
      handle: (user, input, ctx) =>
        this.authority.policy(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.apply',
      input: policyApply,
      handle: (user, input, ctx) =>
        this.authority.policy(
          user.id,
          input.request,
          ctx?.connectionId,
          input.review
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.approval',
      input: approvalRequest,
      handle: (user, input, ctx) =>
        handleApproval(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.approval.apply',
      input: approvalApply,
      handle: (user, input, ctx) =>
        handleApproval(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.checkpoint',
      input: syncRequest,
      handle: (user, input, ctx) =>
        handleSync(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.checkpoint.apply',
      input: syncApply,
      handle: (user, input, ctx) =>
        handleSync(
          this.authority,
          this.execute.bind(this),
          user.id,
          input,
          ctx?.connectionId
        ),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.migration',
      input: migrationRequest,
      handle: (user, input, ctx) =>
        handleMigration(this.authority, user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.migration.apply',
      input: migrationApply,
      handle: (user, input, ctx) =>
        handleMigration(this.authority, user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.file',
      input: fileRequest,
      handle: async (user, input, ctx) => {
        const { task, ...scope } = input;
        const result = await this.authority.run(
          user.id,
          input,
          ctx?.connectionId,
          (tx, rights) => recordFile(tx, { ...scope, task }, rights)
        );
        return { ...scope, result };
      },
    });
    this.registry?.registerRequest({
      name: 'workspace.records.history',
      input: historyRequest,
      handle: async (user, input, ctx) => {
        const { task, ...scope } = input;
        const result = await this.authority.run(
          user.id,
          input,
          ctx?.connectionId,
          (tx, rights) => readHistory(tx, { ...scope, task }, rights)
        );
        return { ...scope, result };
      },
    });
    this.registry?.registerRequest({
      name: 'workspace.records.query',
      input: queryRequest,
      handle: async (user, input, ctx) => {
        const { task, ...scope } = input;
        const result = await this.authority.run(
          user.id,
          input,
          ctx?.connectionId,
          (tx, rights) => queryRecords(tx, { ...scope, task }, rights)
        );
        return { ...scope, result };
      },
    });
    this.registry?.registerRequest({
      name: 'workspace.records',
      input: recordRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }

  async run(
    actor: string,
    request: RecordRequest,
    connection?: string
  ): Promise<RecordReply> {
    const { task, ...scope } = request;
    let until = Infinity;
    const result = await this.authority.run(
      actor,
      request,
      connection,
      (tx, rights) => {
        if (task.action === 'get' && (task.writable || task.reviewTarget))
          until = rights.until;
        return this.execute(tx, { ...scope, task }, rights);
      }
    );
    if (
      Number.isFinite(until) &&
      (result.status === 'ok' ||
        (result.status === 'error' && result.code === 'not_found'))
    ) {
      const reviewMs = Math.max(0, Math.min(300000, until - Date.now()));
      return { ...scope, result, reviewMs };
    }
    return { ...scope, result };
  }

  // This internal scope is never handed out as a realtime lease. Both the
  // reader and G14 writer use only the principal from the lock holder.
  private trustedScope(rights: RecordRights) {
    const { identity, schema, enrollment } = rights;
    return {
      ...identity,
      type: schema.type,
      version: schema.version,
      authority: {
        enrollmentId: enrollment.enrollmentId,
        policyVersion: enrollment.policyVersion,
        leaseId: randomUUID(),
      },
    };
  }

  readAuthorized(tx: Transaction, rights: RecordRights, id: string) {
    return this.execute(
      tx,
      { ...this.trustedScope(rights), task: { action: 'get', id } },
      rights
    );
  }

  perform(
    tx: Transaction,
    rights: RecordRights,
    plan: RecordTransaction,
    preview = false
  ) {
    return executeTransaction(
      tx,
      rights,
      this.trustedScope(rights),
      transaction.parse(plan),
      this.execute.bind(this),
      preview
    );
  }

  private async execute(
    tx: Transaction,
    req: RecordRequest,
    rights: RecordRights,
    operation?: Operation
  ): Promise<RecordResult> {
    const { role } = rights;
    const { workspaceId: w, extensionId: e, type: t, task } = req;
    const scope = scopeOf(req);
    if (task.action === 'prepare') {
      if (!rights.can('administer')) return forbidden;
      if (!sameDefinition(task.schema, rights.schema)) return version;
      if (task.schema.type !== t || task.schema.version !== req.version)
        return version;
      const count = await tx.$queryRaw<{ total: bigint }[]>`
        SELECT count(*) AS total FROM extension_record_types
        WHERE workspace_id=${w} AND extension_id=${e} AND type_id<>${t}`;
      if (count[0].total >= 32n) return limit;
      await tx.$executeRaw`INSERT INTO extension_record_types(workspace_id,extension_id,type_id,definition)
        VALUES(${w},${e},${t},${JSON.stringify(task.schema)}::jsonb)
        ON CONFLICT DO NOTHING`;
    }
    const [info] = await tx.$queryRaw<
      { definition: unknown; issued: bigint; size_bytes: bigint }[]
    >`
      SELECT definition,issued,size_bytes FROM extension_record_types WHERE ${scope}
      ${task.action === 'get' ? Prisma.sql`FOR SHARE` : Prisma.sql`FOR UPDATE`}`;
    if (!info && task.action === 'get' && task.writable) return version;
    if (!info) return { status: 'error', code: 'not_found' };
    const parsed = recordType.safeParse(info.definition);
    if (!parsed.success) return version;
    const schema = parsed.data;
    if (!sameDefinition(schema, rights.schema)) return version;
    if (schema.type !== t || schema.version !== req.version) return version;
    if (task.action === 'prepare')
      return sameDefinition(schema, task.schema)
        ? { status: 'ready' }
        : version;
    const id = task.action === 'get' ? task.id : task.patch.id;
    if (!rights.can('view', id)) return forbidden;
    if (task.action === 'get' && task.writable) {
      const { operation, fields } = task.writable;
      // Do this before the existence lookup. A redacted field and an absent
      // value otherwise look alike to the client preparing a comparison.
      if (
        !fields.every(key => rights.can('view', id, key)) ||
        !rights.writable(operation, id, fields)
      )
        return forbidden;
    }
    if (
      task.action === 'save' &&
      !rights.writable(
        task.patch.expected ? 'change' : 'create',
        id,
        Object.keys(task.patch.values)
      )
    )
      return forbidden;
    const [row] = await tx.$queryRaw<Stored[]>`
      SELECT record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at,octet_length(fields::text) AS bytes FROM extension_records
      WHERE ${scope} AND record_id=${id}::uuid`;
    const before = row && readRow(row, schema);
    if (
      !before &&
      ((task.action === 'save' && !task.patch.expected) ||
        (task.action === 'get' && task.writable?.operation === 'create'))
    ) {
      const [retired] = await tx.$queryRaw<
        { record_id: string }[]
      >`SELECT record_id FROM extension_record_removed WHERE ${scope} AND record_id=${id}::uuid`;
      if (retired) return { status: 'error', code: 'conflict' };
    }
    if (before) {
      const keys =
        task.action === 'get'
          ? (task.writable?.fields ?? [])
          : Object.keys(task.patch.values);
      if (keys.some(key => !rights.canSeeValue(key, before.values)))
        return forbidden;
    }
    if (
      task.action === 'get' &&
      task.writable?.proposal?.expected === before?.version &&
      task.writable?.proposal
    ) {
      const checked = applyRecordPatch(
        schema,
        role,
        { id, ...task.writable.proposal },
        before,
        randomUUID()
      );
      if (checked.status !== 'ok') return checked;
      const issue = await inspectReferences(tx, rights, checked.record, before);
      if (issue) return issue;
    }
    if (task.action === 'get')
      return before
        ? rights.visible(before)
        : { status: 'error', code: 'not_found' };
    const next = applyRecordPatch(
      schema,
      role,
      task.patch,
      before,
      randomUUID(),
      schema.sequence ? Number(info.issued) + 1 : undefined
    );
    if (next.status !== 'ok') return next;
    const deniedLink = await inspectReferences(tx, rights, next.record, before);
    if (deniedLink) return deniedLink;
    if (next.record.version === before?.version)
      return rights.visible(next.record);
    if (!before && info.issued >= 10000n) {
      if (info.issued >= 1000000n) return limit;
      const [count] = await tx.$queryRaw<
        { total: bigint }[]
      >`SELECT count(*) AS total FROM extension_records WHERE ${scope}`;
      if (count.total >= 10000n) return limit;
    }
    const now = Date.now();
    Object.assign(next.record, {
      createdBy: before?.createdBy ?? req.accountId,
      createdAt: before?.createdAt ?? now,
      updatedBy: req.accountId,
      updatedAt: now,
    });
    const [{ delta }] = await tx.$queryRaw<{ delta: number }[]>`SELECT
       octet_length(${JSON.stringify(next.record.values)}::jsonb::text) - ${row?.bytes ?? 0}::int AS delta`;
    if (info.size_bytes + BigInt(delta) > 64n * 1024n * 1024n) return limit;
    if (!(await checkRecordFiles(tx, req, rights, before, next.record)))
      return forbidden;
    if (!(await eventCapacity(tx, rights))) return limit;
    const failures = await this.persist(tx, req, schema, next.record, !!before);
    if (!failures.length) {
      await persistReferences(tx, req, schema, next.record);
      await commitRecordFiles(tx, req, rights, before, next.record);
      await recordChange(tx, rights, before, next.record, operation);
    }
    if (!failures.length && delta)
      await tx.$executeRaw`UPDATE extension_record_types SET size_bytes=size_bytes+${delta} WHERE ${scope}`;
    return failures.length
      ? { status: 'invalid', issues: failures }
      : rights.visible(next.record);
  }

  private async persist(
    tx: Transaction,
    req: RecordRequest,
    schema: RecordType,
    record: RecordData,
    exists: boolean
  ): Promise<RecordIssue[]> {
    const { workspaceId: w, extensionId: e, type: t, accountId: a } = req;
    const scope = scopeOf(req);
    const { id, version, values, sequence, createdAt, updatedAt } = record;
    if (createdAt === undefined || updatedAt === undefined)
      throw new Error('Missing record timestamps');
    const keys = schema.fields
      .filter(f => f.unique && Object.hasOwn(values, f.key))
      .map(f => ({ key: f.key, value: JSON.stringify(values[f.key]) }));
    if (keys.length) {
      const inUse = await tx.$queryRaw<{ field_id: string }[]>`
        SELECT field_id FROM extension_record_unique
        WHERE ${scope} AND record_id<>${id}::uuid
          AND (field_id,value) IN (${Prisma.join(keys.map(k => Prisma.sql`(${k.key},${k.value})`))})`;
      if (inUse.length)
        return inUse.map(item => ({ field: item.field_id, code: 'duplicate' }));
    }
    // A type row is locked throughout. Check every unique field before
    // changing any of them. The primary key also enforces this in PostgreSQL.
    if (exists) {
      await tx.$executeRaw`UPDATE extension_records SET revision=${version}::uuid, fields=${JSON.stringify(values)}::jsonb,
        updated_by=${a}, updated_at=${new Date(updatedAt)} WHERE ${scope} AND record_id=${id}::uuid`;
      await tx.$executeRaw`DELETE FROM extension_record_unique WHERE ${scope} AND record_id=${id}::uuid`;
    } else {
      await tx.$executeRaw`INSERT INTO extension_records(workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at)
        VALUES(${w},${e},${t},${id}::uuid,${version}::uuid,${sequence ?? null},${JSON.stringify(values)}::jsonb,${a},${a},${new Date(createdAt)},${new Date(updatedAt)})`;
      await tx.$executeRaw`UPDATE extension_record_types SET issued=issued+1 WHERE ${scope}`;
    }
    if (keys.length)
      await tx.$executeRaw`INSERT INTO extension_record_unique(workspace_id,extension_id,type_id,record_id,field_id,value)
      VALUES ${Prisma.join(keys.map(k => Prisma.sql`(${w},${e},${t},${id}::uuid,${k.key},${k.value})`))}`;
    return [];
  }
}
