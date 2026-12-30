import {
  type ApprovalDetails,
  type ApprovalDraft,
  type ApprovalEffects,
  approvalEffects,
} from '@affine/realtime/record-approval';
import { type RecordValues, validateRecord } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { forbidden, limit, RecordRights, stale } from './permissions';
import type { ApprovalRow } from './record-approval-store';
import { guardedFields, policies } from './record-guard-fields';
import { guardedTransfers } from './record-guard-links';
import { uuidSet } from './record-query-plan';
import type { ScopeDirectory } from './record-scopes';
import { scopeOf } from './record-store';

type Target = ApprovalEffects['records'][number];
type File = ApprovalEffects['files'][number];
type Update = ApprovalDetails['updates'][number];
type Checked = { effects: ApprovalEffects | null; directory?: ScopeDirectory };
type Failure = typeof forbidden | typeof stale | typeof limit;
const keyOf = (type: string, id: string) => type + '/' + id;

export function inDirectory(
  rights: RecordRights,
  directory: ScopeDirectory | undefined
) {
  if (rights.access.scopes === directory) return rights;
  return new RecordRights(
    rights.identity,
    { ...rights.access, scopes: directory },
    rights.enrollment,
    rights.schema
  );
}

// A staged file is private to the requester. The reviewer sees its immutable
// identity, length, media type and digest. Never release the content, extend
// its lifetime, or publish the file outside the final approved transaction.
async function describeFiles(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  files: Pick<File, 'field' | 'file' | 'id' | 'kind'>[]
): Promise<File[] | Failure> {
  if (!files.length) return [];
  if (files.length > 64) return limit;
  const scope = scopeOf({ ...rights.identity, type: rights.schema.type });
  const found = await tx.$queryRaw<
    (Omit<File, 'kind'> & { active: boolean; staged: boolean })[]
  >`
    SELECT record_id AS id, field_id AS field, file_id AS file, mime,
      COALESCE(object_size, octet_length(content)) AS bytes,
      COALESCE(object_sha256, encode(sha256(content),'hex')) AS sha256,
      expires_at IS NULL AS active,
      (expires_at IS NOT NULL AND expires_at>clock_timestamp() AND expires_at>=${new Date(row.draft.expiresAt)}
       AND actor_id=${row.requester} AND enrollment_id=${rights.enrollment.enrollmentId}::uuid
       AND policy_revision=${rights.enrollment.policyVersion}::uuid
       AND permission_generation=${rights.access.generation}) AS staged
    FROM extension_record_files WHERE ${scope}
      AND (content IS NOT NULL OR object_sha256 IS NOT NULL)
      AND file_id IN (${Prisma.join(files.map(f => Prisma.sql`${f.file}::uuid`))})
    FOR SHARE`;
  const result: File[] = [];
  for (const item of files) {
    const value = found.find(
      r => r.id === item.id && r.field === item.field && r.file === item.file
    );
    if (!value || !(item.kind === 'after' ? value.staged : value.active))
      return stale;
    result.push({
      ...item,
      mime: value.mime,
      bytes: value.bytes,
      sha256: value.sha256,
    });
  }
  return result;
}

function extendedDraft(rights: RecordRights, draft: ApprovalDraft) {
  const { fields, scope, hierarchy, checks } = rights.schema;
  return (
    !!draft.relationships ||
    draft.updates.some(
      u =>
        policies(rights, u.id)?.some(
          rule =>
            rule.kind === 'approval' &&
            rule.when &&
            rule.fields.some(k =>
              fields.some(
                f => f.key === k && (f.targetType || f.kind === 'attachment')
              )
            )
        ) ||
        fields.some(
          f =>
            (Object.hasOwn(u.values, f.key) &&
              (f.kind === 'reference' ||
                f.kind === 'attachment' ||
                (scope?.field === f.key && u.version !== null) ||
                hierarchy?.order === f.key)) ||
            checks?.rules.some(
              rule => rule.kind === 'related' && rule.field === f.key
            )
        )
    )
  );
}

