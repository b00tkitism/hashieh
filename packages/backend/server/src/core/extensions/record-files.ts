import { randomUUID } from 'node:crypto';

import {
  attachmentField,
  changedFiles,
  fileLife,
  fileParts,
  filePartSize,
  type FileRequest,
  type FileResult,
  type FileTask,
} from '@affine/realtime/record-files';
import { standardQuota } from '@affine/realtime/record-quota';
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
  unavailable,
  version,
} from './permissions';
import {
  digestPart,
  getPart,
  intact,
  type ObjectFile,
  putPart,
  type RecordObjects,
  verifyObject,
} from './record-file-objects';
import { quotaOf } from './record-quota';
import { scopeOf } from './record-store';

const invalid = { status: 'error', code: 'invalid' } as const;
type Transfer = ObjectFile & { next: number; sealed: boolean };
const uploadLife = 24 * 60 * 60_000;

function decode(text: string) {
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length && bytes.toString('base64') === text) return bytes;
  return;
}

function reads(
  task: FileTask
): task is Extract<FileTask, { action: 'read' | 'export' }> {
  return task.action === 'read' || task.action === 'export';
}

async function readFile(
  tx: Transaction,
  req: FileRequest,
  task: Extract<FileTask, { action: 'read' | 'export' }>,
  store?: RecordObjects
): Promise<FileResult> {
  const { id, field, file, part } = task;
  const [data] = await tx.$queryRaw<
    (ObjectFile & { mime: string; content: Uint8Array | null })[]
  >`
    SELECT file_id AS file,mime,content,object_size AS size,part_hashes AS hashes
      FROM extension_record_files WHERE ${scopeOf(req)}
      AND file_id=${file}::uuid AND record_id=${id}::uuid AND field_id=${field}
      AND expires_at IS NULL`;
  if (!data) return stale;
  const { mime, content, size, hashes } = data;
  if (content) {
    if (part !== undefined) return invalid;
    return {
      status: 'file',
      file,
      mime,
      bytes: Buffer.from(content).toString('base64'),
    };
  }
  if (!store) return unavailable;
  if (part === undefined)
    return { status: 'manifest', file, mime, size, hashes };
  if (part >= hashes.length) return invalid;
  const chunk = await getPart(store, req.workspaceId, data, part);
  return chunk
    ? { status: 'file', file, mime, bytes: chunk.toString('base64') }
    : unavailable;
}

// A reconnect may resume under a fresh lease, never under a different
// account, policy, membership generation or record field.
function owned(req: FileRequest, rights: RecordRights) {
  const {
    task: { id, field },
    accountId,
    authority,
  } = req;
  return Prisma.sql`${scopeOf(req)} AND record_id=${id}::uuid AND field_id=${field}
    AND actor_id=${accountId} AND enrollment_id=${authority.enrollmentId}::uuid
    AND policy_revision=${authority.policyVersion}::uuid AND permission_generation=${rights.access.generation}
    AND object_size IS NOT NULL AND expires_at>clock_timestamp()`;
}

