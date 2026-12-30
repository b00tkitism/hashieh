import { z } from 'zod';

import { recordId, recordKey } from './records';

export const searchWord = z
  .string()
  .min(1)
  .max(256)
  .refine(s => !/[\0\ud800-\udfff]/u.test(s));
const scalar = z.union([
  z
    .string()
    .max(4096)
    .refine(s => !/[\0\ud800-\udfff]/u.test(s)),
  z.number().finite().min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  z.boolean(),
]);
export const filter = z.discriminatedUnion('op', [
  z.object({ field: recordKey, op: z.literal('empty') }).strict(),
  z
    .object({ field: recordKey, op: z.literal('contains'), value: searchWord })
    .strict(),
  z
    .object({
      field: recordKey,
      op: z.enum(['eq', 'lt', 'lte', 'gt', 'gte']),
      value: scalar,
    })
    .strict(),
]);
export type RecordFilter = z.infer<typeof filter>;

const direction = z.enum(['forward', 'reverse']);
const path = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('reference'),
      field: recordKey,
      direction,
      type: recordKey,
    })
    .strict(),
  z
    .object({
      kind: z.literal('edge'),
      owner: recordKey,
      key: recordKey,
      direction,
      type: recordKey,
    })
    .strict(),
  z
    .object({
      kind: z.literal('hierarchy'),
      direction: z.enum(['ancestors', 'descendants']),
      depth: z.number().int().min(1).max(8),
    })
    .strict(),
]);
export type RecordPath = z.infer<typeof path>;

export type RecordExpression =
  | RecordFilter
  | { op: 'id'; value: string }
  | { op: 'and' | 'or'; terms: RecordExpression[] }
  | { op: 'not'; term: RecordExpression }
  | { op: 'exists'; path: RecordPath; where?: RecordExpression };

// Bound links as well as fan-out and depth *before* recursive parsing.
// Only descend through child properties used by the discriminator below.
// This also rejects cycles and large shared subtrees in direct SDK calls.
function bounded(input: unknown) {
  let nodes = 0,
    paths = 0,
    steps = 0;
  function visit(value: unknown, depth: number): boolean {
    if (
      depth > 6 ||
      ++nodes > 32 ||
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value)
    )
      return false;
    const node = value as Record<string, unknown>;
    for (const key of Object.keys(node)) {
      if (!('value' in (Object.getOwnPropertyDescriptor(node, key) ?? {})))
        return false;
    }
    if (node.op === 'not') return visit(node.term, depth + 1);
    if (node.op === 'and' || node.op === 'or') {
      return (
        Array.isArray(node.terms) &&
        node.terms.length <= 8 &&
        node.terms.every(child => visit(child, depth + 1))
      );
    }
    if (node.op === 'exists') {
      const parsed = path.safeParse(node.path);
      if (!parsed.success || ++paths > 4) return false;
      steps += parsed.data.kind === 'hierarchy' ? parsed.data.depth : 1;
      return (
        steps <= 12 &&
        (node.where === undefined || visit(node.where, depth + 1))
      );
    }
    return true;
  }
  return visit(input, 1);
}

const expression: z.ZodType<RecordExpression> = z.lazy(() =>
  z.discriminatedUnion('op', [
    ...filter.options,
    z.object({ op: z.literal('id'), value: recordId }).strict(),
    z
      .object({
        op: z.enum(['and', 'or']),
        terms: z.array(expression).min(1).max(8),
      })
      .strict(),
    z.object({ op: z.literal('not'), term: expression }).strict(),
    z
      .object({ op: z.literal('exists'), path, where: expression.optional() })
      .strict(),
  ])
);
export const recordExpression = z
  .custom<RecordExpression>(bounded)
  .pipe(expression)
  .refine(
    value => new TextEncoder().encode(JSON.stringify(value)).length <= 16384
  );

export type RecordStep = Extract<RecordExpression, { op: 'exists' }>;
/** A nested existence predicate starts a fresh type and authorization scope. */
export function expressionScope(where?: RecordExpression) {
  const filters: RecordFilter[] = [];
  const paths: RecordStep[] = [];
  const ids: string[] = [];
  function collect(expr: RecordExpression): void {
    switch (expr.op) {
      case 'and':
      case 'or':
        return expr.terms.forEach(collect);
      case 'not':
        return collect(expr.term);
      case 'exists':
        paths.push(expr);
        return;
      case 'id':
        ids.push(expr.value);
        return;
      default:
        filters.push(expr);
    }
  }
  if (where) collect(where);
  return { filters, paths, ids };
}

const bucket = z.enum(['day', 'week', 'month', 'quarter', 'year']);
export const dimension = z.union([
  z.object({ field: recordKey, bucket: bucket.optional() }).strict(),
  z
    .object({
      clock: z.enum(['createdAt', 'updatedAt']),
      bucket,
      zone: z
        .string()
        .max(80)
        .regex(/^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){1,2})$/)
        .optional(),
    })
    .strict(),
]);
export type RecordDimension = z.infer<typeof dimension>;
