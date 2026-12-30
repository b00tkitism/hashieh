import { orderedDatabaseViews } from '@blocksuite/affine/model';
import * as Y from 'yjs';
import { z } from 'zod';

import { stale } from './confirmed-change';
import type { CellPermissions } from './database-cells-version';
import type { Column } from './database-columns';
import { filterTree, readFilter, saveFilter } from './database-filters';
import {
  groupingChange,
  readGrouping,
  saveGrouping,
} from './database-grouping';
import { layoutChange, readLayout, saveLayout } from './database-layout';
import { applyViewFields } from './database-settings-merge';
import { extensionKey } from './database-types';
import { parse, PluginError } from './errors';
import { stableText } from './json';

type Block = Y.Map<unknown>;
type Reader = {
  permissions?: CellPermissions;
  guard(): void;
  assertWritable(): void;
  block(): Block;
  list(key: string): Block[];
  columns(): Column[];
  newId(): string;
  share(value: unknown): unknown;
};

const key = z.string().min(1).max(256);
const common = {
  version: z.string().min(1).max(128),
  name: z.string().trim().min(1).max(1000).optional(),
  before: key.nullable().optional(),
};
const sorting = z
  .array(
    z
      .object({
        columnId: key,
        direction: z.enum(['asc', 'desc']),
      })
      .strict()
  )
  .max(32);
type SortKey = z.infer<typeof sorting>[number];
const update = z
  .object({
    ...common,
    sort: sorting.optional(),
    filter: z.unknown().optional(),
    grouping: groupingChange.optional(),
    layout: layoutChange.optional(),
  })
  .strict();
const duplicate = z.object(common).strict();
const bad = (message: string) => new PluginError('invalid', message);
const unsupported = () =>
  new PluginError('unavailable', 'Unsupported database view settings');
const limit = () => new PluginError('limit', 'Too many database view settings');
const missing = () => new PluginError('not_found', 'Unknown database view');
const idOf = (view: Block) => String(view.get('id'));
const distinct = (items: string[]) => new Set(items).size === items.length;

export function orderedViews(block: Block, views: Block[]) {
  const order = block.get('prop:viewOrder');
  return orderedDatabaseViews(
    views,
    order instanceof Y.Array ? order.toArray() : undefined,
    idOf
  );
}

function checkOrder(order: string[], before: string | null | undefined) {
  if (before != null && !order.includes(before)) throw missing();
}

function putBefore(order: string[], id: string, before: string | null) {
  if (before === id) return order;
  const next = order.filter(item => item !== id);
  next.splice(before === null ? next.length : next.indexOf(before), 0, id);
  return next;
}

/** Keep settings attached to their original Y.Maps. Moving a tab must
 * never copy an old version of its settings over another writer's change. */
export function storeOrder(block: Block, ids: string[]) {
  const order = new Y.Array<string>();
  order.push(ids);
  block.set('prop:viewOrder', order);
}

function snapshot(root: Block | Record<string, unknown>) {
  let cost = 0;
  let length = 0;
  function detach(item: unknown, level: number): unknown {
    if (++cost > 50_000 || level > 32) throw limit();
    if (typeof item === 'string') {
      length += item.length;
      if (length > 1_000_000) throw limit();
      return item;
    }
    if (
      item == null ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item))
    )
      return item;
    if (item instanceof Y.Array || Array.isArray(item)) {
      if (item.length > 50_000) throw limit();
      const entries: unknown[] =
        item instanceof Y.Array ? item.toArray() : item;
      return entries.map(value => detach(value, level + 1));
    }
    if (
      item instanceof Y.Map ||
      Object.getPrototypeOf(item) === Object.prototype ||
      Object.getPrototypeOf(item) === null
    ) {
      const entries: Iterable<[string, unknown]> =
        item instanceof Y.Map ? item.entries() : Object.entries(item);
      const result: Record<string, unknown> = {};
      for (const [name, value] of entries) {
        if (
          name === '__proto__' ||
          name === 'constructor' ||
          name === 'prototype'
        )
          throw unsupported();
        if (name.length > 512) throw limit();
        result[name] = detach(value, level + 1);
      }
      return result;
    }
    throw unsupported();
  }
  return detach(root, 0) as Record<string, unknown>;
}

