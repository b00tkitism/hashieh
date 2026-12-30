import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { approvalChanges } from '@affine/realtime/record-approval';
import {
  type CommitApply,
  type CommitOutcome,
  type CommitReply,
  type CommitRequest,
  liveRetryKey,
  outcome,
  type RecordTransaction,
  transactionEdge,
} from '@affine/realtime/record-commit';
import {
  type RecordData,
  recordId,
  recordKey,
  type RecordRequest,
  type RecordResult,
  type RecordValues,
} from '@affine/realtime/records';
import { z } from 'zod';

import {
  type ExtensionAuthority,
  identityOf,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import type { Operation } from './record-events';
import { inspectReferences } from './record-references';
import { canRemove, removeInTransaction } from './record-remove';
import type { ApprovalAuthority } from './record-rule-checks';
import { TransactionConstraints } from './record-transaction-constraints';
import {
  canWriteEdge,
  checkTransactionShape,
  stageTransactionEdges,
} from './record-transaction-edges';

type Result = CommitReply['result'];
type Scope = Omit<RecordRequest, 'task'>;
export type Execute = (
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  operation?: Operation,
  decision?: ApprovalAuthority
) => Promise<RecordResult>;
const affected = z
  .array(
    z.union([
      z
        .object({
          id: recordId,
          type: recordKey,
          change: z.boolean(),
          keys: z.array(recordKey).max(32),
          remove: z.literal(true).optional(),
          lineage: z
            .object({ key: recordKey, path: z.array(recordId).min(1).max(129) })
            .strict()
            .optional(),
        })
        .strict(),
      transactionEdge,
    ])
  )
  .min(1)
  .max(16);

function resourcesFor(plan: RecordTransaction): z.infer<typeof affected> {
  const rows = plan.operations.map(row => ({
    type: row.type,
    id: row.id,
    change: !!row.expected,
    keys: 'values' in row ? Object.keys(row.values) : [],
    ...('remove' in row ? { remove: true as const } : {}),
  }));
  return [...rows, ...(plan.relationships ?? [])];
}

function visibleReceipt(
  rights: RecordRights,
  resources: z.infer<typeof affected>
) {
  const removed = resources.flatMap(item =>
    'lineage' in item && item.lineage
      ? [{ type: item.type, id: item.id, lineage: item.lineage }]
      : []
  );
  if (removed.length) {
    const scopes = rights.access.scopes?.forReceipt(removed);
    if (!scopes) return false;
    rights = new RecordRights(
      rights.identity,
      { ...rights.access, scopes },
      rights.enrollment,
      rights.schema
    );
  }
  for (const item of resources) {
    if ('action' in item) {
      if (!canWriteEdge(rights, item)) return false;
      continue;
    }
    const access = rights.related(item.type);
    if (
      item.remove
        ? !canRemove(access, item.id)
        : !access.writable(
            item.change ? 'change' : 'create',
            item.id,
            item.keys
          )
    )
      return false;
  }
  return true;
}

// The ticket also expires if a reviewed placement changes while the native
// dialog is open, including a new descendant under a moving container.
function placements(rights: RecordRights, plan: RecordTransaction) {
  const dir = rights.access.scopes;
  if (!dir) return;
  const point = ({ type, id }: { type: string; id: string }) =>
    dir.placement(type, id);
  const rows = plan.operations.map(item => {
    const spec = rights.enrollment.definitions.find(d => d.type === item.type);
    if (!spec?.scope?.inherit || !spec.hierarchy || !('values' in item))
      return point(item);
    const parent = item.values[spec.hierarchy.parent];
    if (parent === undefined && !(spec.scope.field in item.values))
      return point(item);
    return [
      point(item),
      typeof parent === 'string' ? dir.placement(item.type, parent) : null,
      dir.subtree(item.type, item.id),
    ];
  });
  return createHash('sha256')
    .update(
      JSON.stringify([
        rows,
        plan.relationships?.map(edge => [point(edge.from), point(edge.to)]),
      ])
    )
    .digest('hex');
}

function digest(plan: RecordTransaction) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        plan.retryKey,
        plan.origin,
        plan.operations.map(o =>
          'remove' in o
            ? [o.type, o.version, o.id, o.expected, 'remove']
            : [
                o.type,
                o.version,
                o.id,
                o.expected,
                Object.keys(o.values)
                  .sort()
                  .map(k => [k, o.values[k]]),
              ]
        ),
        ...(plan.relationships ? [plan.relationships] : []),
      ])
    )
    .digest('hex');
}

