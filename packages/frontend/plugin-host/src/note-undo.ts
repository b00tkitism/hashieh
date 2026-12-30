import * as Y from 'yjs';

import { PluginError } from './errors';
import { sorted } from './json';
import { recordBlock } from './records';
import { parseTextRoot } from './shared-text';
import { writesDirectly } from './transactions';

// Undo in Yjs needs the note to stay loaded, with all that was deleted. A note
// that is not on screen is freed after an edit, so this remembers the values on
// both sides of the edit instead.

type Run = { insert: unknown; attributes: Record<string, unknown> };
/** A detached copy of a shared value. */
type Value =
  | { type: 'json'; value: unknown }
  | { type: 'text'; runs: Run[] }
  | { type: 'list'; items: Value[] }
  | { type: 'map'; entries: [string, Value][] };
type ListValue = Extract<Value, { type: 'list' }>;
/** The name of a root and then the keys to a place in it. */
type Path = string[];
type Difference = {
  path: Path;
  before?: Value;
  after?: Value;
  /** Data of a deleted block, which the host removes a moment later. */
  isData?: boolean;
};
type Shared = Y.AbstractType<unknown>;
type Visible = (item: Y.Item) => boolean;

const childrenKey = 'sys:children';
const present: Visible = item => !item.deleted;

/** What an item of a running transaction was before that began. */
function past({ beforeState, deleteSet }: Y.Transaction): Visible {
  const deletions = Y.mergeDeleteSets([deleteSet]);
  return ({ id, deleted }) =>
    id.clock < (beforeState.get(id.client) ?? 0) &&
    (!deleted || Y.isDeleted(deletions, id));
}

const isEqual = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

// Another device's root has no type until somebody asks for one.
const isMap = (type: Shared) => type instanceof Y.Map || type._map.size > 0;

function itemAt(map: Shared, key: string, visible: Visible) {
  // The last one is the current value. Those before it are still linked.
  let item: Y.Item | null | undefined = map._map.get(key);
  while (item && !visible(item)) {
    item = item.left;
  }
  return item ?? undefined;
}

function valuesOf({ content }: Y.Item, visible: Visible): Value[] {
  return content instanceof Y.ContentType
    ? [read(content.type as Shared, visible)]
    : content
        .getContent()
        .map(value => ({ type: 'json', value: sorted(value) }));
}

function readText(text: Y.Text, visible: Visible): Value {
  const runs: Run[] = [];
  let attributes: Run['attributes'] = {};
  for (let item = text._start; item; item = item.right) {
    if (!visible(item)) {
      continue;
    }
    const { content } = item;
    if (content instanceof Y.ContentFormat) {
      const { [content.key]: _, ...others } = attributes;
      attributes =
        content.value === null
          ? others
          : (sorted({
              ...others,
              [content.key]: content.value,
            }) as Run['attributes']);
      continue;
    }
    const last = runs.at(-1);
    if (!(content instanceof Y.ContentString)) {
      runs.push({ insert: sorted(content.getContent()[0]), attributes });
    } else if (
      typeof last?.insert === 'string' &&
      isEqual(last.attributes, attributes)
    ) {
      last.insert += content.str;
    } else {
      runs.push({ insert: content.str, attributes });
    }
  }
  return { type: 'text', runs };
}

function read(type: Shared, visible: Visible): Value {
  if (type instanceof Y.Text) {
    return readText(type, visible);
  }
  if (isMap(type)) {
    const entries = [...type._map.keys()].sort().flatMap(key => {
      const item = itemAt(type, key, visible);
      const value = item && valuesOf(item, visible).at(-1);
      return value ? [[key, value] as [string, Value]] : [];
    });
    return { type: 'map', entries };
  }
  const items: Value[] = [];
  for (let item = type._start; item; item = item.right) {
    if (visible(item)) {
      items.push(...valuesOf(item, visible));
    }
  }
  return { type: 'list', items };
}

function readAt(doc: Y.Doc, [name, ...keys]: Path, visible: Visible) {
  let type = doc.share.get(name) as Shared | undefined;
  const last = keys.pop();
  if (last === undefined) {
    return type && read(type, visible);
  }
  for (const key of keys) {
    const content = type && itemAt(type, key, visible)?.content;
    type =
      content instanceof Y.ContentType ? (content.type as Shared) : undefined;
  }
  const item = type && itemAt(type, last, visible);
  return item && valuesOf(item, visible).at(-1);
}

