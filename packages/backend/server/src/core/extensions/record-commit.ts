import { createHash, randomUUID } from 'node:crypto';

import {
  type CommitApply,
  type CommitOutcome,
  type CommitReply,
  type CommitRequest,
  liveRetryKey,
  outcome,
  type RecordTransaction,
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
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import type { Operation } from './record-events';
import { inspectReferences } from './record-references';

type Result = CommitReply['result'];
type Scope = Omit<RecordRequest, 'task'>;
export type Execute = (
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  operation?: Operation
) => Promise<RecordResult>;
const affected = z
  .array(
    z
      .object({
        id: recordId,
        type: recordKey,
        change: z.boolean(),
        keys: z.array(recordKey).max(32),
      })
      .strict()
  )
  .min(1)
  .max(16);

function digest(plan: RecordTransaction) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        plan.retryKey,
        plan.origin,
        plan.operations.map(o => [
          o.type,
          o.version,
          o.id,
          o.expected,
          Object.keys(o.values)
            .sort()
            .map(k => [k, o.values[k]]),
        ]),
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
  for (const item of resources.data) {
    const access = rights.related(item.type);
    if (!access.writable(item.change ? 'change' : 'create', item.id, item.keys))
      return forbidden;
  }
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
  operation: Operation
): Promise<Stage> {
  const items = [];
  const before: (RecordValues | null)[] = [];
  const dependencies: {
    row: RecordData;
    index: number;
    access: RecordRights;
  }[] = [];
  for (const [index, item] of plan.operations.entries()) {
    const { type, version: schemaVersion, ...patch } = item;
    if (!rights.enrollment.definitions.some(d => d.type === type))
      return reject(index, forbidden);
    const access = rights.related(type);
    if (access.schema.version !== schemaVersion) return reject(index, version);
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
      operation
    );
    if (saved.status !== 'ok') return reject(index, saved);
    if (access.schema.checks?.rules.some(rule => rule.kind === 'related'))
      dependencies.push({ index, row: saved.record, access });
    items.push({
      id: patch.id,
      type,
      version: saved.record.version,
      changed: saved.record.version !== patch.expected,
    });
  }
  // An operation later in this transaction might have changed a target.
  for (const { row, index, access } of dependencies) {
    const denied = await inspectReferences(tx, access, row, row);
    if (denied) return reject(index, denied);
  }
  if (Buffer.byteLength(JSON.stringify(before)) > 128 * 1024)
    return reject(0, limit);
  return {
    outcome: { status: 'committed', operationId: operation.id, items },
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
  preview = false
): Promise<Result | { status: 'preview'; before: (RecordValues | null)[] }> {
  const { workspaceId: w, extensionId: e, accountId: a } = rights.identity;
  if (plan.operations[0]?.type !== rights.schema.type) return forbidden;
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
  const result = await stage(tx, rights, scope, plan, execute, operation);
  if (preview || result.outcome.status === 'rejected')
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT record_operation`;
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
  const touched = plan.operations.map(row => ({
    type: row.type,
    id: row.id,
    change: !!row.expected,
    keys: Object.keys(row.values),
  }));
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
