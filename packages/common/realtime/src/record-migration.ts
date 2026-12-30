import { z } from 'zod';

import type { RecordExpression } from './record-query';
import { quotaMax } from './record-quota';
import { viewDefinition, viewFields } from './record-views';
import {
  type RecordData,
  recordErrorCode,
  recordKey,
  recordReview,
  recordScope,
  type RecordType,
  type RecordValues,
  validateChanges,
  validateRecord,
} from './records';

export const migrationReviewMs = 120_000;
export const migrationPublishMs = 300_000;
export const isLargeMigration = (total: number) => total > 50_000;
// Only the last call rewrites the table. The server derives this from its
// ledger and the host from the last acknowledged progress, including resume.
export const migrationStepMs = (total: number, completed: number) =>
  isLargeMigration(total) && completed === total
    ? migrationPublishMs
    : migrationReviewMs;
export const migrationPage = 50;
// Validation transfers only progress and a fresh review ticket. Keep the
// server's working set bounded without 10,000 round trips for a large type.
export const migrationBatchSize = (total: number) =>
  isLargeMigration(total) ? 500 : migrationPage;
export const migrationLimit = 2048;
export const migrationRename = z
  .object({ from: recordKey, to: recordKey })
  .strict();
export const migrationSpec = z
  .object({
    direction: z.enum(['upgrade', 'rollback']),
    fromVersion: recordScope.shape.version,
    renames: z.array(migrationRename).max(32),
  })
  .strict()
  .refine(
    ({ renames }) =>
      new Set(renames.map(x => x.from)).size === renames.length &&
      new Set(renames.map(x => x.to)).size === renames.length &&
      renames.every(x => x.from !== x.to)
  );
export type MigrationSpec = z.infer<typeof migrationSpec>;
export const migrationRequest = recordScope.extend({
  task: z
    .object({ action: z.literal('migration-review'), spec: migrationSpec })
    .strict(),
});
export const migrationApply = recordScope.extend({
  task: z
    .object({ action: z.literal('migration-step'), spec: migrationSpec })
    .strict(),
  review: recordReview,
});
export type MigrationRequest = z.infer<typeof migrationRequest>;
export type MigrationApply = z.infer<typeof migrationApply>;
const count = z.number().int().min(0).max(quotaMax.rows);
const progress = { total: count, completed: count };
export const migrationResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
  z
    .object({
      status: z.literal('preview'),
      ...progress,
      optional: z.array(recordKey).max(32),
      review: recordReview,
    })
    .strict(),
  z
    .object({
      status: z.literal('validated'),
      ...progress,
      review: recordReview,
    })
    .strict(),
  z.object({ status: z.literal('complete'), ...progress }).strict(),
]);
export type MigrationResult = z.infer<typeof migrationResult>;
export const migrationReply = recordScope.extend({ result: migrationResult });
export type MigrationReply = z.infer<typeof migrationReply>;

export type MigrationPlan = {
  source: RecordType;
  target: RecordType;
  names: Map<string, string>;
  optional: string[];
};

/** A migration preserves existing types, constraints and access rules. Only
 * field identifiers, independent optional additions and ordering may change.
 * Rollback additionally needs the previous committed ledger entry. */
export function migrationPlan(
  source: RecordType,
  target: RecordType,
  spec: MigrationSpec
): MigrationPlan | undefined {
  const rollback = spec.direction === 'rollback';
  if (
    source.type !== target.type ||
    source.version !== spec.fromVersion ||
    (rollback
      ? source.version <= target.version
      : source.version >= target.version) ||
    source.sequence !== target.sequence ||
    JSON.stringify(source.scope) !== JSON.stringify(target.scope) ||
    JSON.stringify(source.relationships) !==
      JSON.stringify(target.relationships) ||
    source.read !== target.read ||
    source.write !== target.write
  )
    return;
  const before = new Map(source.fields.map(field => [field.key, field]));
  const after = new Map(target.fields.map(field => [field.key, field]));
  const names = new Map(spec.renames.map(({ from, to }) => [from, to]));
  const rename = (key: string) => names.get(key) ?? key;
  if (source.scope && rename(source.scope.field) !== source.scope.field) return;
  if (
    source.scope?.inherit &&
    source.hierarchy?.parent !== target.hierarchy?.parent
  )
    return;
  // A rename can preserve an existing tree. Adopting arbitrary references
  // as parents would bypass the checks for cycles in ordinary writes.
  if (
    source.hierarchy
      ? rename(source.hierarchy.parent) !== target.hierarchy?.parent ||
        rename(source.hierarchy.order) !== target.hierarchy?.order
      : !!target.hierarchy
  )
    return;
  for (const [from, to] of names)
    if (
      !before.has(from) ||
      before.has(to) ||
      !after.has(to) ||
      after.has(from)
    )
      return;
  const mapped = new Set<string>();
  const optional: string[] = [];
  for (const field of source.fields) {
    const key = rename(field.key);
    const next = after.get(key);
    if (!next) {
      if (!rollback || field.required) return;
      optional.push(key);
    } else {
      if (field.custom || next.custom) {
        if (
          key !== field.key ||
          !field.custom ||
          !next.custom ||
          JSON.stringify({ ...field, custom: next.custom }) !==
            JSON.stringify(next)
        )
          return;
      } else if (JSON.stringify({ ...field, key }) !== JSON.stringify(next))
        return;
      mapped.add(key);
    }
  }
  for (const field of target.fields) {
    if (mapped.has(field.key)) continue;
    if (rollback || field.required) return;
    optional.push(field.key);
  }
  const rules = source.checks?.rules.map(rule => {
    const field = rename(rule.field);
    if (rule.kind === 'requiredIf')
      return { ...rule, field, when: rename(rule.when) };
    if (
      rule.kind === 'related' &&
      before.get(rule.field)?.targetType === source.type
    )
      return { ...rule, field, targetField: rename(rule.targetField) };
    return { ...rule, field };
  });
  if (JSON.stringify(rules) !== JSON.stringify(target.checks?.rules)) return;
  return { source, target, names, optional };
}

