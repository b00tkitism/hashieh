import { createRetryKey, transaction } from '@affine/realtime/record-commit';
import type { JobBatch } from '@affine/realtime/record-jobs';

import type { Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';
import { finishJob, LostClaim } from './record-job-queue';
import { canRead, JobAccessLost, writeAccess } from './record-job-rights';
import {
  auditJob,
  invalid,
  type JobRow,
  type ScheduleRow,
} from './record-job-store';
import type { ExtensionRecords } from './records';

async function chunk(
  tx: Transaction,
  rights: RecordRights,
  batch: JobBatch,
  records: ExtensionRecords,
  start: number,
  claim?: { key: string; origin: string }
) {
  const { type, version } = rights.schema;
  const items = batch.changes.slice(start, start + batch.size);
  for (const item of items) {
    const create = item.action === 'create';
    const keys = Object.keys(item.values);
    if (!(await writeAccess(tx, rights, records, item.id, create, item.values)))
      return forbidden;
    for (const key of keys) {
      const target = rights.schema.fields.find(f => f.key === key)?.targetType;
      const value = item.values[key];
      if (
        target &&
        typeof value === 'string' &&
        !rights.related(target).can('automate', value)
      )
        return forbidden;
    }
  }
  const plan = transaction.safeParse({
    retryKey: claim?.key ?? createRetryKey(),
    ...(claim ? { origin: claim.origin } : {}),
    operations: items.map(item => ({
      type,
      version,
      id: item.id,
      values: item.values,
      ...(item.action === 'update' ? { expected: item.version } : {}),
    })),
  });
  if (!plan.success) return invalid;
  const result = await records.perform(tx, rights, plan.data, !claim);
  if (result.status === 'error') return result;
  if (result.status === 'rejected')
    return { status: 'error', code: result.code } as const;
  if (claim && result.status === 'committed') {
    for (const item of items)
      if (!canRead(rights, item.id, Object.keys(item.values)))
        throw new JobAccessLost();
    return result;
  }
  if (!claim && result.status === 'preview') return result;
  throw new Error('Unexpected background transaction receipt');
}

export async function previewBatch(
  tx: Transaction,
  rights: RecordRights,
  batch: JobBatch,
  records: ExtensionRecords,
  completed = 0
) {
  if (completed >= batch.changes.length || completed % batch.size !== 0)
    return invalid;
  // A resume review includes the complete approved plan. Do not send back
  // previously committed values if their records have since left this scope.
  for (const item of batch.changes.slice(0, completed))
    if (!canRead(rights, item.id, Object.keys(item.values))) return forbidden;
  // Each chunk is valid independently. No preview depends on invisible
  // effects of an earlier chunk. Every write rechecks its exact revision.
  for (let n = completed; n < batch.changes.length; n += batch.size) {
    const result = await chunk(tx, rights, batch, records, n);
    if (result.status === 'error') return result;
  }
  return;
}

// A fresh locked claim executes exactly one bounded transaction. Its
// receipt and the next cursor publish together. Yielding the claim at this
// boundary renews the lease under a new token and puts older ready jobs first.
export async function executeBatch(
  tx: Transaction,
  rights: RecordRights,
  batch: JobBatch,
  records: ExtensionRecords,
  row: ScheduleRow,
  job: JobRow
) {
  if (
    job.total !== batch.changes.length ||
    job.completed >= job.total ||
    job.completed !== job.chunk_index * batch.size ||
    (job.chunk_key === null) !== (job.chunk_index === 0)
  )
    return finishJob(tx, row, job, 'disabled');
  const key = job.chunk_key ?? job.id;
  const outcome = await chunk(tx, rights, batch, records, job.completed, {
    key,
    origin: row.id,
  });
  if (outcome.status === 'error') return finishJob(tx, row, job, outcome.code);
  if (outcome.status !== 'committed') throw new Error('Missing chunk receipt');
  const next = Math.min(job.total, job.completed + batch.size);
  const done = next === job.total;
  await tx.$executeRaw`INSERT INTO extension_job_chunks(job_id,ordinal,operation_id,retry_key,completed)
   VALUES(${job.id}::uuid,${job.chunk_index + 1},${outcome.operationId}::uuid,${key}::uuid,${next})`;
  const changed =
    await tx.$executeRaw`UPDATE extension_jobs SET completed=${next},chunk_index=chunk_index+1,
   chunk_key=${done ? null : createRetryKey()}::uuid,
   state=CASE WHEN ${done} THEN 'running' ELSE 'waiting' END,
   lease_id=CASE WHEN ${done} THEN lease_id ELSE NULL END,
   available_at=CASE WHEN ${done} THEN available_at ELSE clock_timestamp() END
   WHERE id=${job.id}::uuid AND state='running' AND lease_id=${job.lease_id}::uuid
   AND available_at>clock_timestamp() AND expires_at>clock_timestamp() AND completed=${job.completed}`;
  if (changed !== 1) throw new LostClaim();
  await auditJob(tx, row, 'chunk', job);
  if (done) await finishJob(tx, row, job, undefined, outcome.operationId);
}
