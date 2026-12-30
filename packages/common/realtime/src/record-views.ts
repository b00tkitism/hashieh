import { z } from 'zod';

import {
  page,
  queryFields,
  type RecordPage,
  recordQuery,
  viewPageOptions,
} from './record-query';
import {
  recordErrorCode,
  recordId,
  recordKey,
  recordReview,
  recordScope,
  type RecordType,
} from './records';

export const maxSavedViews = 32;
const visibility = z.enum(['private', 'shared']);

// Never persist a continuation or authorization from a previous reader.
export const viewDefinition = z
  .object({
    name: z
      .string()
      .min(1)
      .max(128)
      .refine(
        name =>
          name === name.trim() &&
          !/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(name)
      ),
    visibility,
    layout: z.enum(['table', 'list', 'board', 'cards']),
    columns: z
      .array(recordKey)
      .min(1)
      .max(64)
      .refine(keys => new Set(keys).size === keys.length),
    query: recordQuery.omit({
      first: true,
      after: true,
      snapshot: true,
      groupFirst: true,
      groupAfter: true,
    }),
    default: z.boolean(),
  })
  .strict()
  .refine(
    value =>
      (value.layout !== 'board' || value.query.groupBy !== undefined) &&
      new TextEncoder().encode(JSON.stringify(value)).length <= 4096
  );
export type ViewDefinition = z.infer<typeof viewDefinition>;

export const savedView = z
  .object({
    id: recordId,
    version: recordId,
    definition: viewDefinition,
  })
  .strict();
export type StoredView = z.infer<typeof savedView>;

export function viewFields(spec: RecordType, value: ViewDefinition) {
  const keys = queryFields(spec, value.query);
  if (
    !keys ||
    !value.columns.every(column =>
      spec.fields.some(field => field.key === column)
    )
  )
    return;
  return [...new Set([...keys, ...value.columns])];
}

/** Reusing the regular query projects native rights first. A view can
 * further narrow the fields returned to those chosen by its owner. */
export function projectView(
  pageResult: RecordPage,
  value: ViewDefinition
): RecordPage {
  return {
    ...pageResult,
    items: pageResult.items.map(row => ({
      ...row,
      values: Object.fromEntries(
        Object.entries(row.values).filter(([key]) =>
          value.columns.includes(key)
        )
      ),
    })),
  };
}

export const viewChange = z
  .object({
    id: recordId,
    expected: recordId.nullable(),
    visibility,
    definition: viewDefinition.nullable(),
  })
  .strict()
  .refine(value =>
    value.definition
      ? value.definition.visibility === value.visibility
      : !!value.expected
  );
export type ViewChange = z.infer<typeof viewChange>;

export const viewTask = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z.object({ action: z.literal('get'), id: recordId }).strict(),
  z
    .object({
      action: z.literal('open'),
      id: recordId,
      page: viewPageOptions,
      expected: recordId.optional(),
    })
    .strict(),
  z.object({ action: z.literal('plan'), change: viewChange }).strict(),
]);
export const viewRequest = recordScope
  .extend({ task: viewTask })
  .refine(
    ({ task }) =>
      task.action !== 'open' ||
      !(task.page.after || task.page.snapshot || task.page.groupAfter) ||
      !!task.expected
  );
export const viewApply = recordScope.extend({
  task: z.object({ action: z.literal('commit'), change: viewChange }).strict(),
  review: recordReview,
});

export const viewReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('list'),
        views: z.array(savedView).max(maxSavedViews * 2),
      })
      .strict(),
    z.object({ status: z.literal('view'), view: savedView }).strict(),
    z.object({ status: z.literal('opened'), view: savedView, page }).strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        before: savedView.nullable(),
        validFor: z.number().int().min(0).max(120_000),
      })
      .strict(),
    z.object({ status: z.literal('saved'), view: savedView }).strict(),
    z.object({ status: z.literal('removed'), id: recordId }).strict(),
  ]),
});
export type ViewRequest = z.infer<typeof viewRequest>;
export type ViewApply = z.infer<typeof viewApply>;
export type ViewReply = z.infer<typeof viewReply>;
