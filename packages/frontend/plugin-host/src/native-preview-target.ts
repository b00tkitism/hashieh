import type * as Y from 'yjs';
import { z } from 'zod';

import { BlockTree } from './block-tree';
import { PluginError } from './errors';
import { copy, type Json } from './json';
import type { ReadableNote } from './note-reader';
import {
  type StructuredReference,
  structuredReference,
} from './record-references-live';
import { recordMaps } from './records';
import { validId } from './reviewed-note';

const id = z.string().refine(validId);
export const previewKey = z
  .string()
  .regex(/^[\p{L}\p{N}_.:-](?:[\p{L}\p{N}\p{M}_.:-]|\u200c|\u200d){0,127}$/u);
export const previewTarget = z.discriminatedUnion('kind', [
  structuredReference,
  z.object({ kind: z.literal('note'), docId: id }).strict(),
  z.object({ kind: z.literal('block'), docId: id, blockId: id }).strict(),
  z
    .object({
      kind: z.literal('record'),
      docId: id,
      blockId: id,
      key: previewKey,
    })
    .strict(),
]);
export type PreviewTarget = z.infer<typeof previewTarget>;

const missing = () =>
  new PluginError('not_found', 'Preview target unavailable');
const stale = () => new PluginError('stale', 'Preview target changed');
const limit = () => new PluginError('limit', 'Preview record is too large');

/** A record can outlive the version of the extension that wrote it. Inspect
 * only the selected entry and deliver a small detached JSON value. */
function snapshot(value: unknown): Json {
  let remaining = 65536;
  let nodes = 4096;
  function visit(item: unknown, depth: number) {
    if (--nodes < 0 || depth > 32) throw limit();
    if (item === null || typeof item === 'boolean' || typeof item === 'number')
      return;
    if (typeof item === 'string') {
      remaining -= item.length;
      if (remaining < 0) throw limit();
      return;
    }
    if (!item || typeof item !== 'object') throw missing();
    if (Array.isArray(item)) {
      if (item.length > nodes) throw limit();
      for (const entry of item) visit(entry, depth + 1);
      return;
    }
    if (
      Object.getPrototypeOf(item) !== Object.prototype &&
      Object.getPrototypeOf(item) !== null
    )
      throw missing();
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      remaining -= key.length;
      if (remaining < 0) throw limit();
      visit((item as Record<string, unknown>)[key], depth + 1);
    }
  }
  visit(value, 0);
  return copy(value) as Json;
}

/** Track the actual Yjs block and key write. A remove and recreate with the
 * same IDs, or a new value with the same JSON, is a different target. */
export function capturePreview(
  note: ReadableNote,
  target: Exclude<PreviewTarget, StructuredReference>,
  plugin: string
) {
  const { body } = note;
  const blocks = body.getMap<Y.Map<unknown>>('blocks');
  const tree = BlockTree.of(blocks);
  const page = tree.page;
  if (!page || body._transaction) throw missing();
  const root = blocks.get(page);
  if (!root) throw missing();
  const blockId = target.kind === 'note' ? page : target.blockId;
  const block = blocks.get(blockId);
  if (
    !block ||
    block.get('sys:id') !== blockId ||
    !tree.isIn(blockId, page, key => blocks.has(key))
  )
    throw missing();
  const map = () =>
    target.kind === 'record'
      ? recordMaps(body, 'ext:' + plugin, blockId).findLast(candidate =>
          candidate.has(target.key)
        )
      : undefined;
  const source = map();
  const item =
    target.kind === 'record' ? source?._map.get(target.key) : undefined;
  if (target.kind === 'record' && (!source || !item || item.deleted))
    throw missing();
  const check = () => {
    note.validate();
    if (
      body._transaction ||
      tree.page !== page ||
      blocks.get(page) !== root ||
      blocks.get(blockId) !== block ||
      block.get('sys:id') !== blockId ||
      !tree.isIn(blockId, page, key => blocks.has(key))
    )
      throw stale();
    if (
      target.kind === 'record' &&
      (item?.deleted ||
        map() !== source ||
        source?._map.get(target.key) !== item)
    )
      throw stale();
  };
  return {
    check,
    record() {
      check();
      if (target.kind !== 'record' || !source) throw missing();
      return snapshot(source.get(target.key));
    },
  };
}
