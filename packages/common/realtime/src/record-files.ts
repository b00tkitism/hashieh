import { z } from 'zod';

import {
  type RecordData,
  recordErrorCode,
  recordId,
  recordKey,
  recordScope,
  type RecordType,
} from './records';

export const fileLimit = 2 * 1024 * 1024;
export const typeFileLimit = 64 * 1024 * 1024;
export const typeFileCount = 512;
export const fileLife = 15 * 60_000;

export const contentType = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/);
const contents = {
  mime: contentType,
  bytes: z
    .string()
    .min(4)
    .max(4 * Math.ceil(fileLimit / 3))
    .regex(/^[a-zA-Z0-9+/]+={0,2}$/)
    .refine(b => b.length % 4 === 0),
};
const target = { id: recordId, field: recordKey };
export const fileTask = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('stage'), ...contents }).strict(),
  z
    .object({ ...target, action: z.enum(['read', 'export']), file: recordId })
    .strict(),
]);
export type FileTask = z.infer<typeof fileTask>;
export const fileRequest = recordScope.extend({ task: fileTask });
export type FileRequest = z.infer<typeof fileRequest>;
export const fileResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
  z.object({ status: z.literal('staged'), file: recordId }).strict(),
  z.object({ status: z.literal('file'), file: recordId, ...contents }).strict(),
]);
export type FileResult = z.infer<typeof fileResult>;
export const fileReply = recordScope.extend({ result: fileResult });
export type FileReply = z.infer<typeof fileReply>;

export function attachmentField(spec: RecordType, key: string) {
  return spec.fields.some(f => f.key === key && f.kind === 'attachment');
}

export function changedFiles(
  spec: RecordType,
  before: RecordData | undefined,
  next: RecordData
) {
  return spec.fields.flatMap(f => {
    if (f.kind !== 'attachment') return [];
    const old = before?.values[f.key],
      file = next.values[f.key];
    return old === file
      ? []
      : [
          {
            field: f.key,
            old: typeof old === 'string' ? old : undefined,
            file: typeof file === 'string' ? file : undefined,
          },
        ];
  });
}