async function receipt(
  tx: Transaction,
  rights: RecordRights,
  key: string,
  expected?: string
): Promise<Result | undefined> {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  if (!liveRetryKey(key)) return stale;
  const [row] = await tx.$queryRaw<
    {
      request_hash: string;
      generation: bigint;
      policy_version: string;
      affected: unknown;
      outcome: unknown;
    }[]
  >`SELECT request_hash,generation,policy_version,affected,outcome
    FROM extension_record_receipts WHERE workspace_id=${w} AND extension_id=${e} AND account_id=${a} AND retry_key=${key}::uuid`;
  if (!row) return;
  if (
    row.policy_version !== rights.enrollment.policyVersion ||
    row.generation !== rights.access.generation
  )
    return forbidden;
  const resources = affected.safeParse(row.affected);
  if (!resources.success) return unavailable;
  if (resources.data[0].type !== rights.schema.type)
    return { status: 'error', code: 'conflict' };
  if (!visibleReceipt(rights, resources.data)) return forbidden;
  if (expected && expected !== row.request_hash)
    return { status: 'error', code: 'conflict' };
  return outcome.parse(row.outcome);
}

type Stage = { outcome: CommitOutcome; before: (RecordValues | null)[] };
function reject(index: number, failure: RecordResult): Stage {
  const blocked: CommitOutcome =
    failure.status === 'invalid'
      ? { status: 'rejected', index, code: 'invalid', issues: failure.issues }
      : {
          status: 'rejected',
          index,
          code: failure.status === 'error' ? failure.code : 'unavailable',
        };
  return { outcome: blocked, before: [] };
}

