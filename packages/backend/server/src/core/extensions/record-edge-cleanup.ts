import { createHash } from 'node:crypto';

import type {
  Edge,
  EdgeApply,
  EdgeReply,
  EdgeRequest,
  Endpoint,
} from '@affine/realtime/record-edges';
import { Prisma } from '@prisma/client';

import type { ExtensionAuthority, Transaction } from './authority';
import { forbidden, limit, type RecordRights, stale } from './permissions';
import { mayEditRelation } from './record-edge-index';
import { scopeOf } from './record-store';

/** Only a native lifecycle tombstone proves deletion. Absence from the
 * actor's catalog, a permission denial, trash and a missing blob do not. */
export async function cleanRecordEdges(
  tx: Transaction,
  rights: RecordRights,
  authority: ExtensionAuthority,
  request: EdgeRequest | EdgeApply,
  connection: string,
  stored: Edge[],
  visible: (targets: Endpoint[]) => Promise<Map<string, string>>
): Promise<EdgeReply['result']> {
  if (!rights.can('administer') || !rights.can('delete') || !rights.can('view'))
    return forbidden;
  const { workspaceId, task } = request;
  const targets = (row: Edge) => [row.from, row.to];
  const native = stored
    .flatMap(targets)
    .flatMap(end => (end.kind === 'record' ? [] : [end.docId]));
  const ids = [...new Set(native)].sort();
  const tombstones = ids.length
    ? await tx.$queryRaw<{ id: string; revision: string }[]>`
   SELECT page_id AS id,lifecycle_changed_at::text AS revision FROM workspace_pages
   WHERE workspace_id=${workspaceId} AND page_id IN (${Prisma.join(ids)}) AND lifecycle_state='deleted'
   ORDER BY page_id FOR SHARE`
    : [];
  const deleted = new Map(tombstones.map(row => [row.id, row.revision]));
  const broken = (item: Endpoint) =>
    item.kind !== 'record' && deleted.has(item.docId);
  const candidates = stored.filter(
    row =>
      targets(row).some(broken) &&
      mayEditRelation(rights, row, 'unlink', true) &&
      targets(row).every(
        item =>
          item.kind !== 'record' ||
          rights.related(item.type).can('view', item.id)
      )
  );
  const surviving = candidates
    .flatMap(targets)
    .filter(item => !broken(item) && item.kind !== 'record');
  const permitted = surviving.length
    ? await visible(surviving)
    : new Map<string, string>();
  const rows = candidates.filter(row =>
    targets(row).every(
      end => end.kind === 'record' || broken(end) || permitted.has(end.docId)
    )
  );
  const count = rows.length;
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'cleanup',
        rights.identity,
        request.type,
        request.version,
        request.authority.enrollmentId,
        request.authority.policyVersion,
        rows.map(row => [
          row,
          targets(row).map(end =>
            end.kind === 'record'
              ? null
              : (deleted.get(end.docId) ?? permitted.get(end.docId))
          ),
        ]),
      ])
    )
    .digest('hex');
  if (task.action === 'planCleanup') {
    if (!count) return { status: 'cleaned', count: 0 };
    const deadline = Math.min(Date.now() + 120000, rights.until);
    const review = authority.reserve(
      connection,
      rights.access.generation,
      digest,
      deadline
    );
    if (!review) return limit;
    return {
      status: 'cleanupReview',
      count,
      review,
      validFor: Math.max(0, deadline - Date.now()),
    };
  }
  if (task.action !== 'cleanup' || !('review' in request)) return forbidden;
  const until = authority.consume(
    connection,
    rights.access.generation,
    digest,
    request.review
  );
  if (!until || !count) return stale;
  const keys = rows.map(({ id }) => Prisma.sql`${id}::uuid`);
  const removed =
    await tx.$executeRaw`DELETE FROM extension_record_edges WHERE ${scopeOf(request)} AND edge_id IN (${Prisma.join(keys)})`;
  if (removed !== count) throw new Error('Links changed during cleanup');
  authority.checkDeadline(until);
  return { status: 'cleaned', count };
}
