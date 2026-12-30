import { guardedLink } from '@affine/realtime/record-approval';
import { edgeLimit } from '@affine/realtime/record-edges';

import type { Transaction } from './authority';
import { type RecordRights } from './permissions';
import { policies } from './record-guard-fields';
import { uuidSet } from './record-query-plan';
import { scopeOf } from './record-store';

// Changing the scope of a record also moves the owner of existing links.
// The recorded edge IDs bind those links even if someone unlinks and then
// recreates a connection with the same endpoints while the review is open.
export async function guardedTransfers(
  tx: Transaction,
  current: RecordRights,
  next: RecordRights,
  ids: readonly string[]
) {
  const { type, relationships } = current.schema;
  if (!relationships || !ids.length) return [];
  const transferred = ids.filter(
    id => current.scopeKey(id) !== next.scopeKey(id)
  );
  if (!transferred.length) return [];
  const scope = scopeOf({ ...current.identity, type });
  const links = await tx.$queryRaw<
    { id: string; key: string; from: unknown; to: unknown }[]
  >`
    SELECT edge_id AS id,relation_id AS key,source AS "from",target AS "to"
    FROM extension_record_edges WHERE ${scope}
      AND ((source_type=${type} AND source_id IN (${uuidSet(transferred)}))
        OR (target_type=${type} AND target_id IN (${uuidSet(transferred)})))
    ORDER BY edge_id LIMIT ${edgeLimit + 1} FOR SHARE`;
  if (links.length > edgeLimit) return;
  const moved = new Set(transferred);
  const guarded = [];
  for (const row of links) {
    const rules = relationships.find(rel => rel.key === row.key);
    if (!rules) return;
    const link = guardedLink.safeParse(row);
    // Scope approval rules can only name typed record-to-record links.
    if (!link.success) {
      if (rules.from === 'record' && rules.to === 'record') return;
      continue;
    }
    const ends = [link.data.from, link.data.to].filter(
      end => end.type === type && moved.has(end.id)
    );
    if (
      ends.some(end =>
        [current, next].some(rights =>
          policies(rights, end.id)?.some(
            rule =>
              rule.kind === 'approval' && rule.relationships?.includes(row.key)
          )
        )
      )
    )
      guarded.push(link.data);
  }
  return guarded;
}