/** The keys to a shared value, or to the list that it is somewhere in. */
function locate(type: Shared, names: ReadonlyMap<unknown, string>) {
  let path: Path = [];
  let isInList = false;
  let outer = type;
  while (outer._item) {
    const { parent, parentSub } = outer._item;
    if (parentSub === null) {
      path = [];
      isInList = true;
    } else {
      path.unshift(parentSub);
    }
    outer = parent as Shared;
  }
  const name = names.get(outer);
  return name === undefined ? undefined : { path: [name, ...path], isInList };
}

/** What plugins keep for a block, under names of its own. */
function dataPaths(doc: Y.Doc, block: string): Path[] {
  return [...doc.share].flatMap(([name, root]) => {
    if (parseTextRoot(name)?.block === block) {
      // It has no type yet if nobody has asked for this text.
      doc.getText(name);
      return [[name]];
    }
    if (!name.startsWith('ext:')) {
      return [];
    }
    const of = recordBlock(name);
    return of === undefined
      ? [[name, block]]
      : of === block
        ? [...root._map.keys()].map(key => [name, key])
        : [];
  });
}

/** What the running transaction has changed so far. */
export function differences(transaction: Y.Transaction): Difference[] {
  const { doc, changed } = transaction;
  const before = past(transaction);
  const names = new Map<unknown, string>();
  doc.share.forEach((type, name) => names.set(type, name));
  const paths = new Map<string, Path>();
  for (const [type, keys] of changed) {
    const at = locate(type as unknown as Shared, names);
    if (!at) {
      continue;
    }
    const { path, isInList } = at;
    const isWhole = isInList || !isMap(type as unknown as Shared);
    for (const key of isWhole ? [null] : keys) {
      const full = key === null ? path : [...path, key];
      paths.set(JSON.stringify(full), full);
    }
  }
  const isInAnother = (path: Path) =>
    path.some(
      (_, length) => length && paths.has(JSON.stringify(path.slice(0, length)))
    );
  const result: Difference[] = [];
  for (const path of paths.values()) {
    if (isInAnother(path)) {
      continue;
    }
    const old = readAt(doc, path, before);
    const next = readAt(doc, path, present);
    if (isEqual(old, next)) {
      continue;
    }
    result.push({ path, before: old, after: next });
    if (path[0] === 'blocks' && path.length === 2 && !next) {
      for (const data of dataPaths(doc, path[1])) {
        const value = readAt(doc, data, before);
        if (value) {
          paths.delete(JSON.stringify(data));
          result.push({ path: data, before: value, isData: true });
        }
      }
    }
  }
  return result;
}

function create(value: Value): unknown {
  switch (value.type) {
    case 'json':
      return value.value;
    case 'list': {
      const list = new Y.Array<unknown>();
      list.push(value.items.map(create));
      return list;
    }
    case 'map':
      return new Y.Map(
        value.entries.map(([key, item]) => [key, create(item)] as const)
      );
    case 'text': {
      const text = new Y.Text();
      text.applyDelta(value.runs, { sanitize: false });
      return text;
    }
  }
}

/** Where two lists differ: the first place, and the length on both sides. */
function changedPart<T>(before: T[], after: T[]) {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && isEqual(before[start], after[start])) {
    start++;
  }
  let end = 0;
  while (
    end < shorter - start &&
    isEqual(before[before.length - 1 - end], after[after.length - 1 - end])
  ) {
    end++;
  }
  return {
    start,
    old: before.slice(start, before.length - end),
    now: after.length - end - start,
  };
}

// What someone else writes in other parts of the text survives.
function restoreText(text: Y.Text, before: Run[], after: Run[]) {
  const units = (runs: Run[]) =>
    runs.flatMap(({ insert, attributes }) =>
      (typeof insert === 'string' ? [...insert] : [insert]).map(unit => ({
        insert: unit,
        attributes,
      }))
    );
  const { start, old, now } = changedPart(units(before), units(after));
  const length = (runs: Run[]) =>
    runs.reduce(
      (sum, { insert }) =>
        sum + (typeof insert === 'string' ? insert.length : 1),
      0
    );
  const current = units(after);
  const offset = length(current.slice(0, start));
  const removed = length(current.slice(start, start + now));
  text.applyDelta(
    [
      ...(offset ? [{ retain: offset }] : []),
      ...old,
      ...(removed ? [{ delete: removed }] : []),
    ],
    { sanitize: false }
  );
}

