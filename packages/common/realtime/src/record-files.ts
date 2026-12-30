import { z } from 'zod';

import { quotaMax, standardQuota } from './record-quota';
import {
  type RecordData,
  recordErrorCode,
  recordId,
  recordKey,
  recordScope,
  type RecordType,
} from './records';

// Inline bytes and individual socket messages retain the original ceiling.
// Local workspaces have no private object service.
export const fileLimit = standardQuota.fileSize;
export const filePartSize = 8 * 1024 ** 2;
export const maxFileSize = quotaMax.fileSize;
export const typeFileLimit = standardQuota.fileBytes;
export const typeFileCount = standardQuota.files;
export const fileLife = 15 * 60_000;
export const fileTransferMs = 30_000;
export const fileParts = (size: number) => Math.ceil(size / filePartSize);
export const partBytes = (size: number, index: number) =>
  Math.min(filePartSize, size - index * filePartSize);

export const contentType = z
  .string()
  .max(128)
  .regex(/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/);
const bytes = z
  .string()
  .min(4)
  .max(4 * Math.ceil(filePartSize / 3))
  .regex(/^[a-zA-Z0-9+/]+={0,2}$/)
  .refine(b => b.length % 4 === 0);
const contents = { mime: contentType, bytes };
const target = { id: recordId, field: recordKey };
const selected = { ...target, file: recordId };
const index = z.number().int().nonnegative().lt(fileParts(maxFileSize));
const manifest = {
  mime: contentType,
  size: z.number().int().positive().max(maxFileSize),
  hashes: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(fileParts(maxFileSize)),
};
export const fileTask = z.discriminatedUnion('action', [
  z.object({ ...target, action: z.literal('stage'), ...contents }).strict(),
  z
    .object({
      ...target,
      action: z.literal('begin'),
      ...manifest,
      size: manifest.size.gt(filePartSize),
    })
    .strict(),
  z.object({ ...selected, action: z.literal('part'), index, bytes }).strict(),
  z.object({ ...selected, action: z.literal('finish') }).strict(),
  z.object({ ...selected, action: z.literal('cancel') }).strict(),
  z
    .object({
      ...selected,
      action: z.enum(['read', 'export']),
      part: index.optional(),
    })
    .strict(),
]);
export type FileTask = z.infer<typeof fileTask>;
export type InlineFileTask = Extract<
  FileTask,
  { action: 'stage' | 'read' | 'export' }
>;
export const fileRequest = recordScope.extend({ task: fileTask });
export type FileRequest = z.infer<typeof fileRequest>;
export const fileResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
  z.object({ status: z.literal('staged'), file: recordId }).strict(),
  z
    .object({
      status: z.literal('upload'),
      file: recordId,
      next: z.number().int().min(0).max(fileParts(maxFileSize)),
    })
    .strict(),
  z.object({ status: z.literal('cancelled'), file: recordId }).strict(),
  z
    .object({ status: z.literal('manifest'), file: recordId, ...manifest })
    .strict(),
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
