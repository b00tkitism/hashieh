import { hierarchyEntry } from '@affine/realtime/record-hierarchy';
import {
  applyRecordPatch,
  dataOfRecord,
  type RecordIssue,
  type RecordRequest,
  type RecordResult,
  type RecordType,
  recordType,
  sameDefinition,
  validateRelationship,
  visibleRecord,
} from '@affine/realtime/records';

import { type AccessSession, denied, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import { hasLocalEdges } from './record-edge-index';
import {
  linkLocalFiles,
  localFileSummary,
  removeLocalRecordFiles,
} from './record-files-local';
import { inspectLocalHierarchy } from './record-hierarchy-index';
import {
  assertLocalWorkspace,
  recordDatabase as database,
  recordRange as range,
} from './record-workspaces';

const incompatible = () =>
  new PluginError('version', 'A compatible record definition is required');

export async function localRecordOwners(workspace: string) {
  if (typeof indexedDB === 'undefined') return [];
  const result = await transact(database, 'readonly', store =>
    read(store.getAllKeys(range('schema', workspace)))
  );
  return [
    ...new Set(
      (result?.value ?? []).flatMap(key =>
        Array.isArray(key) && typeof key[2] === 'string' ? [key[2]] : []
      )
    ),
  ];
}

/** Summary counters are maintained in the same commit as the rows. */
export async function localRecordData(
  workspace: string,
  plugin: string,
  check: () => void,
  remove: boolean
) {
  const size = { count: 0, bytes: 0, files: 0, fileBytes: 0 };
  if (typeof indexedDB === 'undefined') return size;
  const keys = range('schema', workspace, plugin);
  await transact(
    database,
    remove ? 'readwrite' : 'readonly',
    async store => {
      const schemas: unknown[] = await read(store.getAll(keys));
      for (const meta of schemas) {
        const { count, bytes, spec } = metadata(meta);
        size.count += count || 1;
        size.bytes += bytes;
        if (spec.fields.some(field => field.kind === 'attachment')) {
          check();
          const files = await localFileSummary(
            store,
            workspace,
            plugin,
            spec.type
          );
          size.files += files.count;
          size.fileBytes += files.bytes;
        }
      }
      check();
      if (remove && schemas.length) {
        store.delete(keys);
        store.delete(range('data', workspace, plugin));
      }
    },
    { strict: remove }
  );
  return size;
}

export function metadata(value: unknown) {
  const meta = value as {
    spec?: unknown;
    revision?: string;
    count: number;
    bytes: number;
  };
  const schema = recordType.safeParse(meta?.spec);
  if (
    !schema.success ||
    (meta.revision !== undefined && !/^[a-f0-9]{32}$/.test(meta.revision)) ||
    !Number.isSafeInteger(meta.count) ||
    meta.count < 0 ||
    !Number.isSafeInteger(meta.bytes) ||
    meta.bytes < 0
  )
    throw incompatible();
  return {
    spec: schema.data,
    revision: meta.revision,
    count: meta.count,
    bytes: meta.bytes,
  };
}

const revision = () => crypto.randomUUID().replaceAll('-', '');

const sizeOf = (v: unknown) =>
  new TextEncoder().encode(JSON.stringify(v)).length;

export async function localRecords(
  data: DataContext,
  session: AccessSession,
  spec: RecordType,
  task: RecordRequest['task'],
  actor: string
): Promise<RecordResult> {
  const { workspace, signal, validate } = session;
  const scope = [workspace.id, data.id, spec.type];
  const schemaKey = ['schema', ...scope];
  const base = ['data', ...scope];
  const writable = () => {
    validate();
    if (
      !data.binding.canWriteWorkspace ||
      (task.action === 'prepare' && !data.binding.canManageWorkspace)
    )
      throw denied();
  };
  if (typeof indexedDB === 'undefined') throw unavailable();
  const work = async (store: IDBObjectStore): Promise<RecordResult> => {
    await assertLocalWorkspace(store, workspace.id);
    const saved: unknown = await read(store.get(schemaKey));
    validate();
    if (saved === undefined) {
      if (task.action === 'get' && task.writable) throw incompatible();
      if (task.action !== 'prepare')
        return { status: 'error', code: 'not_found' };
      if (
        (await read(store.count(range('schema', workspace.id, data.id)))) >= 32
      )
        return { status: 'error', code: 'limit' };
      writable();
      store.add(
        { spec, count: 0, bytes: sizeOf(spec), revision: revision() },
        schemaKey
      );
      return { status: 'ready' };
    }
    const meta = metadata(saved);
    if (!sameDefinition(spec, meta.spec)) throw incompatible();
    if (task.action === 'prepare') {
      writable();
      if (!meta.revision)
        store.put({ ...meta, revision: revision() }, schemaKey);
      return { status: 'ready' };
    }
    const id = task.action === 'get' ? task.id : task.patch.id;
    const key = [...base, 'row', id];
    const raw: unknown = await read(store.get(key));
    const checked = dataOfRecord.optional().safeParse(raw);
    if (
      !checked.success ||
      (checked.data &&
        (checked.data.type !== spec.type ||
          checked.data.id !== id ||
          checked.data.schemaVersion !== spec.version))
    )
      throw incompatible();
    const before = checked.data;
    if (
      !before &&
      ((task.action === 'save' && !task.patch.expected) ||
        (task.action === 'get' && task.writable?.operation === 'create')) &&
      (await read(store.getKey([...base, 'removed', id])))
    )
      return { status: 'error', code: 'conflict' };
    const readOnly = () =>
      before
        ? visibleRecord(spec, 'admin', before)
        : ({ status: 'error', code: 'not_found' } as const);
    const patch =
      task.action === 'save'
        ? task.patch
        : task.writable?.proposal &&
            task.writable.proposal.expected === before?.version
          ? { id, ...task.writable.proposal }
          : undefined;
    if (!patch) return readOnly();
    writable();
    const next = applyRecordPatch(
      spec,
      'admin',
      patch,
      before,
      crypto.randomUUID()
    );
    if (next.status !== 'ok') return next;
    const bytes =
      meta.bytes + sizeOf(next.record) - (before ? sizeOf(before) : 0);
    if ((!before && meta.count >= 10000) || bytes > 64 * 1024 * 1024)
      return { status: 'error', code: 'limit' };
    const issues: RecordIssue[] = [];
    const remove: string[][] = [],
      add: string[][] = [];
    for (const field of spec.fields) {
      if (task.action === 'get' || !field.unique) continue;
      const prefix = [...base, 'unique', field.key];
      const old = before?.values[field.key],
        value = next.record.values[field.key];
      if (value === old) continue;
      if (old !== undefined) remove.push([...prefix, JSON.stringify(old)]);
      if (value !== undefined) {
        const index = [...prefix, JSON.stringify(value)];
        if ((await read(store.get(index))) !== undefined)
          issues.push({ field: field.key, code: 'duplicate' });
        add.push(index);
      }
    }
    for (const field of spec.fields) {
      if (!field.targetType) continue;
      const scope = ['data', workspace.id, data.id, field.targetType];
      const relatedId = next.record.values[field.key],
        previous = before?.values[field.key];
      const back = (target: string) => [
        ...scope,
        'references',
        target,
        spec.type,
        field.key,
        id,
      ];
      if (previous !== relatedId && typeof previous === 'string')
        remove.push(back(previous));
      if (typeof relatedId !== 'string') continue;
      const target = data.contributions?.recordTypes.get(field.targetType);
      const raw: unknown = await read(
        store.get(['schema', workspace.id, data.id, field.targetType])
      );
      if (
        !target ||
        raw === undefined ||
        !sameDefinition(metadata(raw).spec, target)
      )
        throw incompatible();
      const related = dataOfRecord
        .optional()
        .safeParse(await read(store.get([...scope, 'row', relatedId])));
      if (
        !related.success ||
        (related.data &&
          (related.data.id !== relatedId ||
            related.data.type !== target.type ||
            related.data.schemaVersion !== target.version))
      )
        throw incompatible();
      const issue = validateRelationship(spec, field.key, related.data?.values);
      if (issue) issues.push(issue);
      if (previous !== relatedId) add.push(back(relatedId));
    }
    if (issues.length) return { status: 'invalid', issues };
    if (spec.hierarchy) {
      const problem = await inspectLocalHierarchy(
        store,
        base,
        meta.count,
        spec,
        next.record,
        before
      );
      if (problem) return problem;
    }
    if (task.action === 'get' || before?.version === next.record.version)
      return readOnly();
    if (!(await linkLocalFiles(store, actor, spec, base, before, next.record)))
      return { status: 'error', code: 'permission_denied' };
    writable();
    for (const index of remove) store.delete(index);
    for (const index of add) store.add(id, index);
    store.put(
      {
        spec,
        count: meta.count + (before ? 0 : 1),
        bytes,
        revision: revision(),
      },
      schemaKey
    );
    if (spec.hierarchy)
      store.put(hierarchyEntry(spec, next.record), [...base, 'tree', id]);
    store.put(next.record, key);
    return visibleRecord(spec, 'admin', next.record);
  };
  let interrupt: (() => void) | undefined;
  try {
    const result = await transact(
      database,
      task.action === 'get' ? 'readonly' : 'readwrite',
      work,
      {
        strict: task.action !== 'get',
        ready: () => !signal.aborted,
        started: stop => {
          interrupt = stop;
          signal.addEventListener('abort', stop, { once: true });
        },
      }
    );
    validate();
    if (!result) throw unavailable();
    return result.value;
  } finally {
    if (interrupt) signal.removeEventListener('abort', interrupt);
  }
}

/** Preview or commit under a single IndexedDB transaction. The confirmation
 * itself is outside the lock, so the apply path checks every condition again. */
export async function localRemoval(
  data: DataContext,
  session: AccessSession,
  spec: RecordType,
  id: string,
  expected: string,
  commit: boolean
) {
  if (typeof indexedDB === 'undefined') throw unavailable();
  const { workspace, signal, validate } = session;
  const scope = [workspace.id, data.id, spec.type];
  const base = ['data', ...scope];
  const schemaKey = ['schema', ...scope];
  const rowKey = [...base, 'row', id];
  const writable = () => {
    validate();
    if (!data.binding.canWriteWorkspace) throw denied();
  };
  let interrupt: (() => void) | undefined;
  try {
    writable();
    const result = await transact(
      database,
      commit ? 'readwrite' : 'readonly',
      async store => {
        await assertLocalWorkspace(store, workspace.id);
        const meta = metadata(await read(store.get(schemaKey)));
        if (!sameDefinition(meta.spec, spec)) throw incompatible();
        const raw: unknown = await read(store.get(rowKey));
        if (raw === undefined)
          throw new PluginError('not_found', 'Record is missing');
        const parsed = dataOfRecord.safeParse(raw);
        if (!parsed.success) throw incompatible();
        const before = parsed.data;
        if (
          before.id !== id ||
          before.type !== spec.type ||
          before.schemaVersion !== spec.version
        )
          throw incompatible();
        if (before.version !== expected)
          throw new PluginError('stale', 'Review the current record');
        if (
          (await read(store.getKey(range(...base, 'references', id)))) ||
          (await hasLocalEdges(store, base, id))
        )
          throw new PluginError('conflict', 'Remove incoming links first');
        if ((await read(store.count(range(...base, 'removed')))) >= 1000000)
          throw new PluginError('limit', 'Too many retired IDs');
        if (!commit) return before;
        if (!meta.count || meta.bytes < sizeOf(before)) throw incompatible();
        for (const field of spec.fields) {
          const value = before.values[field.key];
          if (value === undefined) continue;
          if (field.unique) {
            const index = [...base, 'unique', field.key, JSON.stringify(value)];
            if ((await read(store.get(index))) !== id) throw incompatible();
            store.delete(index);
          }
          if (field.targetType && typeof value === 'string')
            store.delete([
              'data',
              workspace.id,
              data.id,
              field.targetType,
              'references',
              value,
              spec.type,
              field.key,
              id,
            ]);
        }
        await removeLocalRecordFiles(store, base, id);
        writable();
        store.delete([...base, 'tree', id]);
        store.delete(rowKey);
        store.add(true, [...base, 'removed', id]);
        store.put(
          {
            spec,
            count: meta.count - 1,
            bytes: meta.bytes - sizeOf(before),
            revision: revision(),
          },
          schemaKey
        );
        return before;
      },
      {
        strict: commit,
        ready: () => !signal.aborted,
        started: stop => {
          interrupt = stop;
          signal.addEventListener('abort', stop, { once: true });
        },
      }
    );
    writable();
    if (!result) throw unavailable();
    return result.value;
  } finally {
    if (interrupt) signal.removeEventListener('abort', interrupt);
  }
}