async function reserve(
  tx: Transaction,
  req: FileRequest,
  rights: RecordRights,
  task: Extract<FileTask, { action: 'stage' | 'begin' }>,
  store?: RecordObjects
): Promise<FileResult> {
  const {
    workspaceId: w,
    extensionId: e,
    type: t,
    accountId: a,
    authority,
  } = req;
  const { id, field, mime } = task;
  const scope = scopeOf(req);
  const limits = quotaOf(rights);
  if (
    task.action === 'stage' &&
    task.bytes.length > 4 * Math.ceil(limits.fileSize / 3)
  )
    return limit;
  const bytes = task.action === 'stage' ? decode(task.bytes) : undefined;
  const size = task.action === 'stage' ? bytes?.length : task.size;
  if (!size) return invalid;
  // 8 MiB and 8 MiB + 1 have the same encoded length. The decoded
  // stage still has to fit one part, even on the largest plan.
  if (
    (task.action === 'stage' && size > filePartSize) ||
    size > limits.fileSize ||
    size > limits.fileBytes ||
    size > limits.workspaceFileBytes
  )
    return limit;
  // Raising the aggregate budget moves new bodies to private storage. A
  // larger logical quota must not turn into a 100 GiB PostgreSQL bytea set.
  const object =
    task.action === 'begin' ||
    limits.files > standardQuota.files ||
    limits.fileBytes > standardQuota.fileBytes;
  if (object && !store) return unavailable;
  const hashes =
    task.action === 'begin'
      ? task.hashes
      : object && bytes
        ? [digestPart(bytes)]
        : null;
  if (hashes && hashes.length !== fileParts(size)) return invalid;
  await tx.$executeRaw`DELETE FROM extension_record_files WHERE ${scope} AND expires_at<=now()`;
  if (hashes) {
    const [existing] = await tx.$queryRaw<{ file: string; next: number }[]>`
      SELECT file_id AS file, uploaded_parts AS next FROM extension_record_files
      WHERE ${owned(req, rights)} AND object_size=${size} AND mime=${mime} AND part_hashes=${hashes}::text[]
      ORDER BY expires_at DESC LIMIT 1 FOR UPDATE`;
    if (existing)
      return { status: 'upload', file: existing.file, next: existing.next };
  }
  // Admission holds the common workspace lock. Count private reservations
  // and deferred deletions until the storage provider confirms cleanup.
  const [usage] = await tx.$queryRaw<
    {
      total: bigint;
      size: bigint;
      workspace: bigint;
      pending: bigint;
      mine: bigint;
    }[]
  >`
    SELECT count(*) FILTER(WHERE ${scope}) AS total,
      COALESCE(sum(COALESCE(object_size,octet_length(content))) FILTER(WHERE ${scope}),0) AS size,
      COALESCE(sum(COALESCE(object_size,octet_length(content))),0) +
        (SELECT COALESCE(sum(bytes),0) FROM extension_record_file_gc WHERE workspace_id=${w}) AS workspace,
      count(*) FILTER(WHERE content IS NULL AND object_sha256 IS NULL) AS pending,
      count(*) FILTER(WHERE content IS NULL AND object_sha256 IS NULL AND actor_id=${a}) AS mine
    FROM extension_record_files WHERE workspace_id=${w}`;
  if (
    usage.total >= BigInt(limits.files) ||
    usage.size + BigInt(size) > BigInt(limits.fileBytes) ||
    usage.workspace + BigInt(size) > BigInt(limits.workspaceFileBytes) ||
    (object && (usage.pending >= 32n || usage.mine >= 8n))
  )
    return limit;
  const file = randomUUID();
  await tx.$executeRaw`INSERT INTO extension_record_files
   (workspace_id,extension_id,type_id,file_id,record_id,field_id,actor_id,enrollment_id,
    policy_revision,permission_generation,expires_at,mime,content,object_size,part_hashes)
   VALUES(${w},${e},${t},${file}::uuid,${id}::uuid,${field},${a},${authority.enrollmentId}::uuid,
    ${authority.policyVersion}::uuid,${rights.access.generation},${new Date(Date.now() + (object ? uploadLife : fileLife))},${mime},
    ${object ? null : bytes},${object ? size : null},${hashes}::text[])`;
  return object
    ? { status: 'upload', file, next: 0 }
    : { status: 'staged', file };
}

