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

function contentOf(workspace: Workspace, id: string) {
  const document = workspace.docCollection.docs.get(id);
  if (!document) {
    throw new PluginError('closed', 'Closed document');
  }
  return document.spaceDoc;
}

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
    let changes: ReturnType<typeof differences> = [];
    let time = 0;
    const restorePriority = workspace.engine.doc.addPriority?.(id, 100);
    try {
      try {
        signal?.throwIfAborted();
        const content = contentOf(workspace, id);
        doc.transact(() => {
          const result = work(doc);
          // After what the work itself wants done at the end.
          runningWrite(content)?.finish.push(() => {
            if (content._transaction) {
              changes = differences(content._transaction);
              time = purgeTime();
            }
          });
          return result;
        }, options);
      } finally {
        // It stays loaded until this device has stored the change.
        doc.dispose();
      }
      if (changes.length) {
        await whenSaved(context, workspace, [id]);
      }
    } finally {
      restorePriority?.();
    }
    return { changes, time };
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
                // What the user has deleted since stays deleted.
                changes.filter(
                  ({ path }) => !wasPurged(workspace, id, path, edited.time)
                )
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
