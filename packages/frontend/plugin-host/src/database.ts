import * as Y from 'yjs';
import { z } from 'zod';

import type { BlockAccess } from './block-access';
import {
  canReadMembers,
  type CellPermissions,
  databaseCellsAPI,
  rowMetadata,
} from './database-cells';
import { databaseChanges } from './database-changes';
import {
  colorName,
  type Column,
  columnKinds,
  hasOptions,
  newOptions,
  numberFormats,
  type Option,
  storedOptions,
} from './database-columns';
import {
  databaseSettings,
  orderedViews,
  storeOrder,
} from './database-settings';
import {
  columnKindOf,
  type DatabaseTypes,
  extensionKey,
  shownType,
  storedColumn,
  tableType,
} from './database-types';
import { parse, PluginError } from './errors';
import { copy, type Json } from './json';
import type { Disposable } from './lifetime';
import type { deliver } from './observe';
import { updateText } from './text-diff';
import { wholeWrites, writesDirectly } from './transactions';

export const databaseFlavour = 'affine:database';
// AFFiNE shows the first line of a row as this column, even without a column.
const titleId = 'title';
const reserved = new Set(['__proto__', 'constructor', 'prototype']);

const columnSpec = z
  .object({
    id: z.string().min(1).max(256).optional(),
    name: z.string().max(1000),
    type: z.string().min(1).max(256),
    options: newOptions.optional(),
    format: z.enum(numberFormats).optional(),
    decimal: z.number().int().min(0).max(20).optional(),
  })
  .strict();
type Types = Pick<DatabaseTypes, 'columns' | 'views'>;
/** What this host and the plugin know. */
export function kindOf(type: string, types?: Types) {
  const own = types?.columns.get(type);
  return own ? columnKindOf(own) : columnKinds.get(type);
}

export type NewColumn = z.input<typeof columnSpec>;
const columnPatch = columnSpec.omit({ id: true }).partial();
const viewSpec = z
  .object({
    type: z.string(),
    name: z.string().max(1000).optional(),
    groupBy: z.string().optional(),
  })
  .strict();
export type NewView = z.input<typeof viewSpec>;

// The names that AFFiNE gives to groups by the type of their column.
const groups: Record<string, string> = {
  select: 'select',
  'multi-select': 'multi-select',
  checkbox: 'boolean',
};

export type Row = { id: string; title: string; cells: Record<string, Json> };
export type View = { id: string; name: string; type: string; groupBy?: string };

/** A detached value as shared types, as AFFiNE stores it. */
export function share(value: unknown): unknown {
  if (Array.isArray(value)) {
    const list = new Y.Array<unknown>();
    list.push(value.map(share));
    return list;
  }
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return new Y.Map(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, share(item)] as const)
    );
  }
  return value;
}

const plain = (value: unknown): unknown =>
  value instanceof Y.Text
    ? value.toString()
    : value instanceof Y.AbstractType
      ? value.toJSON()
      : value;
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function newColumnData(
  { type, options, format, decimal }: z.infer<typeof columnSpec>,
  newId: () => string
): Record<string, unknown> {
  if (options && !hasOptions(type)) {
    throw new PluginError('invalid', `A ${type} column has no options`);
  }
  if ((format !== undefined || decimal !== undefined) && type !== 'number') {
    throw new PluginError('invalid', `A ${type} column has no number format`);
  }
  if (hasOptions(type)) {
    return { options: storedOptions(options ?? [], newId) };
  }
  if (!columnKinds.has(type)) {
    return { [extensionKey]: type };
  }
  return type === 'number'
    ? { decimal: decimal ?? 0, format: format ?? 'number' }
    : {};
}

/** The stored form of a view, as the app creates it. */
export function newView(
  input: NewView,
  columns: { id: string; type: string }[],
  newId: () => string,
  types?: Types
) {
  const { type, name, groupBy } = parse<z.infer<typeof viewSpec>>(
    viewSpec,
    input
  );
  const own = types?.views.get(type);
  if (!own && type !== tableType && type !== 'kanban') {
    throw new PluginError('invalid', `Unknown view type: ${type}`);
  }
  const column = columns.find(({ id }) => id === groupBy);
  if (
    type === 'kanban'
      ? !Object.hasOwn(groups, column?.type ?? '')
      : groupBy !== undefined
  ) {
    throw new PluginError(
      'invalid',
      type === 'kanban'
        ? 'A kanban view needs a select, multi-select or checkbox grouping column'
        : 'Only a kanban view takes groupBy'
    );
  }
  const header = { titleColumn: titleId, iconColumn: 'type' };
  const filter = { type: 'group', op: 'and', conditions: [] };
  const view = {
    id: newId(),
    mode: own ? tableType : type,
    ...(own && { [extensionKey]: type }),
    filter,
    header,
  };
  return column
    ? {
        ...view,
        name: name ?? 'Kanban View',
        columns: [titleId, ...columns.map(({ id }) => id)].map(id => ({ id })),
        groupBy: {
          type: 'groupBy',
          columnId: column.id,
          name: groups[column.type],
          hideEmpty: false,
        },
        groupProperties: [],
      }
    : { ...view, name: name ?? own?.name ?? 'Table View', columns: [] };
}