async function transfer(
  tx: Transaction,
  req: FileRequest,
  rights: RecordRights,
  task: Extract<FileTask, { action: 'part' | 'finish' | 'cancel' }>,
  store?: RecordObjects
): Promise<FileResult> {
  const { workspaceId: w } = req;
  const { file } = task;
  const where = Prisma.sql`${owned(req, rights)} AND file_id=${file}::uuid`;
  const [reservation] = await tx.$queryRaw<
    Transfer[]
  >`SELECT file_id AS file,object_size AS size,
    part_hashes AS hashes,uploaded_parts AS next,object_sha256 IS NOT NULL AS sealed
    FROM extension_record_files WHERE ${where} FOR UPDATE`;
  if (!reservation) return stale;
  const { size, next, hashes, sealed } = reservation;
  if (task.action === 'cancel') {
    if (sealed) return stale;
    await tx.$executeRaw`DELETE FROM extension_record_files WHERE ${where}`;
    return { status: 'cancelled', file };
  }
  if (!store) return unavailable;
  const limits = quotaOf(rights);
  if (
    size >
      Math.min(limits.fileSize, limits.fileBytes, limits.workspaceFileBytes) ||
    !limits.files
  )
    return limit;
  if (task.action === 'part') {
    if (sealed || task.index > next) return stale;
    const bytes = decode(task.bytes);
    if (!bytes || !intact(reservation, task.index, bytes)) return invalid;
    if (task.index < next) return { status: 'upload', file, next };
    if (!(await putPart(store, w, file, next, bytes))) return unavailable;
    const count =
      await tx.$executeRaw`UPDATE extension_record_files SET uploaded_parts=uploaded_parts+1
      WHERE ${where}`;
    return count ? { status: 'upload', file, next: next + 1 } : stale;
  }
  if (next !== hashes.length) return stale;
  if (!sealed) {
    const sha = await verifyObject(
      store,
      w,
      reservation,
      Math.min(rights.until, Date.now() + 24_000)
    );
    if (!sha) return unavailable;
    if (typeof sha !== 'string') {
      // Retry from the first unreadable part. Keep the reservation private
      // and the verified prefix available across disconnects.
      await tx.$executeRaw`UPDATE extension_record_files SET uploaded_parts=${sha.retryAt} WHERE ${where}`;
      return unavailable;
    }
    const count =
      await tx.$executeRaw`UPDATE extension_record_files SET object_sha256=${sha},
      expires_at=${new Date(Date.now() + fileLife)} WHERE ${where}`;
    if (!count) return stale;
  }
  return { status: 'staged', file };
}

export async function recordFile(
  tx: Transaction,
  req: FileRequest,
  rights: RecordRights,
  store?: RecordObjects
): Promise<FileResult> {
  const { type: t, task } = req;
  const { id, field } = task;
  const scope = scopeOf(req);
  // A new scoped row has no parent or scope until its first reviewed save.
  // Staging is private to the actor, bound to this ID and expires on its own.
  const reading = reads(task);
  const fresh =
    !reading && rights.schema.scope && !rights.access.scopes?.has(t, id);
  if (
    !attachmentField(rights.schema, field) ||
    !rights.can('view', fresh ? undefined : id, field) ||
    (task.action === 'export' && !rights.can('export', id, field))
  )
    return forbidden;
  const allocating = task.action === 'stage' || task.action === 'begin';
  const [type] = await tx.$queryRaw<{ definition: unknown }[]>`
    SELECT definition FROM extension_record_types WHERE ${scope}
    ${allocating ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
  const parsed = recordType.safeParse(type?.definition);
  if (!parsed.success || !sameDefinition(parsed.data, rights.schema))
    return version;

  const [row] = await tx.$queryRaw<{ file: string | null }[]>`
    SELECT fields->>${field} AS file FROM extension_records WHERE ${scope} AND record_id=${id}::uuid`;
  if (reading) {
    if (row?.file !== task.file) return stale;
    return readFile(tx, req, task, store);
  }
  if (!rights.writable(row ? 'change' : 'create', id, [field]))
    return forbidden;
  if (!row) {
    const [retired] = await tx.$queryRaw<
      { record_id: string }[]
    >`SELECT record_id FROM extension_record_removed WHERE ${scope} AND record_id=${id}::uuid`;
    if (retired) return stale;
  }
  return allocating
    ? reserve(tx, req, rights, task, store)
    : transfer(tx, req, rights, task, store);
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
      AND expires_at>clock_timestamp() AND (content IS NOT NULL OR object_sha256 IS NOT NULL)
      AND COALESCE(object_size,octet_length(content))<=${quotaOf(rights).fileSize} FOR UPDATE`;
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
