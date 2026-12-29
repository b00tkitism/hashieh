import * as Y from 'yjs';

import { BlockTree } from './block-tree';
import {
  address,
  nativeValue,
  rowMetadata,
  storedScalar,
  unsupported,
} from './database-cells-value';
import { type Column, columnKinds, hasOptions } from './database-columns';
import { orderedViews } from './database-settings';
import { extensionKey } from './database-types';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

export const discoveryLimit = () =>
  new PluginError('limit', 'Choose a smaller database or projection');
export const missingDatabase = () =>
  new PluginError('not_found', 'Database unavailable');
export const staleDiscovery = () =>
  new PluginError('stale', 'Repeat the database query');
type Block = Y.Map<unknown>;
type Projection = 'value' | 'text' | 'unsupported';
type Field = Column & { projection: Projection };
type Location = ReturnType<typeof liveDatabase>;
export type RowValue = string | number | boolean | string[] | null;
const supported = new Set([
  'text',
  'link',
  'number',
  'date',
  'progress',
  'checkbox',
  'select',
  'multi-select',
  'created-time',
]);
const special = new Set(['title', 'type', 'created-by', 'created-time']);

function ident(value: unknown) {
  if (
    typeof value !== 'string' ||
    !address.shape.columnId.safeParse(value).success
  )
    throw unsupported();
  return value;
}
function label(value: unknown) {
  if (value == null) return '';
  if (!(value instanceof Y.Text) && typeof value !== 'string')
    throw unsupported();
  if (value.length > 4096) throw discoveryLimit();
  return value.toString();
}
function maps(value: unknown, limit: number): Block[] {
  if (value === undefined) return [];
  if (!(value instanceof Y.Array)) throw unsupported();
  if (value.length > limit) throw discoveryLimit();
  return value.toArray().map(entry => {
    if (!(entry instanceof Y.Map)) throw unsupported();
    return entry as Block;
  });
}

// The index is only an address hint. Confirm reachability and unique native
// ownership in a loaded document before using any metadata or cell.
export function liveDatabase(body: Y.Doc, blockId: string) {
  const blocks = body.getMap<Block>('blocks');
  const db = blocks.get(blockId);
  if (
    !db ||
    db.get('sys:id') !== blockId ||
    db.get('sys:flavour') !== 'affine:database'
  )
    throw missingDatabase();
  if (blocks.size > 200000) throw discoveryLimit();
  const tree = BlockTree.of(blocks);
  const parents = tree.parentsOf(blockId);
  const parent = parents[0];
  const page = tree.page;
  if (
    !page ||
    parents.length !== 1 ||
    blocks.get(parent)?.get('sys:flavour') !== 'affine:note' ||
    tree.parentsOf(parent).length !== 1 ||
    tree.parentsOf(parent)[0] !== page
  )
    throw missingDatabase();
  return { blocks, tree, db, blockId, title: label(db.get('prop:title')) };
}

export function discoveryFields({ db }: Location) {
  const fields = new Map<string, Field>();
  let left = 262144;
  let choices = 4096;
  for (const item of maps(db.get('prop:columns'), 512)) {
    const id = ident(item.get('id'));
    if (fields.has(id)) throw unsupported();
    const name = label(item.get('name'));
    const raw = ident(item.get('type'));
    const data = item.get('data');
    if (data !== undefined && !(data instanceof Y.Map)) throw unsupported();
    const own = data?.get(extensionKey);
    const type = special.has(id) ? id : own === undefined ? raw : ident(own);
    const projection: Projection =
      own !== undefined
        ? 'unsupported'
        : type === 'title' || type === 'rich-text'
          ? 'text'
          : supported.has(type)
            ? 'value'
            : 'unsupported';
    const column: Field = { id, name, type, projection, data: {} };
    left -= name.length + id.length + type.length;
    if (projection !== 'unsupported' && hasOptions(type)) {
      const keys = new Set<string>();
      column.options = maps(data?.get('options'), 1000).map(option => {
        const id = ident(option.get('id'));
        if (keys.has(id)) throw unsupported();
        keys.add(id);
        const name = label(option.get('value'));
        left -= name.length + id.length;
        if (--choices < 0 || left < 0) throw discoveryLimit();
        return { id, name, color: '' };
      });
    }
    if (left < 0) throw discoveryLimit();
    fields.set(id, column);
  }
  if (fields.has('title')) return fields;
  const title: Field = {
    id: 'title',
    type: 'title',
    name: 'Title',
    data: {},
    projection: 'text',
  };
  return new Map<string, Field>([['title', title], ...fields]);
}

export function discoverySchema(location: Location) {
  const { db, blockId, title } = location;
  const order = db.get('prop:viewOrder');
  if (order instanceof Y.Array && order.length > 128) throw discoveryLimit();
  const views = orderedViews(db, maps(db.get('prop:views'), 128));
  return {
    blockId,
    title,
    columns: [...discoveryFields(location).values()].map(
      ({ id, type, name, projection, options }) => ({
        id,
        type,
        name,
        projection,
        ...(options && {
          options: options.map(({ id, name }) => ({ id, name })),
        }),
      })
    ),
    views: views.map(view => ({
      id: ident(view.get('id')),
      type: ident(view.get(extensionKey) ?? view.get('mode')),
      name: label(view.get('name')),
    })),
  };
}

function textValue(text: unknown) {
  if (text === undefined) return '';
  if (!(text instanceof Y.Text)) throw unsupported();
  if (text.length > 65536) throw discoveryLimit();
  const value = text.toString();
  // Embedded objects cannot be silently deleted by a plain-text projection.
  if (value.length !== text.length) throw unsupported();
  return value;
}

export function rowProjection(
  location: Location,
  rowId: unknown,
  fields: Map<string, Field>
) {
  const { blocks, tree, db, blockId } = location;
  if (!validId(rowId)) throw unsupported();
  const parents = tree.parentsOf(rowId);
  const row = blocks.get(rowId);
  if (
    parents.length !== 1 ||
    parents[0] !== blockId ||
    !row ||
    row.get('sys:id') !== rowId ||
    !['affine:list', 'affine:paragraph'].includes(
      String(row.get('sys:flavour'))
    )
  )
    throw unsupported();
  const cells = db.get('prop:cells');
  if (cells !== undefined && !(cells instanceof Y.Map)) throw unsupported();
  const own = cells?.get(rowId);
  if (own !== undefined && !(own instanceof Y.Map)) throw unsupported();
  const cached = new Map<string, RowValue>();
  function valueOf(field: Field): RowValue {
    const { type, id } = field;
    if (type === 'title') return textValue(row?.get('prop:text'));
    if (type === 'created-time' && row)
      return rowMetadata(row, String(rowId), false).createdAt;
    const slot = own?.get(id);
    if (slot !== undefined && !(slot instanceof Y.Map)) throw unsupported();
    const raw = slot?.get('value');
    if (type === 'rich-text') return textValue(raw);
    const stored = storedScalar(raw, field);
    const kind = columnKinds.get(type);
    if (!kind) throw unsupported();
    const value = kind.read(stored, field);
    if (
      stored !== undefined &&
      JSON.stringify(stored) !== JSON.stringify(value)
    )
      throw unsupported();
    return nativeValue(type, value).value;
  }
  const get = (id: string) => {
    const field = fields.get(id);
    if (!field || field.projection === 'unsupported') throw unsupported();
    if (!cached.has(id)) cached.set(id, valueOf(field));
    return cached.get(id) ?? null;
  };
  return { rowId, get };
}
