import { z } from 'zod';

import { PluginError } from './errors';
import { validId } from './reviewed-note';
import { marks } from './text-marks';

const id = z.string().refine(validId);
const targets = z.array(id).max(32).optional();
const reference = z
  .object({
    kind: z.literal('reference'),
    docId: id,
    mode: z.enum(['page', 'edgeless']).optional(),
    blockIds: targets,
    elementIds: targets,
    commentId: id.optional(),
    title: z.string().max(512).optional(),
  })
  .strict();
const span = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('text'),
      text: z
        .string()
        .min(1)
        .max(10000)
        .regex(/^[^\r\n]+$/),
      style: marks.optional(),
    })
    .strict(),
  reference,
  z.object({ kind: z.literal('mention'), memberId: id }).strict(),
]);
export type CommentSpan = z.infer<typeof span>;
export type CommentText =
  | string
  | { paragraphs: CommentSpan[][]; complete?: boolean };
export type CommentBody = { paragraphs: CommentSpan[][]; complete: boolean };
export type CommentOp = {
  insert: string;
  attributes?: Record<string, unknown>;
};

const invalid = () =>
  new PluginError(
    'invalid',
    'Expected 1 to 10,000 characters in supported comment paragraphs'
  );
const MAX_RUNS = 1024,
  MAX_LINES = 512,
  MAX_TEXT = 10000;
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Convert the public format into the native editor operations. A caller can
 * only keep existing mentions on edit or insert separately approved ones. */
export function commentLines(
  input: CommentText,
  allowed: readonly string[] = []
): CommentOp[][] {
  if (typeof input === 'string') {
    if (!input.trim() || input.length > MAX_TEXT) throw invalid();
    const lines = input.split(/\r\n|\r|\n/);
    if (lines.length > MAX_LINES) throw invalid();
    return lines.map(line => (line ? [{ insert: line }] : []));
  }
  if (
    !input ||
    input.complete === false ||
    !Array.isArray(input.paragraphs) ||
    !input.paragraphs.length ||
    input.paragraphs.length > MAX_LINES
  )
    throw invalid();
  const remaining = [...allowed];
  let length = input.paragraphs.length - 1,
    count = 0,
    visible = false;
  const lines = input.paragraphs.map(line => {
    if (!Array.isArray(line) || (count += line.length) > MAX_RUNS)
      throw invalid();
    return line.map(raw => {
      const parsed = span.safeParse(raw);
      if (!parsed.success) throw invalid();
      const part = parsed.data;
      if (part.kind === 'text') {
        if ((length += part.text.length) > MAX_TEXT) throw invalid();
        if (part.text.trim()) visible = true;
        return { insert: part.text, attributes: part.style };
      }
      if (++length > MAX_TEXT) throw invalid();
      visible = true;
      if (part.kind === 'mention') {
        const index = remaining.indexOf(part.memberId);
        if (index < 0)
          throw new PluginError(
            'invalid',
            'A new mention needs a separate request'
          );
        remaining.splice(index, 1);
        return {
          insert: ' ',
          attributes: { mention: { member: part.memberId } },
        };
      }
      const { kind: _, docId: pageId, title, ...params } = part;
      return {
        insert: ' ',
        attributes: {
          reference: {
            type: 'LinkedPage',
            pageId,
            ...(title !== undefined && { title }),
            ...(Object.keys(params).length && { params }),
          },
        },
      };
    });
  });
  if (
    !visible ||
    new TextEncoder().encode(JSON.stringify(lines)).length > 65536
  )
    throw invalid();
  return lines;
}

export function checkCommentSize(snapshot: unknown) {
  if (new TextEncoder().encode(JSON.stringify(snapshot)).length > 98304)
    throw new PluginError('limit', 'Comment too large');
}

/** Never expose the temporary editor, opaque attributes, media records or
 * arbitrary snapshot properties. Unknown formatting makes replacement unsafe. */
