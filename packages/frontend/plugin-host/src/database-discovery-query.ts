import * as Y from 'yjs';

import { unsupported } from './database-cells-value';
import {
  discoveryFields,
  discoveryLimit,
  type liveDatabase,
  rowProjection,
  type RowValue,
  staleDiscovery,
} from './database-discovery-model';
import { filterTree, saveFilter } from './database-filters';
import { PluginError } from './errors';
import { validId } from './reviewed-note';

type Filter = ReturnType<typeof filterTree>;
type Rule = Exclude<Filter['conditions'][number], Filter>;
type Getter = (column: string) => RowValue;
type Fields = ReturnType<typeof discoveryFields>;
type Location = ReturnType<typeof liveDatabase>;
type Hit = { rowId: string; values: Record<string, RowValue> };

function queryField(fields: Fields, id: string) {
  const field = fields.get(id);
  if (!field) throw new PluginError('not_found', 'Unknown database field');
  if (field.projection === 'unsupported') throw unsupported();
}

// Same predicates as native data-view filters, on their public scalar forms.
// Validate once with the saved-view parser so an invalid condition never
// degrades into a match-all filter.
function predicate(rule: Rule, today: number): (value: RowValue) => boolean {
  switch (rule.operator) {
    case 'empty':
    case 'notEmpty': {
      const empty = rule.operator === 'empty';
      return value =>
        (value === null ||
          value === '' ||
          (Array.isArray(value) && value.length === 0)) === empty;
    }
    case 'checked':
    case 'unchecked':
      return value => !!value === (rule.operator === 'checked');
    case 'is':
    case 'isNot':
    case 'contains':
    case 'doesNotContain':
    case 'startsWith':
    case 'endsWith': {
      const text = rule.value.toLowerCase();
      return value => {
        const current = typeof value === 'string' ? value.toLowerCase() : '';
        switch (rule.operator) {
          case 'is':
            return current === text;
          case 'isNot':
            return current !== text;
          case 'contains':
            return current.includes(text);
          case 'doesNotContain':
            return !current.includes(text);
          case 'startsWith':
            return current.startsWith(text);
          default:
            return current.endsWith(text);
        }
      };
    }
    case 'before':
    case 'after':
    case 'equal':
    case 'notEqual':
    case 'greaterThan':
    case 'lessThan':
    case 'greaterOrEqual':
    case 'lessOrEqual': {
      const date = new Date(today);
      const n =
        typeof rule.value === 'number'
          ? rule.value
          : date.setDate(date.getDate() + rule.value.daysFromToday);
      return value => {
        if (typeof value !== 'number') return false;
        switch (rule.operator) {
          case 'equal':
            return value === n;
          case 'notEqual':
            return value !== n;
          case 'after':
          case 'greaterThan':
            return value > n;
          case 'before':
          case 'lessThan':
            return value < n;
          case 'greaterOrEqual':
            return value >= n;
          default:
            return value <= n;
        }
      };
    }
    case 'oneOf':
    case 'notOneOf': {
      const options = new Set(rule.value);
      return value =>
        (typeof value === 'string' && options.has(value)) ===
        (rule.operator === 'oneOf');
    }
    case 'containsAny':
    case 'containsNone':
    case 'containsAll':
    case 'missingAny': {
      const options = rule.value;
      const all =
        rule.operator === 'containsAll' || rule.operator === 'missingAny';
      const yes =
        rule.operator === 'containsAll' || rule.operator === 'containsAny';
      return value => {
        const current = new Set(Array.isArray(value) ? value : []);
        const match = (id: string) => current.has(id);
        return (all ? options.every(match) : options.some(match)) === yes;
      };
    }
  }
}

function compile(
  filter: Filter,
  fields: Fields,
  today: number
): (get: Getter) => boolean {
  const conditions = filter.conditions.map(rule => {
    if ('mode' in rule) return compile(rule, fields, today);
    queryField(fields, rule.columnId);
    const matches = predicate(rule, today);
    return (get: Getter) => matches(get(rule.columnId));
  });
  return get =>
    filter.mode === 'all'
      ? conditions.every(test => test(get))
      : conditions.some(test => test(get));
}

function cost(value: RowValue) {
  if (typeof value === 'string') return value.length + 1;
  if (Array.isArray(value))
    return value.reduce((n, id) => n + id.length + 1, 1);
  return 1;
}

export function prepareQuery(columns: string[], input: unknown) {
  if (new Set(columns).size !== columns.length)
    throw new PluginError('invalid', 'Duplicate projection field');
  const filter = input === undefined ? undefined : filterTree(input);
  const today = new Date().setHours(0, 0, 0, 0);
  const query = JSON.stringify([columns, filter, today]);
  if (query.length > 32768) throw discoveryLimit();
  return { columns, filter, today, query };
}

export async function discoveryRows(
  location: Location,
  options: ReturnType<typeof prepareQuery>,
  limit: number,
  start: { position: number; anchor: string } | undefined,
  check: () => void
) {
  const { db } = location;
  const { columns, filter, today } = options;
  const fields = discoveryFields(location);
  for (const id of columns) queryField(fields, id);
  if (filter) saveFilter(filter, [...fields.values()]);
  // Native views ignore a root with no rules even when its mode is 'any'.
  const matches = filter?.conditions.length
    ? compile(filter, fields, today)
    : undefined;
  const children = db.get('sys:children');
  if (!(children instanceof Y.Array)) throw unsupported();
  if (children.length > 200000) throw discoveryLimit();
  let at = start?.position ?? 0;
  if (start && children.get(at) !== start.anchor) throw staleDiscovery();
  const items: Hit[] = [];
  let budget = 524288;
  let work = 0;
  const end = Math.min(at + 1024, children.length);
  for (; at < end && items.length < limit && work < 2097152; at++) {
    if ((at - (start?.position ?? 0)) % 32 === 0) {
      if (at !== (start?.position ?? 0))
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      check();
    }
    const row = rowProjection(location, children.get(at), fields);
    const read = (id: string) => {
      const value = row.get(id);
      work += cost(value) + 128;
      return value;
    };
    if (matches && !matches(read)) continue;
    const values = Object.fromEntries(columns.map(id => [id, read(id)]));
    const size = Object.values(values).reduce<number>(
      (n, value) => n + cost(value),
      row.rowId.length
    );
    if (size > budget) {
      if (!items.length) throw discoveryLimit();
      break;
    }
    budget -= size;
    items.push({ rowId: row.rowId, values });
  }
  check();
  if (at === children.length) return { items };
  const anchor = children.get(at);
  if (!validId(anchor)) throw unsupported();
  return { items, next: { position: at, anchor } };
}
