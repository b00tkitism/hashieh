import type * as Y from 'yjs';

import type { DataContext, documentHandle } from './doc-handle';
import { whenSaved } from './doc-writes';
import { PluginError } from './errors';
import { differences, restore } from './note-undo';
import { purgeTime, wasPurged } from './purge';
import { runningWrite, type TransactOptions } from './transactions';
import type { Workspace, WorkspaceInfo } from './workspace';

type Handle = ReturnType<typeof documentHandle>;
export type GetNote = (
  ws: WorkspaceInfo,
  id: string,
  options: { signal?: AbortSignal; requireContent: true }
) => Promise<Handle>;
type EditOptions = TransactOptions & { signal?: AbortSignal };

export function contentOf(workspace: Workspace, id: string) {
  const document = workspace.docCollection.docs.get(id);
  if (!document) {
    throw new PluginError('closed', 'Closed document');
  }
  return document.spaceDoc;
}

/** Writes to a note and remembers how to take that back. */
export function recordWrite(
  doc: Handle,
  content: Y.Doc,
  work: () => unknown,
  options?: TransactOptions
) {
  let changes: ReturnType<typeof differences> = [];
  let time = 0;
  doc.transact(() => {
    const result = work();
    const record = () => {
      if (content._transaction) {
        changes = differences(content._transaction);
        time = purgeTime();
      }
    };
    // After what the work itself wants done at the end.
    const running = runningWrite(content);
    if (running) {
      running.finish.push(record);
    } else {
      // The handle comes from another copy of this code, as in the test kit.
      record();
    }
    return result;
  }, options);
  return { changes, time };
}
export type RecordedWrite = ReturnType<typeof recordWrite>;

/** What of a write can still be taken back. */
export const remaining = (
  workspace: Workspace,
  id: string,
  { changes, time }: RecordedWrite
) =>
  // What the user has deleted since stays deleted.
  changes.filter(({ path }) => !wasPurged(workspace, id, path, time));

/** Changes a note, on screen or not, and lets go of it afterwards. */
export function noteEditor(context: DataContext, get: GetNote) {
  const { binding } = context;

  async function edit(
    ws: WorkspaceInfo,
    id: string,
    work: (doc: Handle) => unknown,
    { signal, ...options }: EditOptions
  ) {
    const doc = await get(ws, id, { signal, requireContent: true });
    const workspace = binding.require(ws);
    let written: RecordedWrite;
    const restorePriority = workspace.engine.doc.addPriority?.(id, 100);
    try {
      try {
        signal?.throwIfAborted();
        const content = contentOf(workspace, id);
        written = recordWrite(doc, content, () => work(doc), options);
      } finally {
        // It stays loaded until this device has stored the change.
        doc.dispose();
      }
      if (written.changes.length) {
        await whenSaved(context, workspace, [id]);
      }
    } finally {
      restorePriority?.();
    }
    return written;
  }

  return async (
    ws: WorkspaceInfo,
    id: string,
    fn: (doc: Handle) => void,
    options: EditOptions = {}
  ) => {
    context.check('workspace.write');
    if (typeof fn !== 'function') {
      throw new PluginError('invalid', 'Expected a function');
    }
    const edited = await edit(ws, id, fn, options);
    let { changes } = edited;
    let undoing: Promise<void> | undefined;
    const { signal: _, ...rest } = options;
    return {
      changed: changes.length > 0,
      undo() {
        undoing ??= (async () => {
          if (changes.length) {
            const workspace = binding.require(ws);
            const work = () =>
              restore(
                contentOf(workspace, id),
                remaining(workspace, id, edited)
              );
            await edit(ws, id, work, rest);
            changes = [];
          }
        })().finally(() => {
          undoing = undefined;
        });
        return undoing;
      },
    };
  };
}
