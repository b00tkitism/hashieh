import {
  type RecordData,
  type RecordIssue,
  type RecordRequest,
  type RecordResult,
  type RecordType,
  recordValues,
  relatedCondition,
  sameDefinition,
  validateRelationship,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { forbidden, type RecordRights, version } from './permissions';
import { inspectHierarchy } from './record-hierarchy';
import { scopeOf } from './record-store';

function references(spec: RecordType, row: RecordData) {
  return spec.fields.flatMap(f => {
    const value = row.values[f.key];
    return f.targetType && typeof value === 'string'
      ? [{ key: f.key, type: f.targetType, id: value }]
      : [];
  });
}

export async function inspectReferences(
  tx: Transaction,
  rights: RecordRights,
  row: RecordData,
  before?: RecordData
): Promise<RecordResult | undefined> {
  const { workspaceId: w, extensionId: e } = rights.identity;
  const refs = references(rights.schema, row).filter(
    ref =>
      ref.id !== before?.values[ref.key] ||
      relatedCondition(rights.schema, ref.key)
  );
  if (!refs.length) return;
  for (const { key, type, id } of refs) {
    const target = rights.related(type);
    const guard = relatedCondition(rights.schema, key);
    if (
      !rights.can('view', row.id, key) ||
      !target.can('view', id) ||
      (guard && !target.can('view', id, guard.targetField))
    )
      return forbidden;
  }
  const matches = await tx.$queryRaw<
    {
      type_id: string;
      record_id: string;
      fields: unknown;
      definition: RecordType;
    }[]
  >`
    SELECT r.type_id,r.record_id,r.fields,t.definition FROM extension_records r
    INNER JOIN extension_record_types t USING (workspace_id,extension_id,type_id)
    WHERE r.workspace_id=${w} AND r.extension_id=${e} AND (r.type_id,r.record_id) IN
      (${Prisma.join(refs.map(ref => Prisma.sql`(${ref.type},${ref.id}::uuid)`))})
    FOR SHARE OF r,t`;
  const issues: RecordIssue[] = [];
  for (const { key, type, id } of refs) {
    const target = matches.find(r => r.type_id === type && r.record_id === id);
    if (
      target &&
      !sameDefinition(rights.related(type).schema, target.definition)
    )
      return version;
    const issue = validateRelationship(
      rights.schema,
      key,
      target ? recordValues.parse(target.fields) : undefined
    );
    if (issue) issues.push(issue);
  }
  if (issues.length) return { status: 'invalid', issues };
  return inspectHierarchy(tx, rights, row, before);
}

export async function persistReferences(
  tx: Transaction,
  req: RecordRequest,
  spec: RecordType,
  row: RecordData
) {
  if (!spec.fields.some(f => f.targetType)) return;
  const { workspaceId: w, extensionId: e, type: t } = req;
  const refs = references(spec, row);
  const scope = scopeOf(req);
  await tx.$executeRaw`DELETE FROM extension_record_references WHERE ${scope} AND record_id=${row.id}::uuid`;
  if (refs.length)
    await tx.$executeRaw`INSERT INTO extension_record_references
    (workspace_id,extension_id,type_id,record_id,field_id,target_type,target_id)
    VALUES ${Prisma.join(refs.map(f => Prisma.sql`(${w},${e},${t},${row.id}::uuid,${f.key},${f.type},${f.id}::uuid)`))}`;
}
