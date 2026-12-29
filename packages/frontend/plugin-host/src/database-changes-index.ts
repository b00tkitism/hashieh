import * as Y from 'yjs';

import { orderedViews } from './database-settings';
import { PluginError } from './errors';
import type { Cause } from './observe';

export type Setting =
  | 'name'
  | 'type'
  | 'filter'
  | 'sort'
  | 'grouping'
  | 'layout'
  | 'other';
export type Reload = 'removed' | 'replaced' | 'unknown' | 'limit';
type Block = Y.Map<unknown>;
type IDs = {
  added: string[];
  changed: string[];
  removed: string[];
  order: boolean;
};
const empty = (): IDs => ({
  added: [],
  changed: [],
  removed: [],
  order: false,
});
export function change(
  cause: Cause,
  docId: string,
  databaseId: string,
  plugin: string,
  reload: Reload | null = null
) {
  return {
    ...cause,
    docId,
    databaseId,
    self: cause.source === 'plugin' && cause.origin === plugin,
    reload,
    title: false,
    schema: false,
    rows: empty(),
    columns: empty(),
    views: empty(),
    cells: [] as { rowId: string; columnId: string }[],
    viewSettings: [] as { viewId: string; settings: Setting[] }[],
  };
}
export type Details = ReturnType<typeof change>;

export const unsupported = () =>
  new PluginError('unavailable', 'Database changes cannot be tracked here');
export const tooLarge = () =>
  new PluginError('limit', 'Too many database changes');
export function key(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 256)
    throw unsupported();
  return value;
}
export function add<T>(ids: Set<T>, id: T) {
  ids.add(id);
  if (ids.size > 512) throw tooLarge();
}

function list(block: Block, property: string, limit: number) {
  const value = block.get(property);
  if (value === undefined) return [];
  if (!(value instanceof Y.Array)) throw unsupported();
  if (value.length > limit) throw tooLarge();
  return value.toArray() as unknown[];
}

/** Keep row IDs alone. A normal edit does not serialize the rows or cells. */
function rowsOf(block: Block) {
  const blocks = block.doc?.getMap('blocks');
  if (!blocks) throw unsupported();
  const rows = new Map<string, undefined>();
  const missing = new Set<string>();
  for (const entry of list(block, 'sys:children', 65536)) {
    const id = key(entry);
    if (rows.has(id) || missing.has(id)) throw unsupported();
    // An update can deliver a parent reference before its row or remove
    // the row before its parent reference. Mirror Database.rows().
    if (blocks.has(id)) rows.set(id, undefined);
    else missing.add(id);
  }
  return { rows, missing };
}
function entries(block: Block, views: boolean) {
  const values = list(
    block,
    views ? 'prop:views' : 'prop:columns',
    views ? 256 : 1024
  ).map(value => {
    if (!(value instanceof Y.Map)) throw unsupported();
    return value as Block;
  });
  const result = new Map<string, Block | undefined>();
  if (!views && !values.some(item => item.get('type') === 'title'))
    result.set('title', undefined);
  if (views) list(block, 'prop:viewOrder', 1024);
  for (const entry of views ? orderedViews(block, values) : values) {
    const id = key(entry.get('id'));
    if (result.has(id)) throw unsupported();
    result.set(id, entry);
  }
  return result;
}

export function index(block: Block) {
  return {
    block,
    ...rowsOf(block),
    columns: entries(block, false),
    views: entries(block, true),
  };
}
export type Index = ReturnType<typeof index>;

function delta(
  before: ReadonlyMap<string, unknown>,
  after: ReadonlyMap<string, unknown>,
  touched: Set<string>
) {
  const result = empty();
  if (before !== after) {
    const previous = before.keys();
    for (const [id, item] of after) {
      if (previous.next().value !== id) result.order = true;
      if (!before.has(id)) result.added.push(id);
      else if (before.get(id) !== item) add(touched, id);
      if (result.added.length > 512) throw tooLarge();
    }
    for (const id of before.keys()) {
      if (!after.has(id)) result.removed.push(id);
      if (result.removed.length > 512) throw tooLarge();
    }
    if (before.size !== after.size) result.order = true;
  }
  for (const id of touched)
    if (before.has(id) && after.has(id)) result.changed.push(id);
  return result;
}

export function addresses(state: Index) {
  const rows = new Set<string>(),
    columns = new Set<string>(),
    views = new Set<string>();
  const settings = new Map<string, Set<Setting>>();
  const cells = new Map<string, Set<string>>();
  const dirty = new Set<string>();
  let total = 0;
  let title = false;
  const cell = (rowId: string, columnId: string) => {
    add(rows, rowId);
    let list = cells.get(rowId);
    if (!list) cells.set(rowId, (list = new Set()));
    if (!list.has(columnId) && ++total > 512) throw tooLarge();
    list.add(columnId);
  };
  return {
    dirty,
    rows,
    columns,
    cell,
    title() {
      title = true;
    },
    computed(
      rowId: string,
      type: 'title' | 'type' | 'created-by' | 'created-time'
    ) {
      cell(rowId, type);
      for (const [id, column] of state.columns)
        if (column?.get('type') === type) cell(rowId, id);
    },
    view(id: string, setting: Setting) {
      add(views, id);
      let fields = settings.get(id);
      if (!fields) settings.set(id, (fields = new Set()));
      fields.add(setting);
    },
    finish(event: Details) {
      const { block } = state;
      const next = {
        ...(dirty.has('sys:children')
          ? rowsOf(block)
          : { rows: state.rows, missing: state.missing }),
        columns: dirty.has('prop:columns')
          ? entries(block, false)
          : state.columns,
        views:
          dirty.has('prop:views') || dirty.has('prop:viewOrder')
            ? entries(block, true)
            : state.views,
      };
      event.title = title;
      event.rows = delta(state.rows, next.rows, rows);
      event.columns = delta(state.columns, next.columns, columns);
      event.schema = event.columns.order || !!event.columns.changed.length;
      event.views = delta(state.views, next.views, views);
      for (const [rowId, touched] of cells) {
        if (!next.rows.has(rowId)) continue;
        for (const columnId of touched) {
          if (
            !next.columns.has(columnId) &&
            !['title', 'type', 'created-by', 'created-time'].includes(columnId)
          )
            continue;
          event.cells.push({ rowId, columnId });
        }
      }
      for (const viewId of event.views.changed) {
        const fields = settings.get(viewId);
        event.viewSettings.push({
          viewId,
          settings: fields ? [...fields] : ['other'],
        });
      }
      Object.assign(state, next);
      return (
        event.title ||
        event.schema ||
        event.rows.order ||
        event.rows.changed.length > 0 ||
        event.views.order ||
        event.views.changed.length > 0
      );
    },
  };
}
