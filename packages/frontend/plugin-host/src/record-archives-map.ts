import {
  permits,
  recordKey,
  type RecordType,
  type RecordValues,
  validateChanges,
  validateRecord,
} from '@affine/realtime/records';
import { z } from 'zod';

import { PluginError } from './errors';
import { abortable } from './lifetime';
import {
  type ArchivedFile,
  type ArchivedRecord,
  type inspectArchive,
  invalidArchive,
} from './record-archives-format';

export const mapping = z
  .object({ type: recordKey, from: recordKey, to: recordKey })
  .strict();
type Mapping = z.infer<typeof mapping>;
type Contents = Awaited<ReturnType<typeof inspectArchive>>;
export type ImportRow = {
  type: string;
  id: string;
  values: RecordValues;
  files: ArchivedFile[];
  dependencies: string[];
  deferred?: boolean;
};
const incompatible = () =>
  new PluginError(
    'version',
    'Check the destination fields and register matching record types'
  );
const keyOf = (record: { type: string; id: string }) =>
  record.type + '/' + record.id;

function fieldMap(
  source: RecordType,
  destination: RecordType,
  rename: Map<string, string>
) {
  const used = new Set<string>();
  const names = new Map<string, string>();
  if (
    source.version > destination.version ||
    !permits(destination.read ?? 'viewer', source.read)
  )
    throw incompatible();
  for (const field of source.fields) {
    const from = field.key;
    const key = source.type + '/' + from;
    const to = rename.get(key) ?? from;
    const target = destination.fields.find(f => f.key === to);
    if (
      !target ||
      target.kind !== field.kind ||
      used.has(to) ||
      target.targetType !== field.targetType ||
      !permits(target.read ?? destination.read ?? 'viewer', field.read)
    )
      throw incompatible();
    rename.delete(key);
    names.set(from, to);
    used.add(to);
  }
  if (
    !!source.scope !== !!destination.scope ||
    (source.scope &&
      (names.get(source.scope.field) !== destination.scope?.field ||
        !!source.scope.inherit !== !!destination.scope?.inherit)) ||
    (source.hierarchy &&
      (names.get(source.hierarchy.parent) !== destination.hierarchy?.parent ||
        names.get(source.hierarchy.order) !== destination.hierarchy?.order)) ||
    (!source.hierarchy && destination.hierarchy) ||
    source.relationships?.some(
      item =>
        !destination.relationships?.some(
          target =>
            item.key === target.key &&
            item.from === target.from &&
            item.fromType === target.fromType &&
            item.to === target.to &&
            item.toType === target.toType &&
            item.cardinality === target.cardinality
        )
    )
  )
    throw incompatible();
  return names;
}

function remap(
  entry: ArchivedRecord,
  spec: RecordType,
  names: Map<string, string>,
  files: Contents['files']
) {
  const values: RecordValues = {};
  const attachments: ArchivedFile[] = [];
  const dependencies: string[] = [];
  for (const [key, value] of Object.entries(entry.values)) {
    const to = names.get(key);
    if (!to) throw incompatible();
    const target = spec.fields.find(f => f.key === to);
    if (!target) throw incompatible();
    if (target.kind === 'attachment') {
      if (typeof value !== 'string') throw invalidArchive();
      const file = files.get(value);
      if (
        !file ||
        file.type !== entry.type ||
        file.id !== entry.id ||
        file.field !== key
      )
        throw invalidArchive();
      files.delete(value);
      attachments.push({ ...file, field: to });
    } else if (target.kind === 'reference') {
      if (typeof value !== 'string' || !target.targetType)
        throw invalidArchive();
      dependencies.push(target.targetType + '/' + value);
    }
    values[to] = value;
  }
  if (validateRecord(spec, values).issues.length) throw incompatible();
  const row: ImportRow = {
    type: entry.type,
    id: entry.id,
    values,
    files: attachments,
    dependencies,
  };
  return { row, dependencies };
}

/** Verify and schedule dependencies without a recursive walk. Parent records
 * must be available before a child can bind a native reference to their IDs. */
