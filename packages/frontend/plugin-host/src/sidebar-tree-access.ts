import { type AccessContext, denied, openAccess } from './access-session';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';

export type SidebarAction =
  | { kind: 'open' | 'action' }
  | { kind: 'drop'; sourceId: string }
  | { kind: 'note'; docId: string };
type Target = SidebarAction & {
  workspaceId: string;
  treeId: string;
  itemId: string;
};

export function noteAvailable({ host, entry }: AccessContext, id: string) {
  const { binding } = host;
  const { workspace } = binding;
  return (
    !!workspace &&
    !host.isShared &&
    host.grants.has(entry, 'notes.read') &&
    validId(id) &&
    binding.hasDocument(id) &&
    !!workspace.docCollection.docs.get(id) &&
    !workspace.docCollection.meta?.getDocMeta(id)?.trash &&
    !isDenied(binding, workspace, id)
  );
}

/** A drag supplies a candidate ID, never authority. Verify the exact
 * workspace note and its current membership before the first disclosure. */
export async function sendNote(
  context: AccessContext,
  request: Target & { kind: 'note' },
  command: string,
  currentOnly: boolean,
  actionSignal: AbortSignal,
  validate: () => void
) {
  const { host, entry } = context;
  const { binding } = host;
  const { workspaceId, docId } = request;
  const ws = { id: workspaceId };
  if (!noteAvailable(context, docId)) throw denied();
  const bound = binding.bindDocument(ws, docId, entry.lifetime);
  if (!bound) throw denied();
  const controller = new AbortController();
  const session = openAccess(
    context,
    ws,
    ['notes.read'],
    AbortSignal.any([actionSignal, controller.signal]),
    true
  );
  const { core, signal, workspace } = session;
  const cancel = () => controller.abort(denied());
  const disconnected = () =>
    controller.abort(new PluginError('offline', 'Reconnect to use this note'));
  const stops: Array<() => void> = [];
  const timer = setTimeout(cancel, 10000);
  const check = () => {
    session.validate();
    validate();
    bound.validate();
    if (
      (currentOnly && binding.activeDocId !== docId) ||
      !noteAvailable(context, docId) ||
      (!core.local && globalThis.navigator?.onLine === false)
    )
      throw denied();
  };
  let running: Promise<unknown> | undefined;
  let generation = 0;
  try {
    check();
    stops.push(binding.activeChanged.subscribe(cancel));
    stops.push(
      binding.changes.subscribe(change => {
        if (
          change.docId === docId &&
          ['access', 'trashed', 'deleted', 'replaced'].includes(change.kind)
        )
          cancel();
      })
    );
    let previous = binding.access?.known(workspace, docId).read;
    stops.push(
      binding.accessChanged.subscribe(() => {
        const now = binding.access?.known(workspace, docId).read;
        if (now === 'denied' || (previous === 'allowed' && now !== 'allowed'))
          cancel();
        previous = now;
      })
    );
    if (!core.local) {
      globalThis.addEventListener?.('offline', disconnected);
      stops.push(() =>
        globalThis.removeEventListener?.('offline', disconnected)
      );
      await session.request(async () => {
        await Promise.all([
          new Promise<void>(ready =>
            stops.push(
              core.access.watchDocumentAccess(
                docId,
                cancel,
                cancel,
                disconnected,
                false,
                ready
              )
            )
          ),
          new Promise<void>(ready =>
            stops.push(
              core.access.watchAccess(
                'workspace.members.changed',
                () => {
                  generation++;
                },
                cancel,
                { ready, offline: disconnected }
              )
            )
          ),
        ]);
      });
    }
    await abortable(signal, host.activate(entry.manifest.id));
    for (let attempt = 0; attempt < 6; attempt++) {
      check();
      const before = generation;
      if (!core.local) {
        await requireWorkspace(session);
        if (!(await readableSubset(session, [docId])).has(docId))
          throw denied();
        const allowed = await session.request(async () =>
          binding.permission?.(workspace, 'Doc_Read', docId, 'fresh')
        );
        if (allowed !== true) throw denied();
      }
      check();
      if (before !== generation) continue;
      running = host.runHandler(entry, command, [request]);
      break;
    }
    if (!running) throw denied();
  } finally {
    clearTimeout(timer);
    stops.forEach(stop => stop());
    session.dispose();
    controller.abort();
  }
  await running;
}