const savedSort = z.object({
  sortBy: z
    .array(
      z.object({
        ref: z.object({ type: z.literal('ref'), name: key }),
        desc: z.boolean(),
      })
    )
    .max(32),
});

function readSort(value: unknown, columns: Column[]): SortKey[] | null {
  if (value == null) return [];
  const parsed = savedSort.safeParse(value);
  if (!parsed.success) return null;
  const known = new Set(columns.map(column => column.id));
  const list = parsed.data.sortBy.filter(item => known.has(item.ref.name));
  if (!distinct(list.map(item => item.ref.name))) return null;
  return list.map(({ ref, desc }) => ({
    columnId: ref.name,
    direction: desc ? 'desc' : 'asc',
  }));
}

type Tickets = WeakMap<Block, { stamp: string; version: string }>;
const scopes = new WeakMap<
  CellPermissions['lifetime'],
  { session: AbortSignal; tickets: Tickets; release: () => void }
>();
function active(permissions: CellPermissions | undefined) {
  if (!permissions) throw unsupported();
  const { check, lifetime, watchGrants, session } = permissions;
  lifetime.assertActive();
  if (session.aborted) throw new PluginError('closed', 'Workspace changed');
  check('notes.read');
  const current = scopes.get(lifetime);
  if (current?.session === session) return current.tickets;
  current?.release();
  const scope = {
    session,
    tickets: new WeakMap() as Tickets,
    release: () => {},
  };
  const signal = AbortSignal.any([lifetime.signal, session]);
  const stop = watchGrants?.(() => {
    scope.tickets = new WeakMap();
  });
  scope.release = () => {
    stop?.();
    signal.removeEventListener('abort', scope.release);
    if (scopes.get(lifetime) === scope) scopes.delete(lifetime);
  };
  signal.addEventListener('abort', scope.release, { once: true });
  scopes.set(lifetime, scope);
  return scope.tickets;
}
function revision(revisions: Tickets, target: Block, stamp: string) {
  const existing = revisions.get(target);
  if (existing?.stamp === stamp) return existing.version;
  const version = crypto.randomUUID();
  revisions.set(target, { stamp, version });
  return version;
}

