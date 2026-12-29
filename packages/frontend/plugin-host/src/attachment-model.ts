import * as Y from 'yjs';
import { z } from 'zod';

import { BlockTree } from './block-tree';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

export const mediaKind = z.enum(['image', 'pdf', 'audio', 'video', 'file']);
export type AttachmentKind = z.infer<typeof mediaKind>;
export type AttachmentInfo = {
  workspaceId: string;
  docId: string;
  blockId: string;
  version: string;
  flavour: 'affine:image' | 'affine:attachment';
  kind: AttachmentKind;
  viewer: 'image' | 'pdf' | 'inline' | 'none';
  mode: 'page' | 'edgeless';
  name?: string;
  mime?: string;
  size?: number;
  caption?: string;
};

const missing = () => new PluginError('not_found', 'Attachment unavailable');
const unsupported = () =>
  new PluginError('unavailable', 'Unknown attachment data');
const limit = () => new PluginError('limit', 'Attachment hierarchy too large');
const known = new WeakMap<
  Y.Map<unknown>,
  {
    fields: unknown[];
    version: string;
  }
>();
const versionFields = [
  'sys:flavour',
  'prop:sourceId',
  'prop:name',
  'prop:type',
  'prop:size',
  'prop:caption',
  'prop:embed',
  'prop:style',
  'prop:footnoteIdentifier',
];

/** Use actual Yjs registers for the file, never its position or unrelated edits. */
function version(block: Y.Map<unknown>, location: string) {
  const fields: unknown[] = versionFields.map(key => {
    const item = block._map.get(key);
    return item?.deleted ? null : item;
  });
  fields.push(location);
  const old = known.get(block);
  if (old && fields.every((item, index) => item === old.fields[index]))
    return old.version;
  const next = { fields, version: crypto.randomUUID() };
  known.set(block, next);
  return next.version;
}

type Location = { blockId: string; mode: 'page' | 'edgeless' };

/** A surface child can be targeted directly. In an Edgeless-only note,
 * the viewport needs the ID of the containing note instead. */
function locationOf(blocks: Y.Map<Y.Map<unknown>>, id: string) {
  const tree = BlockTree.of(blocks);
  const page = tree.page;
  const path = [id];
  let at = id;
  let location: Location | undefined;
  let budget = 200000;
  for (let depth = 0; depth < 128; depth++) {
    const parents = tree.parentsOf(at);
    const parent = parents[0];
    if (parents.length !== 1 || !validId(parent)) throw missing();
    const block = blocks.get(parent);
    if (!(block instanceof Y.Map) || block.get('sys:id') !== parent)
      throw missing();
    const children = block.get('sys:children');
    if (!(children instanceof Y.Array)) throw missing();
    budget -= children.length;
    if (budget < 0) throw limit();
    const ids = children.toArray();
    if (ids.indexOf(at) !== ids.lastIndexOf(at)) throw missing();
    path.push(parent);
    const flavour = block.get('sys:flavour');
    if (flavour === 'affine:page') {
      if (!location || parent !== page) throw missing();
      return { location, path: JSON.stringify([location.mode, ...path]) };
    }
    if (flavour === 'affine:surface') {
      location = { blockId: at, mode: 'edgeless' };
    } else if (flavour === 'affine:note' && !location) {
      location =
        block.get('prop:displayMode') === 'edgeless'
          ? { blockId: parent, mode: 'edgeless' }
          : { blockId: id, mode: 'page' };
    }
    at = parent;
  }
  throw limit();
}

function media(type: string): AttachmentKind {
  if (type === 'application/pdf') return 'pdf';
  for (const kind of ['image', 'audio', 'video'] as const) {
    if (type.startsWith(kind + '/')) return kind;
  }
  return 'file';
}

export function inspectAttachment(
  body: Y.Doc,
  workspaceId: string,
  docId: string,
  blockId: string
) {
  const blocks = body.getMap<Y.Map<unknown>>('blocks');
  if (blocks.size > 200000) throw limit();
  const block = blocks.get(blockId);
  if (!(block instanceof Y.Map) || block.get('sys:id') !== blockId)
    throw missing();
  const flavour = block.get('sys:flavour');
  if (flavour !== 'affine:image' && flavour !== 'affine:attachment')
    throw missing();
  const source = block.get('prop:sourceId');
  if (typeof source !== 'string' || !source || source.length > 512)
    throw missing();
  const { location, path } = locationOf(blocks, blockId);
  const name = block.get('prop:name');
  const mime = block.get('prop:type');
  const size = block.get('prop:size');
  const caption = block.get('prop:caption');
  if (
    flavour === 'affine:attachment' &&
    (typeof name !== 'string' ||
      !name ||
      name.length > 1000 ||
      typeof mime !== 'string' ||
      mime.length > 256)
  )
    throw unsupported();
  if (
    caption != null &&
    (typeof caption !== 'string' || caption.length > 10000)
  )
    throw unsupported();
  const kind = flavour === 'affine:image' ? 'image' : media(String(mime));
  const citation =
    block.get('prop:style') === 'citation' &&
    !!block.get('prop:footnoteIdentifier');
  // The host and the default native FileSizeLimitProvider both use 2 GiB.
  const inline =
    (kind === 'audio' || kind === 'video') &&
    block.get('prop:embed') === true &&
    !citation &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size >= 0 &&
    size <= 2 * 1024 * 1024 * 1024;
  const info: AttachmentInfo = {
    workspaceId,
    docId,
    blockId,
    flavour,
    kind,
    mode: location.mode,
    version: version(block, path),
    viewer:
      flavour === 'affine:image'
        ? 'image'
        : kind === 'pdf'
          ? 'pdf'
          : inline
            ? 'inline'
            : 'none',
    ...(flavour === 'affine:attachment' &&
      typeof name === 'string' && { name }),
    ...(flavour === 'affine:attachment' &&
      typeof mime === 'string' && { mime }),
    ...(typeof caption === 'string' && { caption }),
    ...(typeof size === 'number' &&
      Number.isSafeInteger(size) &&
      size >= 0 && { size }),
  };
  return { info, location };
}