// Capture the state before any write, including original reference targets,
// both containment paths and all descendants that can inherit new access.
// A plan that cannot be shown completely is rejected. Ordering is canonical
// so row order and JSONB property order never affect a later comparison.
export async function inspectEffects(
  tx: Transaction,
  rights: RecordRights,
  row: ApprovalRow,
  updates: Update[],
  full: Map<string, RecordValues>
): Promise<Checked | Failure> {
  const {
    schema,
    identity: { workspaceId: w, extensionId: e },
  } = rights;
  const { type, scope } = schema;
  const original = rights.access.scopes;
  let directory = original;
  if (!extendedDraft(rights, row.draft)) return { effects: null, directory };
  const known = new Set(rights.enrollment.definitions.map(d => d.type));
  const targets = new Map<string, Pick<Target, 'id' | 'type'>>();
  const files: Pick<File, 'field' | 'file' | 'id' | 'kind'>[] = [];
  const descendants = new Set<string>();
  const add = (type: string, id: string) =>
    targets.set(keyOf(type, id), { type, id });
  const references: NonNullable<ApprovalEffects['references']> = [];
  const transferred = new Set<string>();
  const captured = new Map<string, Set<string>>();
  const retain = (id: string, field: string, value: unknown) => {
    if (typeof value !== 'string') return;
    const def = schema.fields.find(f => f.key === field);
    const seen = captured.get(id) ?? new Set<string>();
    if (seen.has(field)) return;
    seen.add(field);
    captured.set(id, seen);
    if (def?.targetType) {
      add(def.targetType, value);
      references.push({ id, field, target: value });
    }
    if (def?.kind === 'attachment')
      files.push({ id, field, file: value, kind: 'retained' });
  };
  for (const { id, values } of updates) {
    add(type, id);
    const before = full.get(id);
    const next = validateRecord(schema, values, before ?? {});
    if (next.issues.length) return forbidden;
    const prior = directory;
    if (scope) {
      const proposal = directory?.propose(schema, { id, values: next.values });
      if (!proposal) return forbidden;
      directory = proposal.next;
      for (const child of proposal.affected) {
        if (child !== id) descendants.add(child);
        add(type, child);
        if (targets.size > 256) return limit;
        if (
          original?.has(type, child) &&
          prior?.has(type, child) &&
          prior.resolve(type, child)?.key !==
            directory.resolve(type, child)?.key
        )
          transferred.add(child);
      }
    }
    const candidate = inDirectory(rights, directory);
    const guarded = new Set<string>();
    for (const rule of policies(candidate, id) ?? []) {
      if (rule.kind !== 'approval') continue;
      for (const field of guardedFields(
        rule,
        candidate,
        next.values,
        before,
        !before || transferred.has(id),
        transferred.has(id)
      ))
        guarded.add(field);
    }
    for (const f of schema.fields) {
      const field = f.key;
      const old = before?.[field],
        value = next.values[field];
      const related = schema.checks?.rules.some(
        r => r.kind === 'related' && r.field === field
      );
      const placement =
        schema.hierarchy?.parent === field &&
        Object.hasOwn(values, schema.hierarchy.order);
      const explicit = Object.hasOwn(values, field);
      if (
        !explicit &&
        !related &&
        !placement &&
        !guarded.has(field) &&
        !transferred.has(id)
      )
        continue;
      if (f.targetType) {
        if (typeof old === 'string') add(f.targetType, old);
        if (typeof value === 'string') add(f.targetType, value);
      }
      if (old === value) {
        if (!explicit || guarded.has(field) || transferred.has(id))
          retain(id, field, old);
      } else if (f.kind === 'attachment') {
        if (typeof old === 'string')
          files.push({ id, field, file: old, kind: 'before' });
        if (typeof value === 'string')
          files.push({ id, field, file: value, kind: 'after' });
      }
    }
  }
  // An inherited transfer republishes every existing reference and file,
  // including values that did not appear in the requester's patch.
  // A patch to the child can precede the move of its parent. Revisit
  // unchanged cells once the complete transfer set is known.
  for (const { id, values } of updates) {
    const before = full.get(id);
    if (!before || !transferred.has(id)) continue;
    for (const f of schema.fields) {
      if (!Object.hasOwn(values, f.key) || before[f.key] === values[f.key])
        retain(id, f.key, before[f.key]);
    }
  }
  const inherited = [...transferred].filter(id => !full.has(id));
  if (inherited.length) {
    const same = scopeOf({ ...rights.identity, type });
    const rows = await tx.$queryRaw<{ id: string; fields: RecordValues }[]>`
      SELECT record_id AS id, fields FROM extension_records
      WHERE ${same} AND record_id IN (${uuidSet(inherited)}) ORDER BY record_id FOR SHARE`;
    if (rows.length !== inherited.length) return stale;
    for (const item of rows)
      for (const f of schema.fields) retain(item.id, f.key, item.fields[f.key]);
  }
  const links = await guardedTransfers(
    tx,
    rights,
    inDirectory(rights, directory),
    [...transferred]
  );
  if (!links) return forbidden;
  if (references.length > 256) return limit;
  for (const edge of links)
    for (const end of [edge.from, edge.to]) {
      if (!known.has(end.type)) return forbidden;
      add(end.type, end.id);
    }
  for (const edge of row.draft.relationships ?? []) {
    if (edge.type !== type) return forbidden;
    for (const end of [edge.from, edge.to]) {
      if (!known.has(end.type)) return forbidden;
      add(end.type, end.id);
    }
  }
  if (!targets.size || targets.size > 256) return limit;
  // Resolve both paths for the direct targets before adding their ancestors.
  const directTargets = [...targets.values()];
  for (const item of directTargets) {
    for (const dir of [original, directory]) {
      for (const ancestor of dir?.resolve(item.type, item.id)?.path ?? []) {
        add(item.type, ancestor);
        if (targets.size > 256) return limit;
      }
    }
  }
  const list = [...targets.values()].sort((a, b) =>
    keyOf(a.type, a.id) < keyOf(b.type, b.id) ? -1 : 1
  );
  const versions = await tx.$queryRaw<
    { type: string; id: string; version: string }[]
  >`
    SELECT type_id AS type,record_id AS id,revision AS version FROM extension_records
    WHERE workspace_id=${w} AND extension_id=${e} AND (type_id,record_id) IN
      (${Prisma.join(list.map(t => Prisma.sql`(${t.type},${t.id}::uuid)`))}) FOR SHARE`;
  const records: Target[] = [];
  for (const item of list) {
    const { id } = item;
    const creating =
      item.type === type &&
      updates.some(u => u.id === id && u.version === null);
    const source = original?.resolve(item.type, id)?.key;
    const destination = directory?.resolve(item.type, id)?.key;
    if (!creating && !rights.related(item.type).can('view', id))
      return forbidden;
    const version =
      versions.find(r => r.type === item.type && r.id === id)?.version ?? null;
    if (creating !== (version === null)) return stale;
    records.push({
      ...item,
      version,
      ...(source ? { source } : {}),
      ...(destination ? { destination } : {}),
      ...(item.type === type && descendants.has(id)
        ? { inherited: true as const }
        : {}),
    });
  }
  for (const edge of row.draft.relationships ?? []) {
    for (const end of [edge.from, edge.to])
      if (
        records.find(r => r.type === end.type && r.id === end.id)?.version !==
        end.expected
      )
        return stale;
  }
  const metadata = await describeFiles(tx, rights, row, files);
  if (!Array.isArray(metadata)) return metadata;
  const effects = approvalEffects.parse({
    records,
    files: metadata,
    ...(links.length ? { links } : {}),
    ...(references.length ? { references } : {}),
  });
  if (Buffer.byteLength(JSON.stringify(effects)) > 96 * 1024) return limit;
  return { effects, directory };
}

