import { hierarchyEntry } from '@affine/realtime/record-hierarchy';
import {
  migratedRow,
  migratedView,
  migrationLimit,
  migrationPage,
  type MigrationPlan,
  migrationPlan,
  type MigrationSpec,
  preservesRelationTargets,
  reversesMigration,
} from '@affine/realtime/record-migration';
import { savedView } from '@affine/realtime/record-views';
import {
  dataOfRecord,
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessContext, denied, unavailable } from './access-session';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import type { BulkScope } from './record-bulk-scope';
import { migrateLocalFiles } from './record-files-local';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';
import { metadata } from './structured-records-local';

const mismatch = () =>
  new PluginError('version', 'Check both record definitions and field renames');
const stale = () =>
  new PluginError('stale', 'Review the current schema and rows again');
const conflict = () =>
  new PluginError(
    'conflict',
    'The current records cannot be restored to the previous schema'
  );
const limit = () =>
  new PluginError('limit', 'The record migration exceeds this device limit');
const viewSchema = savedView.extend({
  schemaVersion: z.number().int().positive(),
});
const job = z
  .object({
    stamp: z.string(),
    id: z.string().uuid(),
    cursor: z.string().uuid().optional(),
    completed: z.number().int().min(0).max(10000),
  })
  .strict();
type Job = z.infer<typeof job>;
const size = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;

async function updateViews(
  store: IDBObjectStore,
  base: string[],
  plan: MigrationPlan
) {
  const request = store.openCursor(recordRange(...base, 'view'));
  let current = await read(request);
  while (current) {
    const view = viewSchema.safeParse(current.value);
    if (
      !view.success ||
      view.data.schemaVersion !== plan.source.version ||
      !Array.isArray(current.key) ||
      current.key.at(-1) !== view.data.id ||
      view.data.definition.visibility !== 'private'
    )
      throw mismatch();
    const definition = migratedView(plan, view.data.definition);
    if (!definition) throw conflict();
    current.update({
      ...view.data,
      definition,
      schemaVersion: plan.target.version,
      version: crypto.randomUUID(),
    });
    current.continue();
    current = await read(request);
  }
}

async function rows(
  store: IDBObjectStore,
  base: string[],
  plan: MigrationPlan,
  guard: () => void,
  cursor?: string,
  publish = false
) {
  const prefix = [...base, 'row'];
  const range = IDBKeyRange.bound(
    cursor ? [...prefix, cursor] : prefix,
    [...prefix, []],
    true,
    true
  );
  const values: unknown[] = await read(store.getAll(range, migrationPage));
  let last = cursor,
    bytes = 0;
  for (const raw of values) {
    guard();
    const row = dataOfRecord.safeParse(raw);
    if (!row.success || (last && row.data.id <= last)) throw mismatch();
    const next = migratedRow(plan, row.data, crypto.randomUUID());
    if (!next)
      throw new PluginError(
        'invalid',
        'A stored record does not fit the migration'
      );
    last = next.id;
    bytes += size(next);
    if (!publish) continue;
    for (const field of plan.source.fields) {
      const key = plan.names.get(field.key);
      const old = row.data.values[field.key];
      if (!key || old === undefined) continue;
      if (field.unique) {
        const index = [...base, 'unique'];
        store.delete([...index, field.key, JSON.stringify(old)]);
        store.add(next.id, [...index, key, JSON.stringify(old)]);
      }
      if (field.targetType && typeof old === 'string') {
        const index = [
          'data',
          base[1],
          base[2],
          field.targetType,
          'references',
          old,
          plan.source.type,
        ];
        store.delete([...index, field.key, next.id]);
        store.add(next.id, [...index, key, next.id]);
      }
    }
    if (plan.target.hierarchy)
      store.put(hierarchyEntry(plan.target, next), [...base, 'tree', next.id]);
    store.put(next, [...prefix, next.id]);
  }
  return { count: values.length, cursor: last, bytes };
}

/** The local type revision changes on each edit. Validation can safely span
 * transactions. The publication transaction independently checks every row,
 * so corrupt or incomplete private state cannot publish an upgrade. */