export function commentContent(source: unknown) {
  const body: CommentBody = { paragraphs: [], complete: true };
  const mentions: string[] = [];
  const plain: string[] = [];
  let count = 0,
    length = 0,
    nodes = 0;
  let truncated = false;
  const visit = (block: unknown, depth: number) => {
    if (truncated) return;
    if (depth > 16 || ++nodes > MAX_RUNS || !record(block)) {
      body.complete = false;
      truncated = true;
      return;
    }
    const props = record(block.props) ? block.props : {};
    const delta =
      record(props.text) && Array.isArray(props.text.delta)
        ? props.text.delta
        : [];
    const paragraph = block.flavour === 'affine:paragraph';
    // Replacement reconstructs a single note with ordinary paragraphs.
    // Other layouts remain readable but cannot be flattened through this API.
    if (
      !Array.isArray(block.children) ||
      !record(block.props) ||
      (depth === 0 &&
        (block.flavour !== 'affine:page' ||
          block.children.length !== 1 ||
          (record(props.title) &&
            Array.isArray(props.title.delta) &&
            props.title.delta.length))) ||
      (depth === 1 &&
        (block.flavour !== 'affine:note' || props.hidden === true)) ||
      (depth >= 2 &&
        (!paragraph ||
          depth !== 2 ||
          block.children.length ||
          !record(props.text) ||
          !Array.isArray(props.text.delta) ||
          Object.keys(props).some(
            key =>
              !['type', 'text', 'collapsed'].includes(key) &&
              props[key] !== undefined
          ) ||
          (props.collapsed !== undefined && props.collapsed !== false)))
    )
      body.complete = false;
    if (paragraph || delta.length) {
      if (body.paragraphs.length >= MAX_LINES) {
        body.complete = false;
        truncated = true;
        return;
      }
      if (
        !paragraph ||
        depth !== 2 ||
        (props.type !== undefined && props.type !== 'text')
      )
        body.complete = false;
      if (body.paragraphs.length && ++length > MAX_TEXT) body.complete = false;
      const line: CommentSpan[] = [];
      let words = '';
      for (const op of delta) {
        if (!record(op) || typeof op.insert !== 'string') {
          body.complete = false;
          continue;
        }
        if (++count > MAX_RUNS || (length += op.insert.length) > MAX_TEXT) {
          body.complete = false;
          truncated = true;
          break;
        }
        const text = op.insert;
        words += text;
        if (
          (op.attributes !== undefined && !record(op.attributes)) ||
          Object.keys(op).some(key => key !== 'insert' && key !== 'attributes')
        )
          body.complete = false;
        const attrs = record(op.attributes) ? op.attributes : {};
        if (record(attrs.mention) && validId(attrs.mention.member)) {
          if (
            Object.keys(attrs).length !== 1 ||
            text !== ' ' ||
            Object.keys(attrs.mention).some(key => key !== 'member')
          )
            body.complete = false;
          mentions.push(attrs.mention.member);
          line.push({ kind: 'mention', memberId: attrs.mention.member });
          continue;
        }
        const ref = attrs.reference;
        if (record(ref)) {
          const { type, pageId, title, params, ...other } = ref;
          const parsed = reference.safeParse({
            ...(record(params) ? params : {}),
            kind: 'reference',
            docId: pageId,
            ...(title !== undefined && { title }),
          });
          if (parsed.success) {
            if (
              Object.keys(attrs).length !== 1 ||
              type !== 'LinkedPage' ||
              text !== ' ' ||
              Object.keys(other).length ||
              (params !== undefined &&
                (!record(params) ||
                  ['kind', 'docId', 'title'].some(key =>
                    Object.hasOwn(params, key)
                  )))
            )
              body.complete = false;
            line.push(parsed.data);
            continue;
          }
        }
        const style: z.infer<typeof marks> = {};
        for (const [key, value] of Object.entries(attrs)) {
          const result = marks.safeParse({ [key]: value });
          if (!result.success || !Object.hasOwn(marks.shape, key))
            body.complete = false;
          else Object.assign(style, result.data);
        }
        if (!text || /[\r\n]/.test(text)) body.complete = false;
        if (text)
          line.push({
            kind: 'text',
            text,
            ...(Object.keys(style).length && { style }),
          });
      }
      plain.push(words);
      body.paragraphs.push(line);
    }
    if (Array.isArray(block.children))
      for (const child of block.children) {
        visit(child, depth + 1);
        if (truncated) break;
      }
  };
  visit(source, 0);
  if (!body.paragraphs.length) body.complete = false;
  return {
    body,
    text: plain.join('\n').trimEnd(),
    mentions: [...new Set(mentions)],
  };
}
