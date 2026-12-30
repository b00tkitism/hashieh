import * as Y from 'yjs';
import { z } from 'zod';

import { PluginError } from './errors';

export const maxAnchors = 128;
export const maxText = 65536;
export const anchorId = z.string().uuid();
export const anchorBlock = z
  .string()
  .regex(/^[A-Za-z0-9._~-]{1,512}$/)
  .refine(id => id !== '.' && id !== '..');
const index = z.number().int().min(0).max(maxText);
const size = z.number().int().min(1).max(maxText);
const range = { offset: index, length: size };
const coordinate = z.number().finite().min(-1e9).max(1e9);
const distance = z.number().positive().max(1e9);
const rectangle = z
  .object({ x: coordinate, y: coordinate, w: distance, h: distance })
  .strict();
const box = z.tuple([coordinate, coordinate, distance, distance]);
const region = { elementId: anchorBlock, bounds: rectangle };
const block = z
  .object({ kind: z.literal('block'), blockId: anchorBlock })
  .strict();
const text = z
  .object({ kind: z.literal('text'), blockId: anchorBlock, ...range })
  .strict();
const area = z.object({ kind: z.literal('region'), ...region }).strict();
export const anchorTarget = z.discriminatedUnion('kind', [block, text, area]);
export type AnchorTarget = z.infer<typeof anchorTarget>;

const unit = z.number().min(0).max(1);
const ratio = z
  .object({ x: unit, y: unit, w: unit.positive(), h: unit.positive() })
  .strict()
  .refine(
    r => r.x + r.w <= 1 + Number.EPSILON && r.y + r.h <= 1 + Number.EPSILON
  );
const part = { elementId: anchorBlock.optional(), ratio };
const clock = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const item = z.object({ client: clock, clock }).strict();
const simple = z.object({ kind: z.literal('block') }).strict();
const ambiguous = z.object({ kind: z.literal('ambiguous') }).strict();
const textPoint = z
  .object({ kind: z.literal('text'), ...range, start: item, end: item })
  .strict();
const regionPoint = z
  .object({
    kind: z.literal('region'),
    ...part,
    original: rectangle,
    owner: item,
  })
  .strict();
const current = z.discriminatedUnion('kind', [
  simple,
  ambiguous,
  textPoint,
  regionPoint,
]);
const place = z
  .object({
    parent: anchorBlock,
    index: clock,
    path: z.string().max(2048).optional(),
  })
  .strict();
const data = z
  .object({
    v: z.literal(1),
    home: place.nullable(),
    carrier: item,
    point: current,
  })
  .strict();
export const storedAnchor = z.preprocess(raw => {
  if (!(raw instanceof Y.Map)) return raw;
  const source = raw.get('value');
  if (raw.size === 1) return source;
  const base = data.safeParse(source);
  if (!base.success) return undefined;
  const { point } = base.data;
  // Overrides are untrusted synced values. The outer schema verifies them
  // again before any item ID is looked up in Yjs.
  if (raw.has('carrier')) base.data.carrier = raw.get('carrier');
  if (point.kind === 'text') {
    if (raw.has('start')) point.start = raw.get('start');
    if (raw.has('end')) point.end = raw.get('end');
  } else if (point.kind === 'region' && raw.has('owner'))
    point.owner = raw.get('owner');
  return base.data;
}, data);
/** Rebinding restored item IDs must leave the outer entry intact for Undo
 * of creation and deletion. Keep each endpoint in an independent key. */
export function anchorRecord(value: StoredAnchor) {
  return new Y.Map<unknown>([['value', value]]);
}
/** No note or parent IDs, text, actor clocks or author data cross a transfer. */
export const anchorTransfer = z
  .object({
    v: z.literal(1),
    point: z.discriminatedUnion('kind', [
      simple,
      ambiguous,
      z.object({ kind: z.literal('text'), ...range, size }).strict(),
      z.object({ kind: z.literal('region'), ...part }).strict(),
    ]),
  })
  .strict();
export type StoredAnchor = z.infer<typeof storedAnchor>;
export type AnchorTransfer = z.infer<typeof anchorTransfer>;
export type AnchorPlace = z.infer<typeof place>;
type Item = z.infer<typeof item>;
type Rectangle = z.infer<typeof rectangle>;
type Block = Y.Map<unknown>;
export const anchorBlocks = (doc: Y.Doc) => doc.getMap<Block>('blocks');
export const invalidAnchor = () =>
  new PluginError('invalid', 'Invalid anchor or target');
export const anchorLimit = () =>
  new PluginError('limit', 'Anchor limit exceeded');

function identity(id: Y.ID | null | undefined): Item {
  if (!id) throw invalidAnchor();
  return { client: id.client, clock: id.clock };
}

/** Treat a replacement with a reused native ID as a different object. */
export function identifies(doc: Y.Doc, target: Block, id: Item) {
  const pos = new Y.RelativePosition(
    Y.createID(id.client, id.clock),
    null,
    null,
    0
  );
  return Object.is(
    Y.createAbsolutePositionFromRelativePosition(pos, doc)?.type,
    target
  );
}

function endpoints(text: Y.Text, offset: number, length: number) {
  const end = offset + length;
  if (text.length > maxText) throw anchorLimit();
  const value = text.toString();
  const splits = (i: number) =>
    i > 0 &&
    i < value.length &&
    value.charCodeAt(i) >= 0xdc00 &&
    value.charCodeAt(i) <= 0xdfff;
  if (
    value.length !== text.length ||
    end > value.length ||
    splits(offset) ||
    splits(end)
  )
    throw invalidAnchor();
  // Associate with the first and last included characters. Insertions
  // immediately outside the range do not become part of it.
  return {
    kind: 'text' as const,
    offset,
    length,
    start: identity(
      Y.createRelativePositionFromTypeIndex(text, offset, 0).item
    ),
    end: identity(Y.createRelativePositionFromTypeIndex(text, end, -1).item),
  };
}