async function stage(
  tx: Transaction,
  rights: RecordRights,
  scope: Scope,
  plan: RecordTransaction,
  execute: Execute,
  operation: Operation,
  touched: z.infer<typeof affected>,
  approval?: ApprovalAuthority
): Promise<Stage> {
  const items: Extract<CommitOutcome, { status: 'committed' }>['items'] = [];
  const before: (RecordValues | null)[] = [];
  const constraints = new TransactionConstraints(plan);
  const dependencies: {
    row: RecordData;
    index: number;
    access: RecordRights;
  }[] = [];
  for (const [index, item] of plan.operations.entries()) {
    const { type, version: schemaVersion } = item;
    if (!rights.enrollment.definitions.some(d => d.type === type))
      return reject(index, forbidden);
    const access = rights.related(type);
    if (access.schema.version !== schemaVersion) return reject(index, version);
    if ('remove' in item) {
      if (!canRemove(access, item.id)) return reject(index, forbidden);
      before.push(null);
      continue;
    }
    const patch = { id: item.id, expected: item.expected, values: item.values };
    const context = { ...scope, type, version: schemaVersion };
    const keys = Object.keys(patch.values);
    if (!access.writable(patch.expected ? 'change' : 'create', patch.id, keys))
      return reject(index, forbidden);
    if (patch.expected) {
      const read = await execute(
        tx,
        {
          ...context,
          task: {
            action: 'get',
            id: patch.id,
            writable: { operation: 'change', fields: keys },
          },
        },
        access
      );
      if (read.status !== 'ok') return reject(index, read);
      if (read.record.version !== patch.expected) return reject(index, stale);
      const old: RecordValues = {};
      for (const field of keys)
        if (Object.hasOwn(read.record.values, field))
          old[field] = read.record.values[field];
      before.push(old);
    } else before.push(null);
    const saved = await execute(
      tx,
      { ...context, task: { action: 'save', patch } },
      access,
      { ...operation, defer: constraints.at(index) },
      approval
    );
    if (saved.status !== 'ok') return reject(index, saved);
    if (
      access.schema.checks?.rules.some(rule => rule.kind === 'related') ||
      access.schema.fields.some(
        f => f.targetType && Object.hasOwn(patch.values, f.key)
      )
    )
      dependencies.push({ index, row: saved.record, access });
    items[index] = {
      id: patch.id,
      type,
      version: saved.record.version,
      changed: saved.record.version !== patch.expected,
    };
  }
  const relationships = await stageTransactionEdges(
    tx,
    rights,
    plan,
    items,
    approval
  );
  if ('error' in relationships)
    return reject(relationships.index, relationships.error);
  for (const [index, item] of plan.operations.entries()) {
    if (!('remove' in item)) continue;
    const { id, type, expected } = item;
    const access = rights.related(type);
    const resource = touched[index];
    if ('action' in resource) throw new Error('Missing removal resource');
    const location = access.access.scopes?.resolve(type, id);
    if (location)
      resource.lineage = { key: location.key, path: [...location.path] };
    const result = await removeInTransaction(
      tx,
      access,
      id,
      expected,
      operation
    );
    if (result.status === 'error') return reject(index, result);
    before[index] = result.before.values;
    items[index] = {
      id,
      type,
      version: expected,
      changed: true,
      removed: true,
    };
  }
  // An operation later in this transaction might have changed a target.
  for (const { row, index, access } of dependencies) {
    const entry = plan.operations[index];
    const previous = { ...row, values: { ...row.values } };
    if ('values' in entry) {
      for (const field of Object.keys(entry.values)) {
        if (access.schema.fields.some(f => f.key === field && f.targetType))
          delete previous.values[field];
      }
    }
    const denied = await inspectReferences(tx, access, row, previous);
    if (denied) return reject(index, denied);
  }
  // A later ancestor move can place an earlier write under different
  // create or field grants. Every operation must still be authorized in
  // the final state, including the permissions needed to recover its receipt.
  if (!visibleReceipt(rights, touched)) return reject(0, forbidden);
  const failure = await constraints.finish(tx, rights);
  if (failure) return reject(failure.index, failure.error);
  if (Buffer.byteLength(JSON.stringify(before)) > 128 * 1024)
    return reject(0, limit);
  return {
    outcome: {
      status: 'committed',
      operationId: operation.id,
      items,
      ...(relationships.length ? { relationships } : {}),
    },
    before,
  };
}

/** The caller holds the authorization writer lock. An ordinary preview
 * runs the real storage path inside a savepoint, then discards every effect.
 * The same function also serves jobs and decisions with a server identity. */
