import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import type { ActionKind, MenuSnapshot } from './database-actions-target';
import { readableSubset } from './doc-visibility';
import { abortable } from './lifetime';
import { requireWorkspace } from './metadata-session';

export const readMenu = ['notes.read', 'editor.observe'] as const;
export const writeMenu = [...readMenu, 'workspace.write'] as const;

export interface MenuRegistration {
  context: AccessContext;
  command: string;
  kind: ActionKind;
  write: boolean;
  signal: AbortSignal;
  scope(session: AccessSession): string;
  active(): boolean;
}

export function menuSession(
  record: MenuRegistration,
  snapshot: MenuSnapshot,
  signal?: AbortSignal
) {
  return openAccess(
    record.context,
    { id: snapshot.address.workspaceId },
    record.write ? writeMenu : readMenu,
    signal ? AbortSignal.any([signal, record.signal]) : record.signal,
    true
  );
}

/** Do not reuse the answer from opening a view. Observe invalidation before
 * the first fresh read, including changes received while Doc_Update waits. */
export async function invokeDatabaseAction(
  record: MenuRegistration,
  snapshot: MenuSnapshot,
  version: string
) {
  const { host, entry } = record.context;
  const { binding } = host;
  const { command, kind, write } = record;
  const { docId } = snapshot.address;
  const controller = new AbortController();
  const session = menuSession(record, snapshot, controller.signal);
  const { core, workspace, signal } = session;
  const cancel = () => controller.abort(denied());
  const timer = setTimeout(cancel, 10000);
  const stops: Array<() => void> = [];
  let generation = 0;
  let previous = binding.access?.known(workspace, docId);
  const check = () => {
    session.validate();
    snapshot.live();
    if (
      !record.active() ||
      record.scope(session) !== version ||
      (write && !snapshot.writable(kind))
    )
      throw denied();
  };
  const changed = () => {
    const next = binding.access?.known(workspace, docId);
    if (
      next?.read === 'denied' ||
      (previous?.read === 'allowed' && next?.read !== 'allowed') ||
      (previous?.write === 'allowed' && next?.write !== 'allowed') ||
      (write && next?.write === 'denied')
    )
      cancel();
    previous = next;
  };
  let running: Promise<unknown> | undefined;
  try {
    check();
    stops.push(binding.activeChanged.subscribe(cancel));
    stops.push(binding.accessChanged.subscribe(changed));
    stops.push(
      binding.changes.subscribe(change => {
        if (
          change.docId === docId &&
          ['access', 'trashed', 'deleted', 'replaced'].includes(change.kind)
        )
          cancel();
      })
    );
    const selected = snapshot.logic.selection$.peek();
    stops.push(
      snapshot.logic.selection$.subscribe(value => {
        if (value !== selected) cancel();
      })
    );
    stops.push(
      snapshot.view.manager.currentViewId$.subscribe(id => {
        if (id !== snapshot.address.viewId) cancel();
      })
    );
    stops.push(
      snapshot.logic.root.currentView$.subscribe(active => {
        if (active !== snapshot.logic) cancel();
      })
    );
    const readonly = snapshot.view.readonly$.peek();
    stops.push(
      snapshot.view.readonly$.subscribe(value => {
        if (value !== readonly) cancel();
      })
    );
    if (!core.local) {
      stops.push(
        core.access.watchDocumentAccess(docId, cancel, cancel, cancel, () => {
          generation++;
        })
      );
    }
    check();
    await abortable(signal, host.activate(entry.manifest.id));
    for (let attempt = 0; attempt < 6; attempt++) {
      check();
      const before = generation;
      await requireWorkspace(session);
      if (!(await readableSubset(session, [docId])).has(docId)) throw denied();
      const requested =
        snapshot.writable(kind) && host.grants.has(entry, 'workspace.write');
      const request = async () =>
        binding.permission?.(workspace, 'Doc_Update', docId, 'fresh');
      const allowed =
        requested &&
        (core.local
          ? await abortable(signal, request())
          : await session.request(request)) === true;
      const writable =
        allowed &&
        host.grants.has(entry, 'workspace.write') &&
        snapshot.writable(kind);
      if (write && !writable) throw denied();
      if (before !== generation) continue;
      const args = snapshot.args(kind, writable);
      // The final identity comparison and actual invocation are synchronous.
      check();
      if (before !== generation) continue;
      running = host.runHandler(entry, command, [args]);
      break;
    }
    if (!running) throw denied();
  } finally {
    clearTimeout(timer);
    stops.forEach(stop => stop());
    session.dispose();
    controller.abort();
  }
  return running;
}
