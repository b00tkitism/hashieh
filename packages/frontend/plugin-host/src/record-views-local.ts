import {
  maxSavedViews,
  savedView,
  type StoredView,
  type ViewChange,
  viewFields,
} from '@affine/realtime/record-views';
import { type RecordType, sameDefinition } from '@affine/realtime/records';
import { z } from 'zod';

import { type AccessSession, denied, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import {
  assertLocalWorkspace,
  recordDatabase,
  recordRange,
} from './record-workspaces';
import { metadata } from './structured-records-local';

const entry = savedView.extend({ schemaVersion: z.number().int().positive() });

const mismatch = () =>
  new PluginError('version', 'Prepare the matching record type first');

export function localViews(
  data: DataContext,
  session: AccessSession,
  spec: RecordType,
  account: string
) {
  const { workspace, signal, validate } = session;
  const scope = [workspace.id, data.id, spec.type];
  const base = ['data', ...scope, 'view', account];
  async function run<T>(
    work: (views: StoredView[], store: IDBObjectStore) => T,
    write = false
  ): Promise<T> {
    if (typeof indexedDB === 'undefined') throw unavailable();
    const result = await transact(
      recordDatabase,
      write ? 'readwrite' : 'readonly',
      async store => {
        await assertLocalWorkspace(store, workspace.id);
        const raw: unknown = await read(store.get(['schema', ...scope]));
        if (raw === undefined)
          throw new PluginError('not_found', 'Prepare records first');
        if (!sameDefinition(metadata(raw).spec, spec)) throw mismatch();
        const request = store.openCursor(recordRange(...base));
        const views: StoredView[] = [];
        let cursor = await read(request);
        while (cursor) {
          validate();
          const value = entry.safeParse(cursor.value);
          if (
            !value.success ||
            views.length >= maxSavedViews ||
            !Array.isArray(cursor.key) ||
            cursor.key.at(-1) !== value.data.id ||
            value.data.schemaVersion !== spec.version ||
            value.data.definition.visibility !== 'private' ||
            !viewFields(spec, value.data.definition)
          )
            throw mismatch();
          const { id, version, definition } = value.data;
          views.push({ id, version, definition });
          cursor.continue();
          cursor = await read(request);
        }
        validate();
        return work(views, store);
      },
      { ready: () => !signal.aborted, strict: write }
    );
    validate();
    if (!result) throw unavailable();
    return result.value;
  }
  function preview(views: StoredView[], change: ViewChange) {
    if (!data.binding.canWriteWorkspace) throw denied();
    if (change.visibility !== 'private') throw unavailable();
    const { id, definition, expected } = change;
    const before = views.find(view => view.id === id) ?? null;
    if ((before?.version ?? null) !== expected)
      throw new PluginError('stale', 'Reload the view');
    if (definition) {
      const q = definition.query;
      if (
        q.filters?.length ||
        q.search ||
        q.sort ||
        q.groupBy ||
        q.measure ||
        q.grouping ||
        q.where
      )
        throw new PluginError(
          'unavailable',
          'Advanced views require a connected workspace'
        );
      if (!before && views.length === maxSavedViews)
        throw new PluginError('limit', 'Remove a view first');
      if (
        definition.default &&
        views.some(view => view.id !== id && view.definition.default)
      )
        throw new PluginError('conflict', 'Unset the existing default first');
    }
    return before;
  }
  return {
    list: () =>
      run(views =>
        views.sort(
          (a, b) => Number(b.definition.default) - Number(a.definition.default)
        )
      ),
    get: (id: string) =>
      run(views => {
        const view = views.find(view => view.id === id);
        if (!view) throw new PluginError('not_found', 'View unavailable');
        return view;
      }),
    plan: (change: ViewChange) => run(views => preview(views, change)),
    commit: (change: ViewChange, check: () => void) =>
      run((views, store) => {
        const { id, definition } = change;
        preview(views, change);
        const key = [...base, id];
        check();
        if (!definition) {
          store.delete(key);
          return null;
        }
        const view = { id, version: crypto.randomUUID(), definition };
        store.put({ ...view, schemaVersion: spec.version }, key);
        return view;
      }, true),
  };
}
