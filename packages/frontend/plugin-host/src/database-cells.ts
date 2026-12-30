import * as Y from 'yjs';
import type { z } from 'zod';

import type { BlockAccess } from './block-access';
import { BlockTree } from './block-tree';
import {
  address,
  change,
  invalid,
  nativeValue,
  richValue,
  rowMetadata,
  storedScalar,
  tooLarge,
  unsupported,
  verifyChange,
} from './database-cells-value';
import { type CellPermissions, cellVersion } from './database-cells-version';
import type { Column } from './database-columns';
import { extensionKey } from './database-types';
import { parse, PluginError } from './errors';
import type { Json } from './json';
import { replaceCellText } from './rich-cell-text';
import { formatRich, richRuns } from './rich-text';

export { rowMetadata } from './database-cells-value';
export type { CellPermissions } from './database-cells-version';

type Context = {
  permissions?: CellPermissions;
  database: string;
  access: BlockAccess;
  block(): Y.Map<unknown>;
  read(row: string, of: Column): Json;
  checked(of: Column, value: Json): Json;
  storedCell(row: string, id: string): unknown;
  putCell(row: string, id: string, value: Json | Y.Text): void;
  share(value: unknown): unknown;
  assertWritable(): void;
};
const information = new Set(['type', 'created-by', 'created-time']);
const same = (left: Json, right: Json) =>
  JSON.stringify(left) === JSON.stringify(right);

export function canReadMembers(permissions?: CellPermissions) {
  if (!permissions) return false;
  try {
    permissions.check('members.read');
    return true;
  } catch (error) {
    if (
      error instanceof PluginError &&
      (error.code === 'missing_capability' ||
        error.code === 'permission_denied')
    )
      return false;
    throw error;
  }
}

// The native data source resolves these special IDs before stored columns.
// In particular, a column named "created-time" cannot override row metadata.
function columnOf(db: Y.Map<unknown>, id: string) {
  const columns = db.get('prop:columns');
  if (columns !== undefined && !(columns instanceof Y.Array))
    throw unsupported();
  if (columns && columns.length > 1024) throw tooLarge();
  let selected: Y.Map<unknown> | undefined;
  for (const column of columns?.toArray() ?? []) {
    if (!(column instanceof Y.Map) || column.get('id') !== id) continue;
    if (selected) throw unsupported();
    selected = column;
  }
  if (id === 'title' || information.has(id))
    return { selected, type: id, of: undefined };
  if (!selected) throw new PluginError('not_found', 'Unknown database column');
  const data = selected.get('data');
  if (data !== undefined && !(data instanceof Y.Map)) throw unsupported();
  if (data?.has(extensionKey)) throw unsupported();
  const type = selected.get('type');
  if (typeof type !== 'string') throw unsupported();
  // Only selection fields need their options. Avoid copying custom column
  // data or materializing an unrelated cell while resolving one address.
  const of: Column = { id, type, name: id, data: {} };
  if (type === 'select' || type === 'multi-select') {
    const options = data?.get('options');
    if (options !== undefined && !(options instanceof Y.Array))
      throw unsupported();
    if (options && options.length > 1000) throw tooLarge();
    const seen = new Set<string>();
    of.options = [];
    for (const option of options?.toArray() ?? []) {
      if (!(option instanceof Y.Map)) throw unsupported();
      const key = option.get('id');
      if (
        typeof key !== 'string' ||
        !address.shape.columnId.safeParse(key).success ||
        seen.has(key)
      )
        throw unsupported();
      seen.add(key);
      // The public cell API accepts IDs only. The existing column checker
      // accepts labels too, so use the same ID for both lookup keys.
      of.options.push({ id: key, name: key, color: '' });
    }
  }
  return { selected, type, of };
}

function location(db: Y.Map<unknown>, rowId: string, columnId: string) {
  const cells = db.get('prop:cells');
  if (cells !== undefined && !(cells instanceof Y.Map)) throw unsupported();
  const row = cells?.get(rowId);
  if (row !== undefined && !(row instanceof Y.Map)) throw unsupported();
  const cell = row?.get(columnId);
  if (
    cell !== undefined &&
    (!(cell instanceof Y.Map) || cell.get('columnId') !== columnId)
  )
    throw unsupported();
  return {
    cell: cell as Y.Map<unknown> | undefined,
    slot: row?._map.get(columnId) ?? row,
  };
}

function computed(type: string, row: ReturnType<typeof rowMetadata>) {
  switch (type) {
    case 'created-time':
      return { type, value: row.createdAt } as const;
    case 'created-by':
      return { type, value: row.createdBy } as const;
    case 'type':
      return {
        type,
        value: row.type,
        flavour: row.flavour,
        checked: row.checked,
      } as const;
    default:
      throw unsupported();
  }
}