export function localMigration(
  access: AccessContext,
  scope: BulkScope,
  target: RecordType,
  spec: MigrationSpec
) {
  const { workspace, signal } = scope.session;
  const { host, entry } = access;
  const { manifest } = entry;
  const key = [workspace.id, manifest.id, target.type];
  const schema = ['schema', ...key];
  const base = ['data', ...key];
  const prefix = [...base, 'migration'];
  const pending = [...prefix, 'pending'];
  const ledger = [...prefix, 'audit'];
  const schemaAt = (version: number) => [...prefix, 'schema', version];
  let expected: string | undefined;
  const guard = () => {
    scope.check();
    if (!host.binding.canManageWorkspace || !host.binding.canWriteWorkspace)
      throw denied();
  };
  return async function advance(write: boolean) {
    guard();
    if (typeof indexedDB === 'undefined') throw unavailable();
    let interrupt: (() => void) | undefined;
    try {
      const result = await transact(
        recordDatabase,
        write ? 'readwrite' : 'readonly',
        async store => {
          await assertLocalWorkspace(store, workspace.id);
          const current: unknown = await read(store.get(schema));
          guard();
          if (current === undefined) throw mismatch();
          const { spec: source, count: total, revision } = metadata(current);
          const plan = migrationPlan(source, target, spec);
          if (!plan || !revision) throw mismatch();
          const definitions: unknown[] = await read(
            store.getAll(recordRange('schema', workspace.id, manifest.id), 33)
          );
          if (definitions.length > 32) throw limit();
          for (const other of definitions)
            if (!preservesRelationTargets(plan, metadata(other).spec))
              throw mismatch();
          if (total > 10000) throw limit();
          if (total !== (await read(store.count(recordRange(...base, 'row')))))
            throw mismatch();
          for (const definition of [source, target]) {
            const prior: unknown = await read(
              store.get(schemaAt(definition.version))
            );
            if (prior === undefined) continue;
            const parsed = recordType.safeParse(prior);
            if (!parsed.success || !sameDefinition(parsed.data, definition))
              throw mismatch();
          }
          const sequence = await read(store.count(recordRange(...ledger)));
          if (sequence >= migrationLimit) throw limit();
          if (spec.direction === 'rollback') {
            const latest = await read(store.get([...ledger, sequence]));
            if (
              latest?.direction !== 'upgrade' ||
              latest.toVersion !== source.version ||
              latest.fromVersion !== target.version ||
              latest.stamp !== revision ||
              !reversesMigration(plan, latest.renames)
            )
              throw conflict();
          }
          const stamp = JSON.stringify([
            revision,
            source,
            target,
            host.dataAccount,
            entry.installation,
            manifest.version,
            entry.source.approval,
            spec,
          ]);
          const saved = job
            .optional()
            .safeParse(await read(store.get(pending)));
          if (!saved.success) throw mismatch();
          const active: Job | undefined =
            saved.data?.stamp === stamp ? saved.data : undefined;
          const completed = active?.completed ?? 0;
          if (completed > total || !!completed !== !!active?.cursor)
            throw mismatch();
          const state = (cursor?: Job) =>
            JSON.stringify([
              stamp,
              cursor?.id,
              cursor?.cursor,
              cursor?.completed,
            ]);
          guard();
          if (!write)
            return {
              status: 'preview' as const,
              total,
              completed,
              optional: plan.optional,
              token: state(saved.data),
            };
          if (!expected || expected !== state(saved.data)) throw stale();
          if (completed < total) {
            const page = await rows(store, base, plan, guard, active?.cursor);
            if (page.count !== Math.min(total - completed, migrationPage))
              throw mismatch();
            const progress: Job = {
              stamp,
              id: active?.id ?? crypto.randomUUID(),
              cursor: page.cursor,
              completed: completed + page.count,
            };
            guard();
            store.put(progress, pending);
            return {
              status: 'validated' as const,
              total,
              completed: progress.completed,
              token: state(progress),
            };
          }
          await updateViews(store, base, plan);
          let cursor: string | undefined,
            done = 0,
            bytes = size(target);
          while (done < total) {
            const page = await rows(store, base, plan, guard, cursor, true);
            if (!page.count) throw mismatch();
            cursor = page.cursor;
            done += page.count;
            bytes += page.bytes;
            if (bytes > 64 * 1024 * 1024) throw limit();
          }
          await migrateLocalFiles(store, base, plan.names);
          guard();
          const next = crypto.randomUUID().replaceAll('-', '');
          store.put(
            { spec: target, count: total, bytes, revision: next },
            schema
          );
          store.put(source, schemaAt(source.version));
          store.put(target, schemaAt(target.version));
          store.add(
            {
              ...spec,
              toVersion: target.version,
              stamp: next,
              total,
              actor: host.dataAccount,
              version: manifest.version,
              at: Date.now(),
            },
            [...ledger, sequence + 1]
          );
          store.delete(pending);
          return {
            status: 'complete' as const,
            total,
            completed: total,
            token: undefined,
          };
        },
        {
          strict: write,
          ready: () => {
            guard();
            return true;
          },
          started: stop => {
            interrupt = stop;
            signal.addEventListener('abort', stop, { once: true });
          },
        }
      );
      guard();
      if (!result) throw unavailable();
      expected = result.value.token;
      return result.value;
    } finally {
      if (interrupt) signal.removeEventListener('abort', interrupt);
    }
  };
}
