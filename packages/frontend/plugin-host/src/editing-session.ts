import { denied, openAccess } from './access-session';
import { readableSubset } from './doc-visibility';
import { type Edit, redraw, replaceField } from './editing-fields';
import type { Source } from './editing-rules';
import { abortable, bounded } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { isWritable } from './targets';

/** The authorization and subscriptions exist only for this native input,
 * including its menu. No callback gets a note handle, DOM or shared type. */
export function editingSession(
  source: Source,
  edit: Edit,
  stop: AbortController,
  live: () => boolean
) {
  const { context, required, get } = source;
  const { entry, host } = context;
  const { binding } = host;
  const { field, editor } = edit;
  const { docId } = field;
  const ws = { id: field.workspaceId };
  const session = openAccess(context, ws, required, stop.signal, true);
  const { workspace, signal } = session;
  const write = !!(source.rule || source.complete);
  const current = () => {
    session.validate();
    const meta = workspace.docCollection.meta?.getDocMeta(docId);
    if (
      !isEnabled(entry.status) ||
      host.entries.get(entry.manifest.id) !== entry ||
      binding.activeDocId !== docId ||
      !meta ||
      meta.trash ||
      workspace.docCollection.docs.get(docId)?.spaceDoc !==
        editor.store.spaceDoc ||
      !binding.hasDocument(docId) ||
      isDenied(binding, workspace, docId) ||
      !isWritable(binding, workspace, docId) ||
      !live()
    )
      throw denied();
  };
  const cancel = () => stop.abort();
  const verify = () => {
    try {
      current();
    } catch {
      cancel();
    }
  };
  const cleanup = [
    binding.selected.subscribe(verify),
    binding.viewChanged.subscribe(verify),
    binding.accessChanged.subscribe(verify),
    binding.changes.subscribe(change => {
      if (change.docId === docId) verify();
    }),
  ];
  const dispose = () => {
    signal.removeEventListener('abort', cancel);
    stop.signal.removeEventListener('abort', dispose);
    while (cleanup.length) cleanup.pop()?.();
    session.dispose();
  };
  stop.signal.addEventListener('abort', dispose, { once: true });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const off = binding.access?.watch(docId);
    if (off) cleanup.push(off);
    current();
  } catch (error) {
    dispose();
    throw error;
  }

  const authorize = async () => {
    current();
    await requireWorkspace(session);
    if (!(await readableSubset(session, [docId])).has(docId)) throw denied();
    if (write) {
      const writable = async () =>
        binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
      const ok = session.core.local
        ? await bounded(() => abortable(signal, writable()))
        : await session.request(writable);
      if (ok !== true) throw denied();
    }
    current();
  };

  const commit = async (
    start: number,
    text: string,
    beforeWrite: () => void
  ) => {
    if (!write) throw denied();
    current();
    const doc = await get(ws, docId, { signal, requireContent: true });
    try {
      await authorize();
      current();
      let changed = false;
      doc.transact(() => {
        current();
        beforeWrite();
        changed = replaceField(edit, start, text);
      });
      if (changed) await redraw(edit, start + text.length);
      return changed;
    } finally {
      doc.dispose();
    }
  };
  return { source, signal, current, authorize, commit, dispose };
}
export type EditingSession = ReturnType<typeof editingSession>;
