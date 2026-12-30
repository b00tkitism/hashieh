import type * as Y from 'yjs';
import { z } from 'zod';

import { PluginError } from './errors';
import { stableText } from './json';
import { validId } from './reviewed-note';
import { hasInlineObject } from './text-diff';

export const inlineId = z.string().refine(validId);
const label = (n: number) =>
  z
    .string()
    .min(1)
    .max(n)
    .refine(
      text =>
        !!text.trim() &&
        !/[\p{Cc}\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(text)
    );
const site = label(2048).refine(value => {
  if (!/^https:\/\/[^/?#\\\s@]+(?:[/?#][^\s\\]*)?$/u.test(value)) return false;
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      (value === url.href || value + '/' === url.href)
    );
  } catch {
    return false;
  }
});
const reference = z
  .object({
    kind: z.literal('reference'),
    pageId: inlineId,
    blockId: inlineId.optional(),
    mode: z.enum(['page', 'edgeless']).optional(),
    title: label(256).optional(),
  })
  .strict();
const formula = z
  .object({
    kind: z.literal('formula'),
    latex: z
      .string()
      .min(1)
      .max(10000)
      .refine(
        x =>
          !!x.trim() && !/[\0\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(x)
      ),
  })
  .strict();
const footnote = z
  .object({
    kind: z.literal('footnote'),
    label: label(128),
    reference: z.discriminatedUnion('type', [
      z.object({ type: z.literal('doc'), docId: inlineId }).strict(),
      z.object({ type: z.literal('attachment'), blobId: label(1024) }).strict(),
      z.object({ type: z.literal('url'), url: site }).strict(),
    ]),
  })
  .strict();

export const inlineValue = z.discriminatedUnion('kind', [
  reference,
  formula,
  footnote,
]);
export type InlineValue = z.infer<typeof inlineValue>;
const member = z
  .object({ member: inlineId, notification: inlineId.optional() })
  .strict();
export type MentionObject = {
  kind: 'mention';
  mention: z.infer<typeof member>;
};
export type InlinePosition = {
  offset: number;
  object: InlineValue | MentionObject | { kind: 'unavailable' };
};
const storedReference = z
  .object({
    type: z.literal('LinkedPage'),
    pageId: inlineId,
    title: label(256).optional(),
    params: z
      .object({
        mode: z.enum(['page', 'edgeless']).optional(),
        blockIds: z.array(inlineId).length(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const storedFootnote = z
  .object({
    label: label(128),
    reference: z.discriminatedUnion('type', [
      z.object({ type: z.literal('doc'), docId: inlineId }).strict(),
      z
        .object({
          type: z.literal('attachment'),
          blobId: label(1024),
          fileName: z.string().optional(),
          fileType: z.string().optional(),
        })
        .strict(),
      z
        .object({
          type: z.literal('url'),
          url: site,
          favicon: z.string().optional(),
          title: z.string().optional(),
          description: z.string().optional(),
        })
        .strict(),
    ]),
  })
  .strict();
const unsupported = () => ({ kind: 'unavailable' }) as const;

function decode(attrs: Record<string, unknown>): InlinePosition['object'] {
  const keys = ['reference', 'latex', 'mention', 'footnote'].filter(
    key => attrs[key] != null
  );
  if (keys.length !== 1) return unsupported();
  switch (keys[0]) {
    case 'mention': {
      const data = member.safeParse(attrs.mention);
      if (data.success) return { kind: 'mention', mention: data.data };
      break;
    }
    case 'latex': {
      const data = formula.safeParse({ kind: 'formula', latex: attrs.latex });
      if (data.success) return data.data;
      break;
    }
    case 'reference': {
      const data = storedReference.safeParse(attrs.reference);
      if (!data.success) break;
      const { pageId, params, title } = data.data;
      return {
        kind: 'reference',
        pageId,
        ...(params?.mode && { mode: params.mode }),
        ...(params?.blockIds && { blockId: params.blockIds[0] }),
        ...(title && { title }),
      };
    }
    case 'footnote': {
      const data = storedFootnote.safeParse(attrs.footnote);
      if (!data.success) break;
      const { reference: ref, label } = data.data;
      return {
        kind: 'footnote',
        label,
        reference:
          ref.type === 'doc'
            ? ref
            : ref.type === 'url'
              ? { type: 'url', url: ref.url }
              : { type: 'attachment', blobId: ref.blobId },
      };
    }
  }
  return unsupported();
}

export function inspectInline(text: Y.Text) {
  if (text.length > 65536)
    throw new PluginError('limit', 'Choose a shorter paragraph');
  const objects: InlinePosition[] = [];
  let offset = 0;
  for (const { insert, attributes } of text.toDelta()) {
    if (typeof insert !== 'string')
      throw new PluginError('unavailable', 'Unsupported inline embed');
    if (hasInlineObject(attributes)) {
      if (insert !== ' ')
        throw new PluginError('unavailable', 'Unsupported inline range');
      if (objects.length >= 256)
        throw new PluginError('limit', 'Too many inline objects');
      objects.push({ offset, object: decode(attributes) });
    }
    offset += insert.length;
  }
  return objects;
}

export function targetsOf(
  value: InlinePosition['object'] | undefined
): string[] {
  if (value?.kind === 'reference') return [value.pageId];
  if (value?.kind === 'footnote' && value.reference.type === 'doc')
    return [value.reference.docId];
  return [];
}

export function siteOf(value: InlineValue) {
  if (value.kind === 'footnote' && value.reference.type === 'url')
    return value.reference.url;
  return undefined;
}

export type AttachmentInfo = { fileName: string; fileType?: string };
export function inlineMark(
  value: InlineValue,
  file?: AttachmentInfo
): Record<string, unknown> {
  switch (value.kind) {
    case 'formula':
      return { latex: value.latex };
    case 'reference': {
      const { pageId, blockId, mode, title } = value;
      const params = {
        ...(blockId && { blockIds: [blockId] }),
        ...(mode && { mode }),
      };
      return {
        reference: {
          type: 'LinkedPage',
          pageId,
          ...(title && { title }),
          ...((blockId || mode) && { params }),
        },
      };
    }
    case 'footnote':
      return {
        footnote: {
          label: value.label,
          reference: { ...value.reference, ...file },
        },
      };
  }
}

/** Equal neighbouring marks would coalesce into one native rendered object. */
export function checkNeighbours(
  objects: InlinePosition[],
  offset: number,
  update: boolean,
  value: InlineValue
) {
  if (
    objects.some(
      item =>
        (item.offset === offset - 1 ||
          item.offset === offset + (update ? 1 : 0)) &&
        stableText(item.object) === stableText(value)
    )
  )
    throw new PluginError(
      'invalid',
      'Separate identical inline objects with text'
    );
}
