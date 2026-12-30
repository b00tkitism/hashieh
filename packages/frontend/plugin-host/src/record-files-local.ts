import {
  changedFiles,
  contentType,
  fileLife,
  fileLimit,
  type FileResult,
  type InlineFileTask,
  typeFileCount,
  typeFileLimit,
} from '@affine/realtime/record-files';
import {
  dataOfRecord,
  type RecordData,
  recordId,
  recordKey,
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessSession, denied, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { read, transact } from './local-database';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';

const header = z
  .object({
    file: recordId,
    id: recordId,
    field: recordKey,
    actor: z.string(),
    retired: z.literal(true).optional(),
    expires: z.number().int().safe().nonnegative().nullable(),
    mime: contentType,
    size: z.number().int().min(1).max(fileLimit),
  })
  .strict();
type Header = z.infer<typeof header>;
const incompatible = { status: 'error', code: 'version' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const limit = { status: 'error', code: 'limit' } as const;

/** Cleanup counts both current and unpublished storage. Never fetch
 * attachment contents just to show an estimate. */
export async function localFileSummary(
  store: IDBObjectStore,
  workspace: string,
  plugin: string,
  type: string
) {
  const keys = recordRange('data', workspace, plugin, type, 'file');
  const list: unknown[] = await read(store.getAll(keys, typeFileCount + 1));
  if (list.length > typeFileCount) throw unavailable();
  let bytes = 0;
  for (const raw of list) {
    const item = header.safeParse(raw);
    if (!item.success) throw unavailable();
    bytes += item.data.size;
  }
  return { count: list.length, bytes };
}

async function info(
  store: IDBObjectStore,
  base: string[],
  file: string,
  id: string,
  field: string
) {
  const item = header.safeParse(await read(store.get([...base, 'file', file])));
  return item.success &&
    item.data.file === file &&
    item.data.id === id &&
    item.data.field === field
    ? item.data
    : undefined;
}

/** Never install metadata for just some fields of a failed write. */
export async function linkLocalFiles(
  store: IDBObjectStore,
  actor: string,
  spec: RecordType,
  base: string[],
  before: RecordData | undefined,
  next: RecordData
) {
  const pending: Header[] = [];
  for (const { file, field, old } of changedFiles(spec, before, next)) {
    if (old) {
      const previous = await info(store, base, old, next.id, field);
      if (!previous || previous.expires !== null) throw unavailable();
      pending.push({ ...previous, expires: Date.now() + fileLife, actor });
    }
    if (file) {
      const staged = await info(store, base, file, next.id, field);
      if (
        !staged ||
        staged.actor !== actor ||
        staged.retired ||
        !staged.expires ||
        staged.expires <= Date.now()
      )
        return false;
      pending.push({ ...staged, expires: null });
    }
  }
  for (const item of pending) store.put(item, [...base, 'file', item.file]);
  return true;
}

/** Publish the schema transition with its live attachment links. Unpublished
 * receipts must never become usable in another schema or after rollback. */
export async function migrateLocalFiles(
  store: IDBObjectStore,
  base: string[],
  names: ReadonlyMap<string, string>
) {
  const keys = recordRange(...base, 'file');
  const list: unknown[] = await read(store.getAll(keys, typeFileCount + 1));
  if (list.length > typeFileCount) throw unavailable();
  for (const raw of list) {
    const saved = header.safeParse(raw);
    if (!saved.success) throw unavailable();
    const item = saved.data;
    const field = names.get(item.field);
    if (item.expires !== null)
      store.put({ ...item, retired: true }, [...base, 'file', item.file]);
    else if (field) store.put({ ...item, field }, [...base, 'file', item.file]);
  }
}

export async function localRecordFile(
  data: DataContext,
  session: AccessSession,
  actor: string,
  spec: RecordType,
  task: InlineFileTask
) {
  const { signal, validate, workspace } = session;
  const scope = [workspace.id, data.id, spec.type];
  const base = ['data', ...scope];
  if (typeof indexedDB === 'undefined') throw unavailable();
  const work = async (store: IDBObjectStore): Promise<FileResult> => {
    await assertLocalWorkspace(store, workspace.id);
    const meta = z
      .object({ spec: recordType })
      .safeParse(await read(store.get(['schema', ...scope])));
    if (!meta.success || !sameDefinition(spec, meta.data.spec))
      return incompatible;
    const { id, field } = task;
    if (task.action !== 'stage') {
      const row = dataOfRecord.safeParse(
        await read(store.get([...base, 'row', id]))
      );
      if (
        !row.success ||
        row.data.id !== id ||
        row.data.type !== spec.type ||
        row.data.schemaVersion !== spec.version ||
        row.data.values[field] !== task.file
      )
        return stale;
      const item = await info(store, base, task.file, id, field);
      if (!item || item.expires !== null) return stale;
      const bytes: unknown = await read(
        store.get([...base, 'file-data', task.file])
      );
      if (
        typeof bytes !== 'string' ||
        bytes.length !== 4 * Math.ceil(item.size / 3)
      )
        return stale;
      return { status: 'file', file: item.file, mime: item.mime, bytes };
    }
    if (await read(store.getKey([...base, 'removed', id]))) return stale;
    const size =
      (task.bytes.length / 4) * 3 -
      (task.bytes.endsWith('==') ? 2 : task.bytes.endsWith('=') ? 1 : 0);
    if (size > fileLimit) return limit;
    const list: unknown[] = await read(
      store.getAll(recordRange(...base, 'file'), typeFileCount + 1)
    );
    if (list.length > typeFileCount) return limit;
    let count = 0,
      total = 0;
    for (const raw of list) {
      const result = header.safeParse(raw);
      if (!result.success) throw unavailable();
      const file = result.data;
      if (file.expires !== null && file.expires <= Date.now()) {
        store.delete([...base, 'file-data', file.file]);
        store.delete([...base, 'file', file.file]);
        continue;
      }
      count++;
      total += file.size;
    }
    if (count >= typeFileCount || total + size > typeFileLimit) return limit;
    const file = crypto.randomUUID();
    const item: Header = {
      id,
      field,
      actor,
      file,
      mime: task.mime,
      size,
      expires: Date.now() + fileLife,
    };
    validate();
    if (!data.binding.canWriteWorkspace) throw denied();
    store.add(item, [...base, 'file', file]);
    store.add(task.bytes, [...base, 'file-data', file]);
    return { status: 'staged', file };
  };
  let interrupt: (() => void) | undefined;
  try {
    const result = await transact(
      recordDatabase,
      task.action === 'stage' ? 'readwrite' : 'readonly',
      work,
      {
        strict: task.action === 'stage',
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

export async function removeLocalRecordFiles(
  store: IDBObjectStore,
  base: string[],
  id: string
) {
  const rows: unknown[] = await read(
    store.getAll(recordRange(...base, 'file'), typeFileCount + 1)
  );
  if (rows.length > typeFileCount) throw unavailable();
  for (const raw of rows) {
    const item = header.safeParse(raw);
    if (!item.success) throw unavailable();
    if (item.data.id !== id) continue;
    const file = item.data.file;
    const current = await info(store, base, file, id, item.data.field);
    if (!current) throw unavailable();
    store.delete([...base, 'file-data', file]);
    store.delete([...base, 'file', file]);
  }
}