export function databaseSettings(api: Reader) {
  function state(id: string) {
    api.guard();
    const tickets = active(api.permissions);
    const block = api.block();
    const views = block.get('prop:views');
    const props = block.get('prop:columns');
    if (!(views instanceof Y.Array)) throw missing();
    if (views.length > 256 || (props instanceof Y.Array && props.length > 512))
      throw limit();
    const all = orderedViews(block, api.list('views'));
    const order = all.map(idOf);
    if (all.length !== views.length || !distinct(order)) throw unsupported();
    const target = all.find(view => view.get('id') === id);
    if (!target) throw missing();
    const raw = snapshot(target);
    const columns = api.columns();
    const schema = columns.map(({ id, type, options }) => [
      id,
      type,
      options?.map(opt => opt.id),
    ]);
    if (!distinct(columns.map(c => c.id))) throw unsupported();
    const version = revision(tickets, target, stableText([raw, order, schema]));
    const type =
      raw.mode === 'table' && raw[extensionKey]
        ? String(raw[extensionKey])
        : String(raw.mode);
    const native = raw.mode === 'table' || raw.mode === 'kanban';
    const sort = native ? readSort(raw.sort, columns) : null;
    const filter = native ? readFilter(raw.filter, columns) : null;
    const result = {
      id,
      name: String(raw.name ?? ''),
      type,
      version,
      sort,
      filter,
      grouping:
        native && !raw[extensionKey] ? readGrouping(raw, columns) : undefined,
      layout: native && !raw[extensionKey] ? readLayout(raw, columns) : null,
    };
    return { views, block, target, raw, order, columns, result, native };
  }
  return {
    viewSettings(id: string) {
      return state(parse(key, id)).result;
    },
    updateView(id: string, input: z.input<typeof update>) {
      const patch = parse<z.infer<typeof update>>(update, input);
      const filter =
        patch.filter === undefined ? undefined : filterTree(patch.filter);
      api.assertWritable();
      const { block, target, order, columns, result, native, raw } = state(
        parse(key, id)
      );
      if (result.version !== patch.version) throw stale();
      checkOrder(order, patch.before);
      const next =
        patch.before === undefined ? order : putBefore(order, id, patch.before);
      const sort = target.get('sort');
      const previousSort =
        sort instanceof Y.Map ? sort.get('sortBy') : undefined;
      if (patch.sort) {
        if (!result.sort || (sort != null && !(sort instanceof Y.Map)))
          throw unsupported();
        if (!distinct(patch.sort.map(item => item.columnId)))
          throw bad('Duplicate sort column');
        const sortable = new Set([
          'title',
          'rich-text',
          'text',
          'link',
          'select',
          'multi-select',
          'number',
          'progress',
          'date',
          'checkbox',
          'created-time',
        ]);
        for (const item of patch.sort) {
          const c = columns.find(c => c.id === item.columnId);
          if (!c) throw new PluginError('not_found', 'Unknown sort column');
          if (!sortable.has(c.type)) throw unsupported();
        }
      }
      if (filter && !native) throw unsupported();
      const prepared =
        filter && stableText(filter) !== stableText(result.filter)
          ? saveFilter(filter, columns)
          : undefined;
      const sortBy =
        patch.sort &&
        (stableText(patch.sort) !== stableText(result.sort) ||
          (previousSort instanceof Y.Array &&
            previousSort.length !== patch.sort.length))
          ? patch.sort.map(({ columnId, direction }) => ({
              ref: { type: 'ref', name: columnId },
              desc: direction === 'desc',
            }))
          : undefined;
      // Enforce the same read budget on the complete proposed view. A valid
      // series of small patches must never leave the settings unreadable.
      if (
        (patch.grouping !== undefined || patch.layout) &&
        (!native || raw[extensionKey])
      )
        throw unsupported();
      const fields = {
        ...(patch.grouping !== undefined &&
          saveGrouping(raw, columns, patch.grouping)),
        ...(patch.layout && saveLayout(raw, columns, patch.layout)),
      };
      const proposal = { ...raw, ...fields };
      if (sortBy)
        proposal.sort = {
          ...((raw.sort ?? { manuallySort: [] }) as object),
          sortBy,
        };
      if (prepared) proposal.filter = prepared;
      if (patch.name !== undefined) proposal.name = patch.name;
      snapshot(proposal);
      applyViewFields(target, raw, fields, api.share);
      if (sortBy) {
        if (sort instanceof Y.Map) sort.set('sortBy', api.share(sortBy));
        else target.set('sort', api.share(proposal.sort));
      }
      if (prepared) target.set('filter', api.share(prepared));
      if (patch.name !== undefined && patch.name !== result.name)
        target.set('name', patch.name);
      if (next.some((key, index) => key !== order[index]))
        storeOrder(block, next);
    },
    copyView(id: string, input: z.input<typeof duplicate>) {
      const patch = parse<z.infer<typeof duplicate>>(duplicate, input);
      api.assertWritable();
      const { views, block, result, raw, order } = state(parse(key, id));
      if (result.version !== patch.version) throw stale();
      if (order.length >= 256) throw limit();
      checkOrder(order, patch.before);
      const before =
        patch.before === undefined
          ? (order[order.indexOf(id) + 1] ?? null)
          : patch.before;
      const newId = api.newId();
      if (order.includes(newId))
        throw new PluginError('conflict', 'Duplicate view ID');
      const value = api.share(
        snapshot({
          ...raw,
          id: newId,
          name: patch.name ?? result.name,
        })
      );
      const physical =
        before === null
          ? views.length
          : api.list('views').findIndex(v => idOf(v) === before);
      views.insert(physical, [value]);
      if (block.has('prop:viewOrder'))
        storeOrder(block, putBefore(order, newId, before));
      return newId;
    },
  };
}