export async function prepareRows(
  archive: Contents,
  types: RecordType[],
  rules: Mapping[],
  signal: AbortSignal
) {
  const rename = new Map(
    rules.map(rule => [rule.type + '/' + rule.from, rule.to])
  );
  if (rename.size !== rules.length) throw incompatible();
  const mappings = new Map(
    archive.index.types.map(source => {
      const target = types.find(spec => spec.type === source.type);
      if (!target) throw incompatible();
      return [
        source.type,
        { target, names: fieldMap(source, target, rename) },
      ] as const;
    })
  );
  if (rename.size) throw incompatible();
  const rows = new Map<string, ImportRow>();
  const restricted: ImportRow[] = [];
  const unique = new Set<string>();
  for (const entry of archive.records) {
    if (rows.size % 128 === 0)
      await abortable(
        signal,
        new Promise<void>(resolve => setTimeout(resolve, 0))
      );
    const key = keyOf(entry);
    const fields = mappings.get(entry.type);
    if (!fields || rows.has(key)) throw invalidArchive();
    const { row } = remap(entry, fields.target, fields.names, archive.files);
    rows.set(key, row);
    for (const field of fields.target.fields) {
      if (!field.unique || !Object.hasOwn(row.values, field.key)) continue;
      const value =
        entry.type +
        '/' +
        field.key +
        '/' +
        JSON.stringify(row.values[field.key]);
      if (unique.has(value)) throw invalidArchive();
      unique.add(value);
    }
    if (validateChanges(fields.target, 'admin', row.values).length)
      restricted.push(row);
  }
  if (archive.files.size) throw invalidArchive();
  const ordered: ImportRow[] = [];
  const ready = new Set<string>();
  const next = () => {
    const queue: string[] = [];
    const remaining = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const [key, row] of rows) {
      if (ready.has(key)) continue;
      let count = 0;
      for (const parent of row.dependencies) {
        if (!rows.has(parent) || parent === key) throw invalidArchive();
        if (ready.has(parent)) continue;
        count++;
        const targets = children.get(parent) ?? [];
        targets.push(key);
        children.set(parent, targets);
      }
      if (!count) queue.push(key);
      else remaining.set(key, count);
    }
    for (const key of queue) {
      const row = rows.get(key);
      if (!row) throw invalidArchive();
      ready.add(key);
      ordered.push(row);
      for (const child of children.get(key) ?? []) {
        const count = (remaining.get(child) ?? 0) - 1;
        remaining.set(child, count);
        if (!count) queue.push(child);
      }
    }
  };
  next();
  const updates: ImportRow[] = [];
  if (ordered.length !== rows.size) {
    // Break only optional edges. A second ordinary update shows every link
    // and still runs the destination's permissions and relationship checks.
    for (const [key, row] of rows) {
      if (ready.has(key)) continue;
      const spec = mappings.get(row.type)?.target;
      if (!spec) throw incompatible();
      const deferred: RecordValues = {};
      const dependencies: string[] = [];
      for (const field of spec.fields) {
        const value = row.values[field.key];
        if (!field.targetType || typeof value !== 'string') continue;
        const parent = field.targetType + '/' + value;
        const required =
          field.required ||
          spec.checks?.rules.some(
            rule =>
              rule.kind === 'requiredIf' &&
              rule.field === field.key &&
              row.values[rule.when] === rule.equals
          );
        if (required || ready.has(parent)) dependencies.push(parent);
        else {
          deferred[field.key] = value;
          delete row.values[field.key];
        }
      }
      row.dependencies = dependencies;
      if (Object.keys(deferred).length)
        updates.push({
          type: row.type,
          id: row.id,
          values: deferred,
          dependencies: [],
          files: [],
          deferred: true,
        });
    }
    next();
    if (ordered.length !== rows.size)
      throw new PluginError(
        'version',
        'Required cyclic references need an administrator-assisted restore'
      );
  }
  return {
    ordered: [...ordered, ...updates],
    referenceUpdates: updates.length,
    restricted,
  };
}
