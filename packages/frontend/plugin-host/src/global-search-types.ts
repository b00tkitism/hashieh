import { z } from 'zod';

import { PluginError } from './errors';
import {
  type StructuredReference,
  structuredReference,
} from './record-references-live';
import { validId } from './reviewed-note';

const text = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine(
      value =>
        !!value.trim() &&
        !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
          value
        )
    );
const id = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const choice = z.object({ id, label: text(80) }).strict();
const distinct = (rows: { id: string }[]) =>
  new Set(rows.map(x => x.id)).size === rows.length;
const choices = (limit: number) =>
  z.array(choice).max(limit).refine(distinct).default([]);
const cursor = text(512);
const base = z
  .object({
    id,
    version: text(160),
    actions: choices(4),
    docIds: z.array(z.string().refine(validId)).max(8).default([]),
  })
  .strict();
const row = base.extend({
  title: text(240),
  preview: text(2048).optional(),
});
const result = z.union([row, base.extend({ reference: structuredReference })]);
export const pageSize = 10;
export const answer = z
  .object({
    items: z.array(result).max(pageSize).refine(distinct),
    nextCursor: cursor.optional(),
  })
  .strict();
export const options = z
  .object({
    query: text(1024),
    filter: id.optional(),
    cursor: cursor.optional(),
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();
export type GlobalQuery = z.infer<typeof options>;
export type ResultItem = z.infer<typeof row> & {
  reference?: StructuredReference;
};
export type ProviderRequest = Omit<GlobalQuery, 'signal'> & {
  workspace: string;
  limit: number;
  signal: AbortSignal;
};
type ActionRequest = {
  workspace: string;
  resultId: string;
  actionId: string;
  version: string;
  signal: AbortSignal;
};
type Provide = (request: ProviderRequest) => unknown;
type Run = (request: ActionRequest) => void | Promise<void>;
export const provider = z
  .object({
    id,
    label: text(80),
    filters: choices(12),
    provide: z.custom<Provide>(f => typeof f === 'function'),
    run: z.custom<Run>(f => typeof f === 'function').optional(),
  })
  .strict();
export type ResultProvider = z.infer<typeof provider>;
export const expired = () =>
  new PluginError('stale', 'Refresh the results and choose again');
