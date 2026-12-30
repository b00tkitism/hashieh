import { type AccessContext, denied, openAccess } from './access-session';
import { PluginError } from './errors';
import type { Host } from './host';
import { invoke } from './lifetime';
import type { ReadableNote } from './note-reader';
import type { WorkspaceInfo } from './workspace';

export type PreviewReason =
  | 'dismissed'
  | 'replaced'
  | 'expired'
  | 'cancelled'
  | 'changed';
const busy = () => new PluginError('busy', 'A preview is already open');
const requests = new WeakSet<Host>();

/** One preview surface per host. A second request cannot evict an existing
 * user preview, nor compete with another pending permission check. */
export function previewSession(
  context: AccessContext,
  ws: WorkspaceInfo,
  docId: string | undefined,
  caller?: AbortSignal,
  registration?: AbortSignal
) {
  const { host } = context;
  const { binding } = host;
  const controller = new AbortController();
  const inputs = [controller.signal];
  if (caller) inputs.push(caller);
  if (registration) inputs.push(registration);
  const session = openAccess(
    context,
    ws,
    [docId === undefined ? 'records.read' : 'notes.read', 'workbench.navigate'],
    AbortSignal.any(inputs),
    true
  );
  if (requests.has(host)) {
    session.dispose();
    throw busy();
  }
  requests.add(host);
  const { signal, workspace, core } = session;
  const closed = Promise.withResolvers<{ reason: PreviewReason }>();
  const stops: Array<() => void> = [
    () => requests.delete(host),
    session.dispose,
  ];
  let done = false;
  const track = (stop: () => void) => {
    if (done) stop();
    else stops.push(stop);
  };
  const end = (
    reason: PreviewReason,
    error = new PluginError('closed', 'Preview closed')
  ) => {
    if (done) return;
    done = true;
    controller.abort(error);
    for (const stop of stops.splice(0).reverse())
      invoke(stop, 'Preview cleanup failed');
    closed.resolve({ reason });
  };
  const abort = () => end(caller?.aborted ? 'cancelled' : 'expired');
  signal.addEventListener('abort', abort, { once: true });
  track(() => signal.removeEventListener('abort', abort));
  if (signal.aborted) abort();

  const deniedAccess = () => end('expired', denied());
  const disconnected = () =>
    end('expired', new PluginError('offline', 'Reconnect to view previews'));
  const check = () => {
    session.validate();
    if (docId !== undefined) {
      const meta = workspace.docCollection.meta?.getDocMeta(docId);
      if (!meta || meta.trash || !binding.hasDocument(docId)) throw denied();
    }
    if (!core.local && globalThis.navigator?.onLine === false) disconnected();
    signal.throwIfAborted();
  };
  const watch = async () => {
    check();
    if (docId === undefined) return; // A structured card has its own policy watch.
    track(
      binding.changes.subscribe(change => {
        if (change.docId !== docId) return;
        if (change.kind === 'access') deniedAccess();
        if (['trashed', 'deleted', 'replaced'].includes(change.kind))
          end('changed');
      })
    );
    let previous = binding.access?.known(workspace, docId).read;
    track(
      binding.accessChanged.subscribe(() => {
        const now = binding.access?.known(workspace, docId).read;
        if (now === 'denied' || (previous === 'allowed' && now !== 'allowed'))
          deniedAccess();
        previous = now;
      })
    );
    if (core.local) return;
    globalThis.addEventListener?.('offline', disconnected);
    track(() => globalThis.removeEventListener?.('offline', disconnected));
    // Keep both pairs of subscriptions through dismissal. A quota-only
    // notification from a normal upload cannot change document rights.
    await session.request(async () => {
      await Promise.all([
        new Promise<void>(ready =>
          track(
            core.access.watchDocumentAccess(
              docId,
              deniedAccess,
              deniedAccess,
              disconnected,
              false,
              ready
            )
          )
        ),
        new Promise<void>(ready =>
          track(
            core.access.watchAccess(
              'workspace.members.changed',
              deniedAccess,
              deniedAccess,
              { ready, offline: disconnected, quotaChanged: () => {} }
            )
          )
        ),
      ]);
    });
    check();
  };
  const authorize = async (note: ReadableNote) => {
    if (docId === undefined) throw denied();
    check();
    await note.authorize();
    if (!core.local) {
      const allowed = await session.request(async () =>
        binding.permission?.(workspace, 'Doc_Read', docId, 'fresh')
      );
      if (allowed !== true) throw denied();
    }
    note.validate();
    check();
  };
  return {
    session,
    track,
    end,
    watch,
    check,
    authorize,
    closed: closed.promise,
  };
}