export function newColumn(
  input: NewColumn,
  newId: () => string,
  types?: Types
) {
  const spec = parse<z.infer<typeof columnSpec>>(columnSpec, input);
  if (!kindOf(spec.type, types) || spec.type === titleId) {
    throw new PluginError('invalid', `Unknown column type: ${spec.type}`);
  }
  const { id = newId(), name, type } = spec;
  if (reserved.has(id) || id === titleId || id === 'type') {
    throw new PluginError('invalid', `Reserved column ID: ${id}`);
  }
  return { id, name, type, data: newColumnData(spec, newId) };
}

type OnChange = (event: ReturnType<typeof deliver>) => void;
export type DatabaseContext = {
  permissions?: CellPermissions;
  /** What the plugin adds. */
  types?: Types;
  access: BlockAccess;
  deleteBlock(id: string): void;
  onDidChange(
    callback: OnChange,
    isAbout: (ids: string[]) => boolean
  ): Disposable;
};

/** One database block. AFFiNE merges changes to different cells and columns. */
export function databaseAPI(
  { access, deleteBlock, onDidChange, types, permissions }: DatabaseContext,
  database: string
) {
  const { blocks, get, guard, writable, children, text, assertPlaced, move } =
    access;
  const kind = (type: string) => kindOf(type, types);

  const block = () => {
    const found = get(database);
    if (found.get('sys:flavour') !== databaseFlavour) {
      throw new PluginError('invalid', 'This block is not a database');
    }
    return found;
  };
  const stored = <T extends Y.Array<unknown> | Y.Map<unknown>>(
    key: string,
    create: () => T
  ): T => {
    const value = block().get(`prop:${key}`);
    if (value instanceof Y.AbstractType) {
      return value as T;
    }
    const next = create();
    block().set(`prop:${key}`, next);
    return next;
  };
  const list = (key: string) => {
    const value = block().get(`prop:${key}`);
    return value instanceof Y.Array
      ? (value.toArray() as unknown[]).filter(
          (item): item is Y.Map<unknown> => item instanceof Y.Map
        )
      : [];
  };

  const describe = (column: Y.Map<unknown>): Column => {
    const raw = plain(column.get('data'));
    const {
      options,
      [extensionKey]: _extension,
      ...data
    } = isObject(raw) ? raw : {};
    const type = shownType(
      String(column.get('type')),
      isObject(raw) ? raw : undefined
    );
    return {
      id: String(column.get('id')),
      name: String(column.get('name') ?? ''),
      type,
      ...(hasOptions(type) && {
        options: (Array.isArray(options) ? options : []).map(
          (item): Option => ({
            id: String(item.id),
            name: String(item.value),
            color: colorName(String(item.color)),
          })
        ),
      }),
      data: copy(data as Record<string, Json>),
    };
  };
  const columns = () => {
    const own = list('columns').map(describe);
    return own.some(({ type }) => type === titleId)
      ? own
      : [{ id: titleId, name: 'Title', type: titleId, data: {} }, ...own];
  };
  const column = (id: string) => {
    const found = columns().find(item => item.id === id);
    if (!found) {
      throw new PluginError('not_found', `Unknown column: ${id}`);
    }
    return found;
  };
  const rowIds = () => {
    block();
    return children(database).filter(id => blocks.has(id));
  };
  const assertRow = (id: string) => {
    if (!rowIds().includes(id)) {
      throw new PluginError('not_found', `Unknown row: ${id}`);
    }
  };
  const cellsOf = (row: string) => {
    const cells = block().get('prop:cells');
    const own = cells instanceof Y.Map ? cells.get(row) : undefined;
    return own instanceof Y.Map ? (own as Y.Map<unknown>) : undefined;
  };
  const storedCell = (row: string, id: string) => {
    const cell = cellsOf(row)?.get(id);
    return cell instanceof Y.Map ? cell.get('value') : undefined;
  };
  const read = (row: string, of: Column): Json => {
    if (of.type === titleId) {
      return String(get(row).get('prop:text') ?? '');
    }
    if (of.type === 'created-by' || of.type === 'created-time') {
      const data = rowMetadata(
        get(row),
        row,
        of.type === 'created-by' && canReadMembers(permissions)
      );
      return of.type === 'created-by' ? data.createdBy : data.createdAt;
    }
    const value = plain(storedCell(row, of.id));
    const known = kind(of.type);
    // What a type means that this host does not know is up to the plugin.
    return copy(known ? known.read(value, of) : ((value ?? null) as Json));
  };
  const readRow = (id: string, all = columns()): Row => ({
    id,
    title: String(get(id).get('prop:text') ?? ''),
    cells: Object.fromEntries(all.map(of => [of.id, read(id, of)])),
  });

  const putCell = (row: string, columnId: string, value: Json | Y.Text) => {
    const cells = stored('cells', () => new Y.Map());
    let own = cellsOf(row);
    if (!own) {
      own = new Y.Map();
      cells.set(row, own);
    }
    own.set(columnId, share({ columnId, value }));
  };
  const writeCell = (row: string, of: Column, value: Json) => {
    if (of.type === titleId) {
      updateText(text(row), value as string);
      return;
    }
    const old = storedCell(row, of.id);
    const known = kind(of.type);
    const asText = known?.asText;
    if (asText === 'merge' && old instanceof Y.Text) {
      // Other people can be typing in it.
      updateText(old, value as string);
      return;
    }
    putCell(row, of.id, asText ? new Y.Text(known.toText(value, of)) : value);
  };
  const checked = (of: Column, value: Json) => {
    const known = kind(of.type);
    if (!known) {
      throw new PluginError(
        'invalid',
        `This device does not know the column type ${of.type}`
      );
    }
    if (known.readonly) {
      throw new PluginError('invalid', `AFFiNE sets the column "${of.name}"`);
    }
    return known.check(copy(value), of);
  };
  const same = (a: Json, b: Json) => JSON.stringify(a) === JSON.stringify(b);
  const findIndex = (key: string, id: string) => {
    const value = block().get(`prop:${key}`);
    const index =
      value instanceof Y.Array
        ? (value.toArray() as unknown[]).findIndex(
            item => item instanceof Y.Map && item.get('id') === id
          )
        : -1;
    if (index < 0) {
      throw new PluginError('not_found', `Unknown ID in ${key}: ${id}`);
    }
    return index;
  };
  const insert = (key: string, value: unknown, before?: string) => {
    const items = stored(key, () => new Y.Array());
    const index = before === undefined ? items.length : findIndex(key, before);
    (items as Y.Array<unknown>).insert(index, [share(value)]);
  };
  const assertWritable = () => {
    guard(true);
    writesDirectly(blocks.doc);
  };
  const newId = () => writable().store.workspace.idGenerator();

  const optionsOf = (target: Y.Map<unknown>) => {
    const data = plain(target.get('data'));
    const options = isObject(data) ? data.options : undefined;
    return (Array.isArray(options) ? options : []) as ReturnType<
      typeof storedOptions
    >;
  };
  /** Give a column its options. Cells keep the IDs of those that go. */
  const setOptions = (
    target: Y.Map<unknown>,
    options: z.infer<typeof newOptions>
  ) => {
    let data = target.get('data');
    if (!(data instanceof Y.Map)) {
      data = new Y.Map();
      target.set('data', data);
    }
    const old = optionsOf(target);
    const next = storedOptions(options, newId, old);
    if (!same(next, old)) {
      (data as Y.Map<unknown>).set('options', share(next));
    }
  };

  const convert = (
    target: Y.Map<unknown>,
    patch: z.infer<typeof columnPatch>
  ) => {
    const from = describe(target);
    const { type = from.type, name = from.name, options, ...rest } = patch;
    const next = kind(type);
    if (!next || type === titleId || from.type === titleId) {
      throw new PluginError('invalid', `Cannot convert to ${type}`);
    }
    const old = kind(from.type);
    // Their names can have commas, which would split them in a text.
    const keepsOptions = hasOptions(from.type) && hasOptions(type);
    const convertCell = (row: string) => {
      const value = read(row, from);
      if (keepsOptions) {
        // One that exists comes first. An ID that is left over stays, as in
        // the app.
        const id = [value, plain(storedCell(row, from.id))]
          .flat()
          .find(item => typeof item === 'string');
        return id === undefined || type === 'select' ? id : [id];
      }
      const cell = storedCell(row, from.id);
      if (next.asText && (!old || old.asText) && cell instanceof Y.Text) {
        // As in the app, it stays, whether it means something there or not.
        return cell;
      }
      // The text of a plugin can say more than the plugin understands.
      const shown =
        !old || old.asText === 'replace'
          ? plain(cell)
          : old.toText(value, from);
      if (typeof shown !== 'string' || !shown) {
        return undefined;
      }
      return next.asText ? new Y.Text(shown) : next.fromText(shown);
    };
    const cells = rowIds().map(row => [row, convertCell(row)] as const);
    const used = new Set(
      cells.flatMap(([, value]) =>
        value instanceof Y.Text ? [] : (value ?? [])
      )
    );
    const data = newColumnData({ ...rest, name, type }, newId);
    if (keepsOptions) {
      const known = optionsOf(target);
      const kept = options ? storedOptions(options, newId, known) : known;
      const missing = known.filter(
        ({ id }) => used.has(id) && !kept.some(option => option.id === id)
      );
      data.options = [...kept, ...missing];
    } else if (hasOptions(type)) {
      const named = new Set(
        options?.map(item => (typeof item === 'string' ? item : item.name))
      );
      const missing = ([...used] as string[]).filter(item => !named.has(item));
      data.options = storedOptions([...(options ?? []), ...missing], newId);
    }
    target.set('type', storedColumn({ type, data }).type);
    target.set('data', share(data));
    const column = describe(target);
    for (const [row, value] of cells) {
      if (value instanceof Y.Text && value.doc) {
        continue;
      }
      cellsOf(row)?.delete(column.id);
      if (value !== undefined && !next.readonly) {
        const isReady = keepsOptions || value instanceof Y.Text;
        putCell(row, column.id, isReady ? value : next.check(value, column));
      }
    }
  };

  const viewsInOrder = () => orderedViews(block(), list('views'));
  const api = {
    ...databaseChanges(access, database, permissions),
    ...databaseCellsAPI({
      database,
      access,
      block,
      read,
      checked,
      storedCell,
      putCell,
      share,
      assertWritable,
      permissions,
    }),
    ...databaseSettings({
      guard,
      assertWritable,
      block,
      list,
      columns,
      newId,
      share,
      permissions,
    }),
    id: database,
    get title() {
      guard();
      return String(block().get('prop:title') ?? '');
    },
    setTitle(value: string) {
      assertWritable();
      if (typeof value !== 'string') {
        throw new PluginError('invalid', 'Expected text');
      }
      const title = block().get('prop:title');
      if (title instanceof Y.Text) {
        updateText(title, value);
      } else {
        block().set('prop:title', new Y.Text(value));
      }
    },
    columns() {
      guard();
      return columns();
    },
    rows(): Row[] {
      guard();
      const all = columns();
      return rowIds().map(id => readRow(id, all));
    },
    row(id: string): Row | undefined {
      guard();
      return rowIds().includes(id) ? readRow(id) : undefined;
    },
    views(): View[] {
      guard();
      return viewsInOrder().map(view => {
        const group = plain(view.get('groupBy'));
        return {
          id: String(view.get('id')),
          name: String(view.get('name') ?? ''),
          type:
            view.get('mode') === tableType && view.get(extensionKey)
              ? String(view.get(extensionKey))
              : String(view.get('mode')),
          ...(isObject(group) && { groupBy: String(group.columnId) }),
        };
      });
    },
    cell(row: string, id: string): Json {
      guard();
      assertRow(row);
      return read(row, column(id));
    },
    setCell(row: string, id: string, value: Json, expected?: Json) {
      assertWritable();
      assertRow(row);
      const of = column(id);
      const next = checked(of, value);
      const current = read(row, of);
      if (expected !== undefined && !same(current, copy(expected))) {
        throw new PluginError('stale', 'The cell has changed');
      }
      // Also a text or an option that means nothing, which reads like nothing.
      const isEmpty = hasOptions(of.type)
        ? ![next ?? []].flat().length
        : !kind(of.type)?.toText(next, of);
      const isCleared =
        isEmpty && [plain(storedCell(row, id))].flat().some(Boolean);
      if (isCleared || !same(current, next)) {
        writeCell(row, of, next);
      }
    },
    insertRow(cells: Record<string, Json> = {}, before?: string) {
      assertWritable();
      const { store, Text } = writable();
      block();
      assertPlaced(database);
      if (before !== undefined) {
        assertRow(before);
      }
      const values = Object.entries(cells).map(([id, value]) => {
        const of = column(id);
        return [of, checked(of, value)] as const;
      });
      const title = values.find(([of]) => of.type === titleId)?.[1] ?? '';
      const row = store.addBlock(
        'affine:paragraph',
        { text: new Text(title as string) },
        database,
        before === undefined ? undefined : children(database).indexOf(before)
      );
      // Two devices that fill different cells must not both create this map.
      stored('cells', () => new Y.Map()).set(row, new Y.Map());
      for (const [of, value] of values) {
        if (of.type !== titleId) {
          writeCell(row, of, value);
        }
      }
      return row;
    },
    moveRow(row: string, before?: string) {
      writable();
      assertPlaced(database);
      assertRow(row);
      if (before !== undefined) {
        assertRow(before);
      }
      const ids = children(database);
      const at = before === undefined ? ids.length : ids.indexOf(before);
      const isThere = before !== row && ids[at - 1] === row;
      move(row, database, isThere ? row : before);
    },
    /** With the blocks in it. */
    deleteRow(row: string) {
      assertWritable();
      writable();
      assertRow(row);
      deleteBlock(row);
      const cells = block().get('prop:cells');
      if (cells instanceof Y.Map) {
        cells.delete(row);
      }
    },
    addColumn(spec: NewColumn, before?: string) {
      assertWritable();
      block();
      const next = newColumn(spec, newId, types);
      if (columns().some(({ id }) => id === next.id)) {
        throw new PluginError('invalid', `This column exists: ${next.id}`);
      }
      insert('columns', storedColumn(next), before);
      return next.id;
    },
    updateColumn(id: string, input: z.input<typeof columnPatch>) {
      assertWritable();
      const patch = parse<z.infer<typeof columnPatch>>(columnPatch, input);
      const target = list('columns')[findIndex('columns', id)];
      const { type } = describe(target);
      if (patch.type !== undefined && patch.type !== type) {
        convert(target, patch);
      } else {
        // Checks what does not belong to this type.
        newColumnData({ ...patch, name: '', type }, newId);
        if (patch.options) {
          setOptions(target, patch.options);
        }
        for (const key of ['format', 'decimal'] as const) {
          const data = target.get('data');
          if (patch[key] !== undefined && data instanceof Y.Map) {
            data.set(key, patch[key]);
          }
        }
      }
      if (patch.name !== undefined && patch.name !== target.get('name')) {
        target.set('name', patch.name);
      }
    },
    deleteColumn(id: string) {
      assertWritable();
      const index = findIndex('columns', id);
      if (column(id).type === titleId) {
        throw new PluginError('invalid', 'The title column has to stay');
      }
      stored('columns', () => new Y.Array()).delete(index as never);
      for (const row of rowIds()) {
        cellsOf(row)?.delete(id);
      }
    },
    addView(spec: NewView, before?: string) {
      assertWritable();
      const own = list('columns').map(describe);
      const next = newView(spec, own, newId, types);
      const ordered = block().has('prop:viewOrder')
        ? viewsInOrder().map(view => String(view.get('id')))
        : undefined;
      insert('views', next, before);
      if (ordered) {
        ordered.splice(
          before === undefined ? ordered.length : ordered.indexOf(before),
          0,
          next.id
        );
        storeOrder(block(), ordered);
      }
      return next.id;
    },
    deleteView(id: string) {
      assertWritable();
      const index = findIndex('views', id);
      if (list('views').length < 2) {
        throw new PluginError('invalid', 'A database needs a view');
      }
      const ids = block().has('prop:viewOrder')
        ? viewsInOrder().map(view => String(view.get('id')))
        : undefined;
      stored('views', () => new Y.Array()).delete(index as never);
      if (ids)
        storeOrder(
          block(),
          ids.filter(key => key !== id)
        );
    },
    onDidChange(callback: OnChange) {
      guard();
      let known = new Set([database, ...rowIds()]);
      return onDidChange(callback, ids => {
        const now = blocks.has(database) ? rowIds() : [];
        const about = ids.some(id => known.has(id) || now.includes(id));
        known = new Set([database, ...now]);
        return about;
      });
    },
  };
  guard();
  block();
  return wholeWrites(blocks.doc, api);
}
