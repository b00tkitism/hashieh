import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
const marks = z
  .object({
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    code: z.boolean().optional(),
    link: z
      .string()
      .max(4096)
      .url()
      .regex(/^(?:https?:|mailto:)/i)
      .nullable()
      .optional(),
  })
  .strict();
const targets = z.array(id).max(32).optional();
const reference = z
  .object({
    type: z.literal('LinkedPage'),
    pageId: id,
    title: z.string().max(512).optional(),
    params: z
      .object({
        mode: z.enum(['page', 'edgeless']).optional(),
        blockIds: targets,
        elementIds: targets,
        commentId: id.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const operation = z.union([
  z
    .object({
      insert: z
        .string()
        .min(1)
        .max(10000)
        .regex(/^[^\r\n]+$/),
      attributes: marks.optional(),
    })
    .strict(),
  z
    .object({
      insert: z.literal(' '),
      attributes: z.union([
        z.object({ reference }).strict(),
        z.object({ mention: z.object({ member: id }).strict() }).strict(),
      ]),
    })
    .strict(),
]);

const block = z.object({
  id,
  type: z.literal('block'),
  version: z.number().int().positive(),
});
const paragraph = block
  .extend({
    flavour: z.literal('affine:paragraph'),
    props: z
      .object({
        type: z.literal('text'),
        collapsed: z.literal(false),
        text: z
          .object({
            '$blocksuite:internal:text$': z.literal(true),
            delta: z.array(operation).max(1024),
          })
          .strict(),
      })
      .strict(),
    children: z.tuple([]),
  })
  .strict();
const note = block
  .extend({
    flavour: z.literal('affine:note'),
    props: z.record(z.unknown()),
    children: z.array(paragraph).min(1).max(512),
  })
  .strict();
const page = block
  .extend({
    flavour: z.literal('affine:page'),
    props: z.record(z.unknown()),
    children: z.tuple([note]),
  })
  .strict();

// Only accept the paragraph format this endpoint can replace safely. Both
// native readers and the mention walker require a complete block tree.
export const paragraphSnapshot = z
  .object({
    type: z.literal('page'),
    meta: z.object({
      id,
      title: z.literal(''),
      tags: z.tuple([]),
      createDate: z.number(),
    }),
    blocks: page,
  })
  .strict()
  .refine(value => {
    if (Buffer.byteLength(JSON.stringify(value)) > 98304) return false;
    const root = value.blocks,
      note = root.children[0];
    const identifiers = new Set([root.id, note.id]);
    let visible = false,
      length = note.children.length - 1,
      count = 0;
    for (const child of note.children) {
      identifiers.add(child.id);
      for (const op of child.props.text.delta) {
        if (++count > 1024 || (length += op.insert.length) > 10000)
          return false;
        if (
          op.insert.trim() ||
          (op.attributes &&
            ('mention' in op.attributes || 'reference' in op.attributes))
        )
          visible = true;
      }
    }
    return visible && identifiers.size === note.children.length + 2;
  });
