import { createHash } from 'node:crypto';
import { buffer } from 'node:stream/consumers';

import {
  fileParts,
  maxFileSize,
  partBytes,
} from '@affine/realtime/record-files';

import type { StorageRuntimeProvider } from '../storage-runtime';
import type { Transaction } from './authority';

export type RecordObjects = Pick<
  StorageRuntimeProvider,
  'getObject' | 'putObject' | 'deleteObject'
>;
export type ObjectFile = {
  file: string;
  size: number;
  hashes: string[];
};
export const digestPart = (body: Buffer) =>
  createHash('sha256').update(body).digest('hex');

function key(workspace: string, file: string, index: number) {
  return `${workspace}/.record-files/${file}/${index}`;
}

export function intact(stored: ObjectFile, index: number, bytes: Buffer) {
  return (
    index < stored.hashes.length &&
    bytes.length === partBytes(stored.size, index) &&
    digestPart(bytes) === stored.hashes[index]
  );
}

/** No path, temporary URL or storage credentials leave this adapter. */
export async function putPart(
  store: RecordObjects,
  workspace: string,
  file: string,
  index: number,
  bytes: Buffer
) {
  try {
    await store.putObject('blob', key(workspace, file, index), bytes, {
      contentType: 'application/octet-stream',
      contentLength: bytes.length,
    });
    return true;
  } catch {
    return false;
  }
}

export async function getPart(
  store: RecordObjects,
  workspace: string,
  stored: ObjectFile,
  index: number
) {
  if (index >= stored.hashes.length) return;
  try {
    const { body } = await store.getObject(
      'blob',
      key(workspace, stored.file, index)
    );
    if (!body) return;
    const bytes = await buffer(body);
    if (intact(stored, index, bytes)) return bytes;
  } catch {
    // Do not leak provider paths, exceptions or partial bodies to clients.
  }
  return;
}

/** Approvals pin the real whole-file SHA-256. Check stored bytes, not just
 * the uploaded buffers. At most one part is needed at a time. */
export async function verifyObject(
  store: RecordObjects,
  workspace: string,
  stored: ObjectFile,
  until: number
) {
  const hash = createHash('sha256');
  for (let i = 0; i < stored.hashes.length; i++) {
    if (Date.now() >= until) return;
    const bytes = await getPart(store, workspace, stored, i);
    if (!bytes) return { retryAt: i };
    hash.update(bytes);
  }
  return hash.digest('hex');
}

// Claim no more than eight at a time. Charge each file's possible parts
// before deletion, even if a provider fails on the first part.
async function claimExpiredObjects(db: Transaction, limit: number) {
  return db.$queryRaw<
    { workspace_id: string; file_id: string; bytes: number }[]
  >`
    WITH pending AS (
      SELECT workspace_id,file_id FROM extension_record_file_gc
      WHERE available_at<=now() ORDER BY available_at LIMIT ${limit} FOR UPDATE SKIP LOCKED
    )
    UPDATE extension_record_file_gc g SET available_at=now()+ interval '5 minutes'
    FROM pending p WHERE (g.workspace_id,g.file_id)=(p.workspace_id,p.file_id)
    RETURNING g.workspace_id,g.file_id,g.bytes`;
}

/** Provider I/O stays outside transactions. A lost response or worker
 * restart may repeat a deletion after the claim expires. */
export async function collectRecordObjects(
  db: Transaction,
  store: RecordObjects
) {
  // A sweep must keep up with a 64-file expiry batch of small files.
  // Keep the original worst-case work of eight maximum-size files.
  const maxParts = fileParts(maxFileSize);
  let remaining = 8 * maxParts;
  const until = performance.now() + 5_000;
  let cleared = 0;
  do {
    const limit = Math.min(8, Math.floor(remaining / maxParts));
    const batch = await claimExpiredObjects(db, limit);
    const before = cleared;
    for (const { workspace_id: w, file_id: file, bytes } of batch) {
      const parts = fileParts(bytes);
      remaining -= parts;
      try {
        for (let index = 0; index < parts; index++)
          await store.deleteObject('blob', key(w, file, index));
      } catch {
        // The occupied bytes remain charged until all parts are gone.
        continue;
      }
      cleared += await db.$executeRaw`DELETE FROM extension_record_file_gc
        WHERE workspace_id=${w} AND file_id=${file}::uuid`;
    }
    // A partial batch reached the end of the queue or hit a provider
    // failure. Let the next sweep retry instead of making more claims.
    if (cleared - before < limit) break;
  } while (remaining >= maxParts && performance.now() < until);
  return cleared;
}