export function databaseCellsAPI(context: Context) {
  const { access, database } = context;
  const { blocks } = access;

  function target(rowId: string, write = false) {
    const { permissions } = context;
    if (!permissions) throw unsupported();
    permissions.lifetime.assertActive();
    if (permissions.session.aborted)
      throw new PluginError('closed', 'Workspace changed');
    permissions.check('notes.read');
    if (write) context.assertWritable();
    else access.guard();
    const db = context.block();
    if (
      db.get('sys:id') !== database ||
      !access.isReachable(database) ||
      access.onSurface(database)
    )
      throw unsupported();
    const row = access.get(rowId);
    const parents = BlockTree.of(blocks).parentsOf(rowId);
    if (!parents.includes(database))
      throw new PluginError('not_found', 'Unknown database row');
    const flavour = row.get('sys:flavour');
    if (
      parents.length !== 1 ||
      row.get('sys:id') !== rowId ||
      (flavour !== 'affine:list' && flavour !== 'affine:paragraph')
    )
      throw unsupported();
    if (write) access.assertPlaced(database);
    return { permissions, db, row };
  }

  function resolve(rowId: string, columnId: string, write = false) {
    const { permissions, db, row } = target(rowId, write);
    const { selected, type, of } = columnOf(db, columnId);
    const at = { rowId, columnId };
    if (information.has(type)) {
      if (write)
        throw new PluginError('read_only', 'AFFiNE computes this field');
      const meta = rowMetadata(row, rowId, canReadMembers(permissions));
      return {
        info: {
          ...at,
          ...computed(type, meta),
          version: null,
          readonly: true as const,
        },
        text: undefined,
        cell: undefined,
        of: undefined,
      };
    }
    const title = type === 'title';
    const { cell, slot } = title
      ? { cell: undefined, slot: row._map.get('prop:text') }
      : location(db, rowId, columnId);
    const raw = title
      ? row.get('prop:text')
      : context.storedCell(rowId, columnId);
    const text = raw instanceof Y.Text ? raw : undefined;
    const version = cellVersion(
      permissions,
      blocks,
      db,
      row,
      columnId,
      selected,
      title ? text : cell,
      slot
    );
    const current = { ...at, version, readonly: false as const };
    if (title || type === 'rich-text') {
      if (!text && (title || raw !== undefined)) throw unsupported();
      return {
        info: {
          ...current,
          type: type as 'title' | 'rich-text',
          ...richValue(text),
        },
        text,
        cell,
        of,
      };
    }
    if (!of) throw unsupported();
    const stored = storedScalar(raw, of);
    const value = context.read(rowId, of);
    if (stored !== undefined && !same(value, stored)) throw unsupported();
    return {
      info: { ...current, ...nativeValue(type, value) },
      text: undefined,
      cell,
      of,
    };
  }

  function put(
    rowId: string,
    columnId: string,
    cell: Y.Map<unknown> | undefined,
    value: Json | Y.Text
  ) {
    // Update only the value register, retaining unrecognized cell metadata.
    if (cell) {
      cell.set('value', context.share(value));
      return;
    }
    const cells = context.block().get('prop:cells');
    if (!(cells instanceof Y.Map) || !(cells.get(rowId) instanceof Y.Map))
      throw new PluginError(
        'unavailable',
        'Initialize this row in the native database before editing cells'
      );
    context.putCell(rowId, columnId, value);
  }

  return {
    systemFields(rowId: string) {
      parse(address.shape.rowId, rowId);
      const { permissions, row } = target(rowId);
      return rowMetadata(row, rowId, canReadMembers(permissions));
    },
    cellInfo(rowId: string, columnId: string) {
      parse(address, { rowId, columnId });
      return resolve(rowId, columnId).info;
    },
    editCell(input: z.infer<typeof change>) {
      if (
        input?.kind === 'set' &&
        Array.isArray(input.value) &&
        input.value.length > 1000
      )
        throw tooLarge();
      const edit = parse(change, input);
      verifyChange(edit);
      const { rowId, columnId } = edit;
      const { info, text, cell, of } = resolve(rowId, columnId, true);
      if (info.version !== edit.version)
        throw new PluginError('stale', 'Read the current cell before editing');
      if (edit.kind === 'set') {
        if (!of || edit.type !== info.type) throw invalid();
        const value = context.checked(of, edit.value);
        // Option names are ambiguous. This API takes their stable IDs.
        if (!same(value, edit.value)) throw invalid();
        if (!same(value, info.value)) put(rowId, columnId, cell, value);
        return;
      }
      if (info.type !== 'title' && info.type !== 'rich-text') throw invalid();
      if (edit.kind === 'format') {
        if (!text) throw invalid();
        formatRich(text, edit.offset, edit.length, edit.style);
        richRuns(text);
        return;
      }
      if (!text && (edit.offset || edit.length || !edit.text)) throw invalid();
      const content = text ?? new Y.Text();
      if (!text) put(rowId, columnId, cell, content);
      replaceCellText(content, edit);
      richRuns(content);
    },
  };
}
