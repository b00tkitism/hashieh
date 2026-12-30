import * as Y from 'yjs';

import {
  add,
  addresses,
  type Details,
  type Index,
  key,
  type Setting,
  unsupported,
} from './database-changes-index';
import { extensionKey } from './database-types';

type Changes = ReturnType<typeof addresses>;
type Path = (string | number)[];
type Event = { target: object; path: Path };

function setting(name: unknown): Setting {
  switch (name) {
    case 'name':
      return 'name';
    case 'mode':
    case extensionKey:
      return 'type';
    case 'filter':
      return 'filter';
    case 'sort':
      return 'sort';
    case 'groupBy':
    case 'groupProperties':
      return 'grouping';
    case 'columns':
    case 'header':
    case 'cardSize':
    case 'cardCover':
    case 'rowHeight':
    case 'frozenColumns':
      return 'layout';
    default:
      return 'other';
  }
}

function rowChange(changes: Changes, rowId: string, field: unknown) {
  add(changes.rows, rowId);
  switch (field) {
    case 'prop:text':
      changes.computed(rowId, 'title');
      break;
    case 'prop:type':
    case 'prop:checked':
    case 'sys:flavour':
      changes.computed(rowId, 'type');
      break;
    case 'prop:meta:createdAt':
      changes.computed(rowId, 'created-time');
      break;
    case 'prop:meta:createdBy':
      changes.computed(rowId, 'created-by');
  }
}

function cells(
  block: Y.Map<unknown>,
  changes: Changes,
  path: Path,
  fields: Set<string | null>
) {
  const [, , row, column] = path;
  if (row === undefined) {
    const map = block.get('prop:cells');
    if (!(map instanceof Y.Map)) throw unsupported();
    for (const entry of fields) {
      const id = key(entry);
      add(changes.rows, id);
      // A replacement row map invalidates that entire row, including
      // any cells no longer present in the new map.
      const content = map.get(id);
      if (content === undefined) continue;
      if (!(content instanceof Y.Map)) throw unsupported();
      for (const field of content.keys()) changes.cell(id, key(field));
    }
  } else if (column === undefined) {
    for (const field of fields) changes.cell(key(row), key(field));
  } else changes.cell(key(row), key(column));
}

function definitions(
  block: Y.Map<unknown>,
  changes: Changes,
  path: Path,
  fields: Set<string | null>
) {
  const [, property, index, field] = path;
  if (index === undefined) return;
  const list = block.get(key(property));
  if (!(list instanceof Y.Array) || typeof index !== 'number')
    throw unsupported();
  const entry = list.get(index);
  if (!(entry instanceof Y.Map)) throw unsupported();
  const id = key(entry.get('id'));
  if (property === 'prop:columns') {
    add(changes.columns, id);
  } else if (field !== undefined) changes.view(id, setting(field));
  else for (const name of fields) changes.view(id, setting(name));
}

function direct(changes: Changes, field: string | null) {
  switch (field) {
    case 'sys:children':
    case 'prop:columns':
    case 'prop:views':
    case 'prop:viewOrder':
      changes.dirty.add(field);
      break;
    case 'prop:title':
      changes.title();
      break;
    case 'prop:cells':
      // An entire value store was replaced. Its old contents can already
      // be detached and enumerating the new one can require every cell.
      throw unsupported();
  }
}

/** Paths belong to the observed blocks root during this Yjs observer only.
 * Copy relevant identifiers before any later transaction can move a row. */
export function collect(
  state: Index,
  events: Event[],
  transaction: Y.Transaction,
  details: Details
) {
  const { databaseId } = details;
  const changes = addresses(state);
  const fields: ReadonlyMap<object, Set<string | null>> = transaction.changed;
  for (const event of events) {
    const { path, target } = event;
    const keys = fields.get(target);
    if (!keys) throw unsupported();
    const [owner, field] = path;
    if (owner === undefined) {
      for (const id of keys) {
        if (!id || (!state.rows.has(id) && !state.missing.has(id))) continue;
        add(changes.rows, id);
        changes.dirty.add('sys:children');
      }
    } else if (owner === databaseId) {
      if (field === undefined) for (const name of keys) direct(changes, name);
      else if (field === 'prop:cells') cells(state.block, changes, path, keys);
      else {
        direct(changes, key(field));
        if (field === 'sys:children' && event instanceof Y.YArrayEvent) {
          // Native moves reinsert the same ID at its new position.
          for (const operation of event.changes.delta) {
            if (!Array.isArray(operation.insert)) continue;
            for (const id of operation.insert)
              if (state.rows.has(id)) add(changes.rows, id);
          }
        }
        if (field === 'prop:columns' || field === 'prop:views')
          definitions(state.block, changes, path, keys);
      }
    } else if (typeof owner === 'string' && state.rows.has(owner)) {
      if (field === undefined)
        for (const name of keys) rowChange(changes, owner, name);
      else rowChange(changes, owner, field);
    }
  }
  return changes.finish(details);
}
