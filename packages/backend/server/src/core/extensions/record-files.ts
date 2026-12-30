import { randomUUID } from 'node:crypto';

import {
  attachmentField,
  changedFiles,
  fileLife,
  type FileRequest,
  type FileResult,
} from '@affine/realtime/record-files';
import {
  type RecordData,
  type RecordRequest,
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
  version,
} from './permissions';
import { quotaOf } from './record-quota';
import { scopeOf } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;

export async function recordFile(
  tx: Transaction,
  req: FileRequest,
  rights: RecordRights
): Promise<FileResult> {
  const {
    workspaceId: w,
    extensionId: e,
    type: t,
    accountId: a,
    authority,
    task,
  } = req;
  const { id, field } = task;
  const scope = scopeOf(req);
  // A new scoped row has no parent or scope until its first reviewed save.
  // Staging is private to the actor, bound to this ID and expires on its own.
  const fresh =
    task.action === 'stage' &&
    rights.schema.scope &&
    !rights.access.scopes?.has(t, id);
  if (
    !attachmentField(rights.schema, field) ||
    !rights.can('view', fresh ? undefined : id, field) ||
    (task.action === 'export' && !rights.can('export', id, field))
  )
    return forbidden;
  const [type] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${scope}
    ${task.action === 'stage' ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  const parsed = recordType.safeParse(type?.definition);
  if (!parsed.success || !sameDefinition(parsed.data, rights.schema))
    return version;

  const [row] = await tx.$queryRaw<{ file: string | null }[]>`
    SELECT fields->>${field} AS file FROM extension_records WHERE ${scope} AND record_id=${id}::uuid`;
  if (task.action !== 'stage') {
    if (row?.file !== task.file) return stale;
    const [data] = await tx.$queryRaw<{ mime: string; content: Uint8Array }[]>`
      SELECT mime, content FROM extension_record_files WHERE ${scope}
      AND file_id=${task.file}::uuid AND record_id=${id}::uuid AND field_id=${field}
      AND expires_at IS NULL`;
    if (!data) return stale;
    return {
      status: 'file',
      file: task.file,
      mime: data.mime,
      bytes: Buffer.from(data.content).toString('base64'),
    };
  }
  if (!rights.writable(row ? 'change' : 'create', id, [field]))
    return forbidden;
  if (!row) {
    const [retired] = await tx.$queryRaw<
      { record_id: string }[]
    >`SELECT record_id FROM extension_record_removed WHERE ${scope} AND record_id=${id}::uuid`;
    if (retired) return stale;
  }
  const limits = quotaOf(rights);
  if (task.bytes.length > 4 * Math.ceil(limits.fileSize / 3)) return limit;
  const bytes = Buffer.from(task.bytes, 'base64');
  if (bytes.length > limits.fileSize) return limit;
  if (!bytes.length || bytes.toString('base64') !== task.bytes) return invalid;
  await tx.$executeRaw`DELETE FROM extension_record_files WHERE ${scope} AND expires_at<=now()`;
  const [usage] = await tx.$queryRaw<{ total: bigint; size: bigint }[]>`
    SELECT count(*) AS total,COALESCE(sum(octet_length(content)),0) AS size
    FROM extension_record_files WHERE ${scope}`;
  if (
    usage.total >= BigInt(limits.files) ||
    usage.size + BigInt(bytes.length) > BigInt(limits.fileBytes)
  )
    return limit;
  const file = randomUUID();
  await tx.$executeRaw`INSERT INTO extension_record_files
   (workspace_id,extension_id,type_id,file_id,record_id,field_id,actor_id,enrollment_id,
    policy_revision,permission_generation,expires_at,mime,content)
   VALUES(${w},${e},${t},${file}::uuid,${id}::uuid,${field},${a},${authority.enrollmentId}::uuid,
    ${authority.policyVersion}::uuid,${rights.access.generation},${new Date(Date.now() + fileLife)},${task.mime},${bytes})`;
  return { status: 'staged', file };
}

export async function checkRecordFiles(
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  before: RecordData | undefined,
  next: RecordData
) {
  const { authority, accountId } = req;
  const scope = scopeOf(req);
  for (const { file, field } of changedFiles(rights.schema, before, next)) {
    if (!file) continue;
    const [staged] = await tx.$queryRaw<
      { file_id: string }[]
    >`SELECT file_id FROM extension_record_files
      WHERE ${scope} AND file_id=${file}::uuid AND record_id=${next.id}::uuid AND field_id=${field}
      AND actor_id=${accountId} AND enrollment_id=${authority.enrollmentId}::uuid
      AND policy_revision=${authority.policyVersion}::uuid AND permission_generation=${rights.access.generation}
      AND expires_at>clock_timestamp() AND octet_length(content)<=${quotaOf(rights).fileSize} FOR UPDATE`;
    if (!staged) return false;
  }
  return true;
}

/** Called under the writer's type lock, in the same commit as the record.
 * Roll back the whole transaction on any storage invariant violation. */
export async function commitRecordFiles(
  tx: Transaction,
  req: RecordRequest,
  rights: RecordRights,
  before: RecordData | undefined,
  next: RecordData
) {
  const { authority, accountId } = req;
  const scope = scopeOf(req);
  for (const { file, field, old } of changedFiles(
    rights.schema,
    before,
    next
  )) {
    if (old) {
      const count = await tx.$executeRaw`UPDATE extension_record_files SET
        expires_at=${new Date(Date.now() + fileLife)},actor_id=${accountId},enrollment_id=${authority.enrollmentId}::uuid,
        policy_revision=${authority.policyVersion}::uuid,permission_generation=${rights.access.generation}
        WHERE ${scope} AND file_id=${old}::uuid AND record_id=${next.id}::uuid AND field_id=${field}
        AND expires_at IS NULL`;
      if (count !== 1) throw new Error('Missing prior record file');
    }
    if (file) {
      const count =
        await tx.$executeRaw`UPDATE extension_record_files SET expires_at=NULL
        WHERE ${scope} AND file_id=${file}::uuid AND expires_at>clock_timestamp()`;
      if (count !== 1) throw new Error('Record file staging expired');
    }
  }
}
