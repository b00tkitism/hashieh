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
import { StorageRuntimeProvider } from '../storage-runtime';
import { ExtensionAuthority, type Transaction } from './authority';
import { forbidden, limit, type RecordRights, version } from './permissions';
import { handleApproval } from './record-approval';
import { executeTransaction, handleCommit } from './record-commit';
import {
  persistCounters,
  planCounters,
  retriesCreate,
} from './record-counters';
import { eventCapacity, type Operation, recordChange } from './record-events';
import {
  checkRecordFiles,
  commitRecordFiles,
  recordFile,
} from './record-files';
import { readHistory } from './record-history';
import { handleMigration } from './record-migration';
import { queryRecords } from './record-query';
import { withinRecordQuota } from './record-quota';
import { inspectReferences, persistReferences } from './record-references';
import { handleRemoval } from './record-remove';
import { type ApprovalAuthority, inspectPolicy } from './record-rule-checks';
import { readRow, scopeOf, type Stored } from './record-store';
import { handleSync } from './record-sync';
import { inspectUnique, storeUnique } from './record-transaction-constraints';

@Injectable()
export class ExtensionRecords implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly objects?: StorageRuntimeProvider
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
          (tx, rights) =>
            recordFile(tx, { ...scope, task }, rights, this.objects),
          {
            kind: 'file',
            id: task.id,
            readOnly: task.action === 'read' || task.action === 'export',
          }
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
          (tx, rights) => queryRecords(tx, { ...scope, task }, rights),
          'query'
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
      },
      task.action === 'prepare'
        ? 'all'
        : {
            kind: 'record',
            id: task.action === 'get' ? task.id : task.patch.id,
            readOnly: task.action === 'get' && !task.writable,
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
    operation?: Operation,
    decision?: ApprovalAuthority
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
      {
        definition: unknown;
        issued: bigint;
        size_bytes: bigint;
        live_rows: bigint;
      }[]
    >`
      SELECT definition,issued,size_bytes,live_rows FROM extension_record_types WHERE ${scope}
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
    const creating =
      (task.action === 'save' && !task.patch.expected) ||
      (task.action === 'get' && task.writable?.operation === 'create');
    const fresh =
      creating && schema.scope && !rights.access.scopes?.has(schema.type, id);
    if (!fresh && !rights.can('view', id)) return forbidden;
    if (task.action === 'get' && task.writable) {
      const { operation, fields } = task.writable;
      // Do this before the existence lookup. A redacted field and an absent
      // value otherwise look alike to the client preparing a comparison.
      if (
        !fields.every(key => rights.can('view', fresh ? undefined : id, key)) ||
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
      const candidate = rights.proposed(checked.record);
      if (
        !candidate ||
        !candidate.writable(
          before ? 'change' : 'create',
          id,
          task.writable.fields
        )
      )
        return forbidden;
      const invalid = await inspectPolicy(
        tx,
        rights,
        candidate,
        checked.record,
        before
      );
      if (invalid) return invalid;
      const issue = await inspectReferences(
        tx,
        candidate,
        checked.record,
        before
      );
      if (issue) return issue;
    }
    if (task.action === 'get')
      return before
        ? rights.visible(before)
        : { status: 'error', code: 'not_found' };
    if (
      !operation &&
      before &&
      !task.patch.expected &&
      schema.scope?.counters &&
      retriesCreate(req, rights, before)
    )
      return rights.visible(before);
    const next = applyRecordPatch(
      schema,
      role,
      task.patch,
      before,
      randomUUID(),
      schema.sequence ? Number(info.issued) + 1 : undefined
    );
    if (next.status !== 'ok') return next;
    const candidate = rights.proposed(next.record);
    const keys = Object.keys(task.patch.values);
    if (
      !candidate ||
      !candidate.writable(before ? 'change' : 'create', id, keys)
    )
      return forbidden;
    if (
      schema.scope &&
      rights.access.background &&
      (!candidate.can('automate', id) ||
        !keys.every(key => candidate.can('automate', id, key)) ||
        (before && !rights.can('automate', id)))
    )
      return forbidden;
    const invalid = await inspectPolicy(
      tx,
      rights,
      candidate,
      next.record,
      before,
      decision
    );
    if (invalid) return invalid;
    const deniedLink = await inspectReferences(
      tx,
      candidate,
      next.record,
      before
    );
    if (deniedLink) return deniedLink;
    if (next.record.version === before?.version)
      return rights.visible(next.record);
    // Issuance is permanent even when a batch retires an older row.
    if (!before && info.issued >= 1000000n) return limit;
    const now = Date.now();
    Object.assign(next.record, {
      createdBy: before?.createdBy ?? req.accountId,
      createdAt: before?.createdAt ?? now,
      updatedBy: req.accountId,
      updatedAt: now,
    });
    const [{ delta }] = await tx.$queryRaw<{ delta: number }[]>`SELECT
       octet_length(${JSON.stringify(next.record.values)}::jsonb::text) - ${row?.bytes ?? 0}::int AS delta`;
    if (
      !operation?.defer &&
      !withinRecordQuota(
        candidate,
        !before,
        info.size_bytes,
        delta,
        info.live_rows
      )
    )
      return limit;
    if (!(await checkRecordFiles(tx, req, candidate, before, next.record)))
      return forbidden;
    if (!(await eventCapacity(tx, rights))) return limit;
    const allocation = before
      ? undefined
      : await planCounters(tx, req, candidate, next.record, !operation);
    if (allocation === null) return limit;
    const defer = operation?.defer;
    const failures = await this.persist(
      tx,
      req,
      schema,
      next.record,
      before,
      defer &&
        (keys =>
          defer({ id, keys, creating: !before, bytes: info.size_bytes, delta }))
    );
    if (!failures.length) {
      if (allocation)
        await persistCounters(tx, req, candidate, next.record, allocation);
      if (candidate.access.scopes)
        rights.access.scopes?.adopt(candidate.access.scopes);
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
    before: RecordData | undefined,
    defer?: (keys: { key: string; value: string }[]) => void
  ): Promise<RecordIssue[]> {
    const { workspaceId: w, extensionId: e, type: t, accountId: a } = req;
    const scope = scopeOf(req);
    const { id, version, values, sequence, createdAt, updatedAt } = record;
    if (createdAt === undefined || updatedAt === undefined)
      throw new Error('Missing record timestamps');
    // Keep an unchanged value reserved. A conflicted change must identify
    // the row that claimed the value, even if its owner also changed.
    const unique = schema.fields.filter(
      f => f.unique && (!before || before.values[f.key] !== values[f.key])
    );
    const keys = unique
      .filter(f => Object.hasOwn(values, f.key))
      .map(f => ({ key: f.key, value: JSON.stringify(values[f.key]) }));
    if (!defer) {
      const issues = await inspectUnique(tx, req, id, keys);
      if (issues.length) return issues;
    }
    if (before) {
      await tx.$executeRaw`UPDATE extension_records SET revision=${version}::uuid, fields=${JSON.stringify(values)}::jsonb,
        updated_by=${a}, updated_at=${new Date(updatedAt)} WHERE ${scope} AND record_id=${id}::uuid`;
      if (unique.length)
        await tx.$executeRaw`DELETE FROM extension_record_unique
        WHERE ${scope} AND record_id=${id}::uuid AND field_id IN (${Prisma.join(unique.map(f => f.key))})`;
    } else {
      await tx.$executeRaw`INSERT INTO extension_records(workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at)
        VALUES(${w},${e},${t},${id}::uuid,${version}::uuid,${sequence ?? null},${JSON.stringify(values)}::jsonb,${a},${a},${new Date(createdAt)},${new Date(updatedAt)})`;
      await tx.$executeRaw`UPDATE extension_record_types SET issued=issued+1 WHERE ${scope}`;
    }
    if (defer) defer(keys);
    else await storeUnique(tx, req, id, keys);
    return [];
  }
}
