import type { Transaction } from './authority';
import type { RecordRights } from './permissions';

/** Requiring visibility of the possible counterpart types before a removal
 * avoids using deletion as a probe for a hidden record relationship. */
export function canCheckRecordEdges(rights: RecordRights) {
  for (const owner of rights.enrollment.definitions) {
    for (const relation of owner.relationships ?? []) {
      if (
        relation.fromType !== rights.schema.type &&
        relation.toType !== rights.schema.type
      )
        continue;
      if (!rights.related(owner.type).can('view')) return false;
      for (const type of [relation.fromType, relation.toType]) {
        if (type) {
          const related = rights.related(type);
          if (!related.can('view') || related.excluded().length) return false;
        } else if (!rights.can('administer')) return false;
      }
    }
  }
  return true;
}

export async function hasRecordEdges(
  tx: Transaction,
  rights: RecordRights,
  id: string
) {
  const { workspaceId, extensionId } = rights.identity;
  const { type } = rights.schema;
  const [linked] = await tx.$queryRaw<{ edge_id: string }[]>`
    SELECT edge_id FROM extension_record_edges
    WHERE workspace_id=${workspaceId} AND extension_id=${extensionId}
      AND ((source_type=${type} AND source_id=${id}::uuid)
        OR (target_type=${type} AND target_id=${id}::uuid)) LIMIT 1`;
  return !!linked;
}
