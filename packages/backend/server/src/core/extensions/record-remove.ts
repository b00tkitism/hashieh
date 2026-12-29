import type {
  RemovalApply,
  RemovalReply,
  RemovalRequest,
} from '@affine/realtime/record-remove';
import { recordType, sameDefinition } from '@affine/realtime/records';

import { type ExtensionAuthority, identityOf } from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  version,
} from './permissions';
import { canCheckRecordEdges, hasRecordEdges } from './record-edge-index';
import { eventCapacity, recordChange } from './record-events';
import { readRow, scopeOf, type Stored } from './record-store';

const conflict = { status: 'error', code: 'conflict' } as const;

// Requiring the entire incoming relation to be visible keeps the presence
// of a hidden child from being observable via an attempted deletion.
function canRemove(rights: RecordRights, id: string) {
  const { schema } = rights;
  if (!canCheckRecordEdges(rights)) return false;
  if (!rights.can('view', id) || !rights.can('delete', id)) return false;
  for (const { key } of schema.fields) {
    if (!rights.can('view', id, key) || !rights.can('delete', id, key))
      return false;
  }
  for (const source of rights.enrollment.definitions) {
    const access = rights.related(source.type);
    for (const field of source.fields) {
      if (field.targetType !== schema.type) continue;
      if (
        !access.can('view', undefined, field.key) ||
        access.excluded('view', field.key).length
      )
        return false;
    }
  }
  return true;
}

export async function handleRemoval(
  authority: ExtensionAuthority,
  actor: string,
  input: RemovalRequest | RemovalApply,
  connection?: string
): Promise<RemovalReply> {
  const {
    workspaceId: w,
    extensionId: e,
    type,
    task,
    version: requested,
    authority: lease,
  } = input;
  const { id, expected } = task;
  const scope = scopeOf(input);
  const result = await authority.run<RemovalReply['result']>(
    actor,
    input,
    connection,
    async (tx, rights) => {
      if (!connection || !canRemove(rights, id)) return forbidden;
      const key = JSON.stringify([
        'remove',
        rights.identity,
        lease.enrollmentId,
        lease.policyVersion,
        type,
        requested,
        id,
        expected,
      ]);
      const apply = 'review' in input;
      const deadline = apply
        ? authority.consume(
            connection,
            rights.access.generation,
            key,
            input.review
          )
        : Math.min(rights.until, Date.now() + 120000);
      if (!deadline) return stale;
      // An older, omitted type may still contain references. Fail closed even
      // if this particular row has none, until an administrator reconciles it.
      const types = await tx.$queryRaw<
        { definition: unknown }[]
      >`SELECT definition FROM extension_record_types
     WHERE workspace_id=${w} AND extension_id=${e} ORDER BY type_id FOR SHARE`;
      let found = false;
      for (const stored of types) {
        const parsed = recordType.safeParse(stored.definition);
        if (!parsed.success) return version;
        const spec = parsed.data;
        if (
          spec.type !== type &&
          !spec.fields.some(f => f.targetType === type) &&
          !spec.relationships?.some(
            r => r.fromType === type || r.toType === type
          )
        )
          continue;
        const registered = rights.enrollment.definitions.find(
          d => d.type === spec.type
        );
        if (!registered || !sameDefinition(spec, registered)) return version;
        if (spec.type === type) found = true;
      }
      if (!found) return version;
      const [row] = await tx.$queryRaw<
        Stored[]
      >`SELECT record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at,octet_length(fields::text) AS bytes
      FROM extension_records WHERE ${scope} AND record_id=${id}::uuid FOR UPDATE`;
      if (!row) return { status: 'error', code: 'not_found' };
      if (row.revision !== expected) return stale;
      const before = readRow(row, rights.schema);
      if (
        !Object.keys(before.values).every(k =>
          rights.canSeeValue(k, before.values)
        )
      )
        return forbidden;
      const [incoming] = await tx.$queryRaw<
        { record_id: string }[]
      >`SELECT record_id FROM extension_record_references
     WHERE workspace_id=${w} AND extension_id=${e} AND target_type=${type} AND target_id=${id}::uuid LIMIT 1`;
      if (incoming || (await hasRecordEdges(tx, rights, id))) return conflict;
      if (!(await eventCapacity(tx, rights))) return limit;
      authority.checkDeadline(deadline);
      if (!apply) {
        const review = authority.reserve(
          connection,
          rights.access.generation,
          key,
          deadline
        );
        if (!review) return limit;
        const projected = rights.visible(before);
        if (projected.status !== 'ok') return forbidden;
        return {
          status: 'review',
          before: projected.record,
          review,
          validFor: Math.max(0, deadline - Date.now()),
        };
      }
      const removed =
        await tx.$executeRaw`DELETE FROM extension_records WHERE ${scope} AND record_id=${id}::uuid AND revision=${expected}::uuid`;
      if (removed !== 1) return stale;
      await tx.$executeRaw`INSERT INTO extension_record_removed(workspace_id,extension_id,type_id,record_id)
    VALUES(${w},${e},${type},${id}::uuid)`;
      await tx.$executeRaw`DELETE FROM extension_record_files WHERE ${scope} AND record_id=${id}::uuid`;
      await tx.$executeRaw`UPDATE extension_record_types SET size_bytes=size_bytes-${row.bytes} WHERE ${scope}`;
      await recordChange(tx, rights, before, undefined);
      authority.checkDeadline(deadline);
      return { status: 'removed', id };
    }
  );
  return {
    ...identityOf(input),
    type,
    authority: lease,
    version: requested,
    result,
  };
}