// Reviewers need approval on every changed row, not write or share rights
// as the requester. Merely referencing another record needs visibility only.
export function mayInspectEffects(
  access: RecordRights,
  row: ApprovalRow,
  directory: ScopeDirectory | undefined
) {
  const effects = row.effects;
  if (!effects) return true;
  const next = inDirectory(access, directory);
  const owner = access.identity.accountId === row.requester;
  for (const target of effects.records) {
    const { type, id, source, destination, inherited, version } = target;
    const edited =
      type === access.schema.type
        ? row.draft.updates.find(item => item.id === id)
        : undefined;
    const end =
      type === access.schema.type &&
      row.draft.relationships?.some(edge =>
        [edge.from, edge.to].some(item => item.type === type && item.id === id)
      );
    const checks = version === null ? [next] : [access, next];
    for (const context of checks) {
      const rights = context.related(type);
      if (!rights.can('view', id)) return false;
      const scope = rights.schema.scope;
      if (
        scope &&
        (source || destination) &&
        !rights.can('view', id, scope.field)
      )
        return false;
      const hierarchy = rights.schema.hierarchy;
      if (
        scope?.inherit &&
        hierarchy &&
        (rights.access.scopes?.resolve(type, id)?.path.length ?? 0) > 1 &&
        !rights.can('view', id, hierarchy.parent)
      )
        return false;
      if (type === access.schema.type) {
        for (const item of [...effects.files, ...(effects.references ?? [])]) {
          if (item.id === id && !rights.can('view', id, item.field))
            return false;
        }
      }
      if (edited || inherited || end) {
        if (!owner && !rights.can('approve', id)) return false;
        if (
          edited &&
          Object.keys(edited.values).some(
            key =>
              !rights.can('view', id, key) ||
              (!owner && !rights.can('approve', id, key))
          )
        )
          return false;
        if (
          scope &&
          version !== null &&
          source !== destination &&
          !owner &&
          !rights.can('approve', id, scope.field)
        )
          return false;
      }
    }
  }
  return true;
}