function resolveIndex(doc: Y.Doc, text: Y.Text, id: Item, assoc: number) {
  const pos = new Y.RelativePosition(
    null,
    null,
    Y.createID(id.client, id.clock),
    assoc
  );
  const resolved = Y.createAbsolutePositionFromRelativePosition(pos, doc);
  if (resolved && Object.is(resolved.type, text)) return resolved.index;
  return undefined;
}

export function textOf(block: Block) {
  const value = block.get('prop:text');
  return value instanceof Y.Text ? value : undefined;
}

export function graphic(block: Block, id?: string) {
  if (!id) return block;
  if (block.get('sys:flavour') !== 'affine:surface') return undefined;
  const elements = block.get('prop:elements');
  const map = elements instanceof Y.Map && elements.get('value');
  const shape = map instanceof Y.Map && map.get(id);
  return shape instanceof Y.Map ? (shape as Block) : undefined;
}
function geometry(block: Block, id?: string) {
  const obj = graphic(block, id);
  const xywh = obj?.get(id ? 'xywh' : 'prop:xywh');
  if (!obj || typeof xywh !== 'string' || xywh.length > 256) return;
  try {
    const parsed = box.safeParse(JSON.parse(xywh));
    if (!parsed.success) return;
    const [x, y, w, h] = parsed.data;
    return { obj, frame: { x, y, w, h } };
  } catch {
    return;
  }
}
function relative(frame: Rectangle, r: Rectangle) {
  const result = ratio.safeParse({
    x: (r.x - frame.x) / frame.w,
    y: (r.y - frame.y) / frame.h,
    w: r.w / frame.w,
    h: r.h / frame.h,
  });
  if (!result.success) throw invalidAnchor();
  return result.data;
}
function resize(frame: Rectangle, r: Rectangle) {
  return rectangle.safeParse({
    x: frame.x + r.x * frame.w,
    y: frame.y + r.y * frame.h,
    w: r.w * frame.w,
    h: r.h * frame.h,
  }).data;
}
export function attachPoint(
  block: Block,
  id: string,
  target: AnchorTarget | AnchorTransfer['point']
): StoredAnchor['point'] {
  if (target.kind === 'block' || target.kind === 'ambiguous')
    return { kind: target.kind };
  if (target.kind === 'text') {
    const text = textOf(block);
    if (!text || ('size' in target && text.length !== target.size))
      throw invalidAnchor();
    return endpoints(text, target.offset, target.length);
  }
  // A block-backed element gets its ID from the carrier after duplication.
  // Shapes in a surface retain their own element IDs.
  const elementId =
    'bounds' in target && target.elementId === id
      ? undefined
      : target.elementId;
  const geometryOf = geometry(block, elementId);
  if (!geometryOf) throw invalidAnchor();
  const { obj, frame } = geometryOf;
  return {
    kind: 'region',
    original: frame,
    owner: identity(obj._item?.id),
    ...(elementId ? { elementId } : {}),
    ratio: 'bounds' in target ? relative(frame, target.bounds) : target.ratio,
  };
}

export function anchorValue(
  block: Block,
  home: AnchorPlace | null,
  point: StoredAnchor['point']
): StoredAnchor {
  return { v: 1, home, carrier: identity(block._item?.id), point };
}

type Location =
  | { status: 'attached' | 'moved'; target: AnchorTarget }
  | { status: 'deleted' | 'ambiguous' };
export function locatePoint(
  doc: Y.Doc,
  block: Block,
  blockId: string,
  record: StoredAnchor
): Location {
  const { point: p } = record;
  if (!identifies(doc, block, record.carrier)) return { status: 'deleted' };
  if (p.kind === 'ambiguous') return { status: 'ambiguous' };
  if (p.kind === 'block')
    return { status: 'attached', target: { kind: 'block', blockId } };
  if (p.kind === 'text') {
    const text = textOf(block);
    if (!text || text.length > maxText) return { status: 'ambiguous' };
    const offset = resolveIndex(doc, text, p.start, 0);
    const end = resolveIndex(doc, text, p.end, -1);
    if (offset === undefined || end === undefined)
      return { status: 'ambiguous' };
    if (offset >= end) return { status: 'deleted' };
    const length = end - offset;
    const value = text.toString();
    if (
      end > value.length ||
      value.length !== text.length ||
      /[\ud800-\udfff]/u.test(value.slice(offset, end))
    )
      return { status: 'ambiguous' };
    return {
      status: offset === p.offset && length === p.length ? 'attached' : 'moved',
      target: { kind: 'text', blockId, offset, length },
    };
  }
  const data = geometry(block, p.elementId);
  if (!data)
    return { status: graphic(block, p.elementId) ? 'ambiguous' : 'deleted' };
  if (!identifies(doc, data.obj, p.owner)) return { status: 'deleted' };
  const { frame: f } = data,
    { original: o } = p;
  const bounds = resize(f, p.ratio);
  if (!bounds) return { status: 'ambiguous' };
  const moved = f.x !== o.x || f.y !== o.y || f.w !== o.w || f.h !== o.h;
  return {
    status: moved ? 'moved' : 'attached',
    target: { kind: 'region', elementId: p.elementId ?? blockId, bounds },
  };
}