/** Other stored types may have disappeared from the new enrollment. A
 * single-type migration cannot amend their related-field conditions. */
export function preservesRelationTargets(
  plan: MigrationPlan,
  other: RecordType
) {
  if (other.type === plan.source.type) return true;
  for (const rule of other.checks?.rules ?? []) {
    if (rule.kind !== 'related') continue;
    const link = other.fields.find(field => field.key === rule.field);
    if (link?.targetType !== plan.source.type) continue;
    const target = plan.target.fields.find(
      field => field.key === rule.targetField
    );
    if (
      target?.kind !== 'choice' ||
      !rule.oneOf.every(value => target.options?.includes(value))
    )
      return false;
  }
  return true;
}

const bytes = new TextEncoder();
export function migratedRow(
  plan: MigrationPlan,
  row: RecordData,
  revision: string
): RecordData | undefined {
  if (
    row.type !== plan.source.type ||
    row.schemaVersion !== plan.source.version ||
    validateRecord(plan.source, row.values).issues.length
  )
    return;
  const values: RecordValues = Object.fromEntries(
    Object.entries(row.values).map(([key, value]) => [
      plan.names.get(key) ?? key,
      value,
    ])
  );
  // In particular, rollback must never drop an added field containing data.
  if (
    validateRecord(plan.target, values).issues.length ||
    validateChanges(plan.target, 'admin', values, values).length ||
    bytes.encode(JSON.stringify(values)).length > 32768
  )
    return;
  return {
    ...row,
    version: revision,
    schemaVersion: plan.target.version,
    values,
  };
}
/** Rewrite only typed field positions, never filter literals or labels. */
export function migratedView(
  plan: MigrationPlan,
  raw: unknown,
  root = plan.source
) {
  const view = viewDefinition.safeParse(raw);
  if (!view.success || !viewFields(root, view.data)) return;
  const local = root.type === plan.source.type;
  const targets = new Set(plan.target.fields.map(f => f.key));
  let dropped = false;
  const mapField = (key: string) => {
    const next = plan.names.get(key) ?? key;
    if (!targets.has(next)) dropped = true;
    return next;
  };
  const rename = (key: string) => (local ? mapField(key) : key);
  const { columns, query } = view.data;
  function rewrite(e: RecordExpression, type: string): RecordExpression {
    const mapped = (field: string) =>
      type === plan.source.type ? mapField(field) : field;
    switch (e.op) {
      case 'and':
      case 'or':
        return { ...e, terms: e.terms.map(child => rewrite(child, type)) };
      case 'not':
        return { ...e, term: rewrite(e.term, type) };
      case 'id':
        return e;
      case 'exists': {
        const path = e.path;
        const target = path.kind === 'hierarchy' ? type : path.type;
        const source = path.direction === 'reverse' ? target : type;
        return {
          ...e,
          path:
            path.kind === 'reference' && source === plan.source.type
              ? { ...path, field: mapField(path.field) }
              : path,
          ...(e.where ? { where: rewrite(e.where, target) } : {}),
        };
      }
      default:
        return { ...e, field: mapped(e.field) };
    }
  }
  const result = viewDefinition.safeParse({
    ...view.data,
    columns: columns.map(rename),
    query: {
      ...query,
      ...(query.where ? { where: rewrite(query.where, root.type) } : {}),
      ...(query.grouping
        ? {
            grouping: query.grouping.map(d =>
              'field' in d ? { ...d, field: rename(d.field) } : d
            ),
          }
        : {}),
      ...(query.filters
        ? {
            filters: query.filters.map(f => ({ ...f, field: rename(f.field) })),
          }
        : {}),
      ...(query.search
        ? {
            search: {
              ...query.search,
              fields: query.search.fields.map(rename),
            },
          }
        : {}),
      ...(query.sort
        ? { sort: { ...query.sort, by: rename(query.sort.by) } }
        : {}),
      ...(query.groupBy ? { groupBy: rename(query.groupBy) } : {}),
      ...(query.measure ? { measure: rename(query.measure) } : {}),
    },
  });
  return !dropped &&
    result.success &&
    viewFields(local ? plan.target : root, result.data)
    ? result.data
    : undefined;
}
/** Matching endpoint schemas alone cannot prove which of two identically
 * typed fields held a value. Rollback must reverse the committed pairs. */
export function reversesMigration(plan: MigrationPlan, raw: unknown) {
  const prior = z.array(migrationRename).max(32).safeParse(raw);
  return (
    prior.success &&
    prior.data.length === plan.names.size &&
    new Set(prior.data.map(pair => pair.to)).size === plan.names.size &&
    prior.data.every(({ from, to }) => plan.names.get(to) === from)
  );
}
