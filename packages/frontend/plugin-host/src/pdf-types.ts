import type * as Y from 'yjs';
import { z } from 'zod';

import { PluginError } from './errors';
import { inlineId } from './inline-types';
import { recordMaps } from './records';

export type Size = { width: number; height: number };
export const pdfOptions = z
  .object({
    signal: z.instanceof(AbortSignal).optional(),
  })
  .strict();
const coordinate = z.number().finite().min(0).max(100000);
const length = coordinate.positive();
const region = z
  .object({ x: coordinate, y: coordinate, width: length, height: length })
  .strict();
export type Region = z.infer<typeof region>;
const index = z.number().int().min(0).max(100000);
const fields = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    page: index,
    region,
    text: z
      .string()
      .min(1)
      .max(512)
      .refine(
        s =>
          !!s.trim() &&
          !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
            s
          )
      ),
    color: z.enum(['yellow', 'green', 'blue', 'pink']),
  })
  .strict();
export const stored = fields.extend({ version: z.string().uuid() });
export type Annotation = z.infer<typeof stored>;
const view = z
  .object({
    blockId: inlineId,
    viewerId: z.string().uuid(),
  })
  .strict();
export const address = view.extend({ page: index });
export const destination = address.extend({ region: region.optional() });
export const addition = view.extend(fields.shape);
export const removal = view.extend({ annotation: stored });
export const invalidPDF = () =>
  new PluginError('invalid', 'Invalid PDF target');
const noteLimit = 64;
const recordLimit = 8192;

// These are admission limits. Independent devices may each add their final
// entry before synchronizing. Keep a bounded recovery window for such merges.
// Retrying and removing an exact record never depend on that window.
export function allowNewAnnotation(
  body: Y.Doc,
  plugin: string,
  block: string,
  blob: string,
  page: number,
  size: Size
) {
  const count = recordMaps(body, 'ext:' + plugin, block).reduce(
    (n, map) => n + map.size,
    0
  );
  if (count >= recordLimit)
    throw new PluginError('limit', 'Too many block records');
  if (annotationsOn(body, plugin, block, blob, page, size).length >= noteLimit)
    throw new PluginError('limit', 'Too many annotations for this page');
}

export function inside(size: Size, area: Region) {
  return (
    area.x + area.width <= size.width + 0.000001 &&
    area.y + area.height <= size.height + 0.000001
  );
}

// Records are tied to both the block and its immutable source. Replacing the
// PDF must not display annotations written on the previous file.
const prefix = (blob: string, page: number) =>
  'pdf:' + blob.length + ':' + blob + ':' + page + ':';
export const annotationKey = (blob: string, page: number, id: string) =>
  prefix(blob, page) + id;

export function annotationsOn(
  body: Y.Doc,
  plugin: string,
  block: string,
  blob: string,
  page: number,
  size: Size
): Annotation[] {
  const values: Annotation[] = [];
  const start = prefix(blob, page);
  const maps = recordMaps(body, 'ext:' + plugin, block);
  let scanned = 0;
  for (const [index, map] of maps.entries()) {
    for (const [key, value] of map) {
      if (scanned++ >= 2 * recordLimit || values.length >= 2 * noteLimit) break;
      if (
        !key.startsWith(start) ||
        maps.some((other, i) => i > index && other.has(key))
      )
        continue;
      const note = stored.safeParse(value);
      if (
        note.success &&
        key === start + note.data.id &&
        note.data.page === page &&
        inside(size, note.data.region)
      )
        values.push(note.data);
    }
  }
  return values.sort(
    (a, b) =>
      a.region.y - b.region.y ||
      a.region.x - b.region.x ||
      a.id.localeCompare(b.id)
  );
}