const stale = () =>
  new PluginError('stale', 'The note has changed there since this edit');

const idsOf = (value: ListValue) =>
  value.items.map(item => (item.type === 'json' ? String(item.value) : ''));

/** Take back which blocks the edit added, removed or put in another order. */
function restoreChildren(
  list: Y.Array<string>,
  from: ListValue,
  to: ListValue
) {
  const before = idsOf(from);
  const after = idsOf(to);
  const current = list.toArray();
  const kept = (ids: string[], others: string[]) =>
    ids.filter(id => others.includes(id));
  if (!isEqual(kept(before, after), kept(after, before))) {
    if (!isEqual(current, after)) {
      throw stale();
    }
    list.delete(0, list.length);
    list.insert(0, before);
    return;
  }
  for (const id of after.filter(id => !before.includes(id))) {
    const index = list.toArray().indexOf(id);
    if (index < 0) {
      throw stale();
    }
    list.delete(index);
  }
  before.forEach((id, position) => {
    const ids = list.toArray();
    if (after.includes(id) || ids.includes(id)) {
      return;
    }
    // After the nearest block that was in front of it and still is there.
    const previous = before.slice(0, position).findLast(it => ids.includes(it));
    list.insert(previous === undefined ? 0 : ids.indexOf(previous) + 1, [id]);
  });
}

/** Whether `restore` can take back these changes now. It writes nothing. */
export function canRestore(doc: Y.Doc, changes: Difference[]) {
  return changes.every(({ path, before, after, isData }) => {
    const current = readAt(doc, path, present);
    if (
      path.at(-1) === childrenKey &&
      current?.type === 'list' &&
      before?.type === 'list' &&
      after?.type === 'list'
    ) {
      const [was, is, now] = [before, after, current].map(idsOf);
      const kept = (ids: string[], others: string[]) =>
        ids.filter(id => others.includes(id));
      return isEqual(kept(was, is), kept(is, was))
        ? is.every(id => was.includes(id) || now.includes(id))
        : isEqual(now, is);
    }
    const isGone =
      !current || (current.type === 'text' && !current.runs.length);
    return (
      (isData && (isGone || isEqual(current, before))) ||
      isEqual(current, after) ||
      (isGone && after?.type === 'text' && !after.runs.length)
    );
  });
}

/**
 * Write the values of before the edit. Throws "stale" if the note has other
 * values there now. Call it in a transaction that is taken back in that case.
 */
export function restore(doc: Y.Doc, changes: Difference[]) {
  writesDirectly(doc);
  // A block that comes back has to exist before the list that names it.
  for (const { path, before, after, isData } of changes) {
    const [name, ...keys] = path;
    const isText = (before ?? after)?.type === 'text' && !keys.length;
    const root = isText ? doc.getText(name) : doc.getMap(name);
    const current = readAt(doc, path, present);
    const isGone =
      !current || (current.type === 'text' && !current.runs.length);
    if (isData && isEqual(current, before)) {
      continue;
    }
    if (root instanceof Y.Text) {
      const runs = (value?: Value) =>
        value?.type === 'text' ? value.runs : [];
      if (!(isData && isGone) && !isEqual(runs(current), runs(after))) {
        throw stale();
      }
      restoreText(root, runs(before), runs(after));
      continue;
    }
    const last = keys.pop();
    let parent: unknown = root;
    for (const key of keys) {
      parent = parent instanceof Y.Map ? parent.get(key) : undefined;
    }
    if (!(parent instanceof Y.Map) || last === undefined) {
      throw stale();
    }
    const live: unknown = parent.get(last);
    if (
      last === childrenKey &&
      live instanceof Y.Array &&
      before?.type === 'list' &&
      after?.type === 'list'
    ) {
      restoreChildren(live, before, after);
      continue;
    }
    if (!(isData && isGone) && !isEqual(current, after)) {
      throw stale();
    }
    if (!before) {
      parent.delete(last);
    } else if (
      live instanceof Y.Text &&
      before.type === 'text' &&
      after?.type === 'text'
    ) {
      restoreText(live, before.runs, after.runs);
    } else if (
      live instanceof Y.Array &&
      before.type === 'list' &&
      after?.type === 'list'
    ) {
      const { start, old, now } = changedPart(before.items, after.items);
      live.delete(start, now);
      live.insert(start, old.map(create));
    } else {
      parent.set(last, create(before));
    }
  }
}
