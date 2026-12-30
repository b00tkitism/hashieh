import {
  compareNodes,
  hierarchyDepth,
  type HierarchyNode,
  type HierarchyRequest,
  hierarchySlice,
} from '@affine/realtime/record-hierarchy';
import { type RecordType, sameDefinition } from '@affine/realtime/records';

import { type AccessSession, unavailable } from './access-session';
import type { DataContext } from './doc-handle';
import { PluginError } from './errors';
import { read, transact } from './local-database';
import { hierarchyEntries, mismatch } from './record-hierarchy-index';
import { assertLocalWorkspace, recordDatabase } from './record-workspaces';
import { metadata } from './structured-records-local';

const missing = () => new PluginError('not_found', 'Record unavailable');
export async function localHierarchy(
  data: DataContext,
  session: AccessSession,
  spec: RecordType,
  task: HierarchyRequest['task'],
  prefix: string
) {
  if (typeof indexedDB === 'undefined' || !globalThis.crypto?.subtle)
    throw unavailable();
  const { workspace, validate, signal } = session;
  const scope = [workspace.id, data.id, spec.type];
  const anchor = task.action === 'ancestors' ? task.id : task.parent;
  const snapshot = await transact(
    recordDatabase,
    'readonly',
    async store => {
      await assertLocalWorkspace(store, workspace.id);
      const raw: unknown = await read(store.get(['schema', ...scope]));
      if (raw === undefined) throw missing();
      const meta = metadata(raw);
      if (!meta.revision || !sameDefinition(spec, meta.spec)) throw mismatch();
      const nodes = await hierarchyEntries(
        store,
        ['data', ...scope],
        meta.count
      );
      validate();
      if (anchor && !nodes.has(anchor)) throw missing();
      const rows: HierarchyNode[] = [];
      if (task.action === 'children') {
        for (const row of nodes.values())
          if (row.parent === task.parent) rows.push(row);
        rows.sort(compareNodes);
      } else {
        let id: string | null = task.id;
        while (id) {
          const row: HierarchyNode | undefined = nodes.get(id);
          if (!row || rows.length >= hierarchyDepth + 1) throw mismatch();
          if (id !== task.id) rows.push(row);
          nodes.delete(id);
          id = row.parent;
        }
      }
      return { rows, revision: meta.revision };
    },
    { ready: () => !signal.aborted }
  );
  validate();
  if (!snapshot) throw unavailable();
  const { rows, revision } = snapshot.value;
  const key = JSON.stringify([scope, prefix, task.action, anchor, revision]);
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(key)
  );
  validate();
  const stamp = Array.from(new Uint8Array(digest), byte =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return hierarchySlice(task, rows, stamp);
}