export async function executeTransaction(
  tx: Transaction,
  rights: RecordRights,
  scope: Scope,
  plan: RecordTransaction,
  execute: Execute,
  preview = false,
  approval?: ApprovalAuthority
): Promise<Result | { status: 'preview'; before: (RecordValues | null)[] }> {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  if (approval) {
    const changes = approvalChanges(
      rights.schema.type,
      rights.schema.version,
      approval.draft
    );
    if (
      approval.requester !== rights ||
      !changes ||
      !isDeepStrictEqual({ ...changes, retryKey: plan.retryKey }, plan)
    )
      return forbidden;
  } else if (plan.operations[0]?.type !== rights.schema.type) return forbidden;
  const unsupported = checkTransactionShape(rights, plan, approval);
  if (unsupported) return unsupported;
  const hash = digest(plan);
  const old = await receipt(tx, rights, plan.retryKey, hash);
  if (old) return old;
  await tx.$executeRaw`DELETE FROM extension_record_receipts
    WHERE workspace_id=${w} AND extension_id=${e} AND recorded_at < clock_timestamp() - 31 * interval '24 hours'`;
  const [quota] = await tx.$queryRaw<
    { used: bigint }[]
  >`SELECT count(*) AS used FROM extension_record_receipts
    WHERE workspace_id=${w} AND extension_id=${e}`;
  if (quota.used >= 50000n) return limit;
  const operation = { id: randomUUID(), origin: plan.origin };
  await tx.$executeRaw`SAVEPOINT record_operation`;
  const rollbackScopes = rights.access.scopes?.checkpoint();
  let touched = resourcesFor(plan);
  const result = await stage(
    tx,
    rights,
    scope,
    plan,
    execute,
    operation,
    touched,
    approval
  );
  if (preview || result.outcome.status === 'rejected') {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT record_operation`;
    rollbackScopes?.();
  }
  await tx.$executeRaw`RELEASE SAVEPOINT record_operation`;
  if (
    result.outcome.status === 'rejected' &&
    ['permission_denied', 'unavailable'].includes(result.outcome.code)
  )
    return result.outcome.code === 'permission_denied'
      ? forbidden
      : unavailable;
  if (preview)
    return result.outcome.status === 'rejected'
      ? result.outcome
      : { status: 'preview', before: result.before };
  // A relationship-only approval has no public transaction receipt. Its
  // locked request revision is the durable retry and audit identity.
  if (approval && !plan.operations.length) return result.outcome;
  if (result.outcome.status === 'rejected') touched = resourcesFor(plan);
  await tx.$executeRaw`INSERT INTO extension_record_receipts
    (workspace_id,extension_id,account_id,retry_key,request_hash,policy_version,generation,operation_id,affected,outcome)
    VALUES(${w},${e},${a},${plan.retryKey}::uuid,${hash},${rights.enrollment.policyVersion}::uuid,
      ${rights.access.generation},${operation.id}::uuid,${JSON.stringify(touched)}::jsonb,${JSON.stringify(result.outcome)}::jsonb)`;
  return result.outcome;
}

export async function handleCommit(
  authority: ExtensionAuthority,
  execute: Execute,
  actor: string,
  input: CommitRequest | CommitApply,
  connection?: string
): Promise<CommitReply> {
  const { type, version, authority: lease } = input;
  const scope = { ...identityOf(input), type, version, authority: lease };
  const result = await authority.run<Result>(
    actor,
    input,
    connection,
    async (tx, rights) => {
      if (!connection) return forbidden;
      const { task } = input;
      if (task.action === 'receipt')
        return (
          (await receipt(tx, rights, task.retryKey)) ?? {
            status: 'error',
            code: 'not_found',
          }
        );
      const plan = task.transaction;
      const key = JSON.stringify([
        'commit',
        rights.identity,
        lease.enrollmentId,
        lease.policyVersion,
        type,
        version,
        digest(plan),
        placements(rights, plan),
      ]);
      let until: number | undefined;
      if (task.action === 'commit') {
        if (!('review' in input)) return forbidden;
        until = authority.consume(
          connection,
          rights.access.generation,
          key,
          input.review
        );
        if (!until) return stale;
      }
      const result = await executeTransaction(
        tx,
        rights,
        scope,
        plan,
        execute,
        task.action === 'plan'
      );
      if (until) authority.checkDeadline(until);
      if (result.status !== 'preview') return result;
      const deadline = Math.min(rights.until, Date.now() + 120000);
      const review = authority.reserve(
        connection,
        rights.access.generation,
        key,
        deadline
      );
      if (!review) return limit;
      return {
        status: 'review',
        review,
        before: result.before,
        validFor: Math.max(0, deadline - Date.now()),
      };
    }
  );
  return { ...scope, result };
}
