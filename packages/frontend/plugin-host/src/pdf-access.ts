import {
  type AccessContext,
  type AccessSession,
  denied,
} from './access-session';
import { stale } from './confirmed-change';
import type { GetNote } from './doc-edit';
import type { DataContext } from './doc-handle';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { requireWorkspace } from './metadata-session';
import { type NativePage, nativePage } from './native-page';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

/** Install before the first catalog read. Native page acquisition itself can
 * wait for a handle, and an access loss followed by restoration still expires
 * any result that was in flight at the time. */
export function pdfPage(
  data: DataContext,
  context: AccessContext,
  get: GetNote
) {
  const withHandle = nativePage(data, context, get);
  return async <T>(
    ws: WorkspaceInfo,
    id: string,
    opts: { signal: AbortSignal },
    mode: 'read' | 'write',
    work: (page: NativePage) => Promise<T>
  ) => {
    checkId(ws, id);
    const { binding } = context.host;
    const workspace = binding.require(ws);
    const stop = new AbortController();
    const signal = AbortSignal.any([opts.signal, stop.signal]);
    const invalidate = () => stop.abort(stale());
    let last = binding.access?.known(workspace, id);
    const check = () => {
      const now = binding.access?.known(workspace, id);
      // The guard emits accessChanged also for its own successful replies.
      // Compare effective permissions instead of aborting every request.
      if (
        now?.read === 'denied' ||
        (last?.read === 'allowed' && now?.read !== 'allowed') ||
        (mode === 'write' &&
          (!data.mayWrite() ||
            (binding.activeDocId === id && binding.readOnly) ||
            now?.write === 'denied' ||
            (last?.write === 'allowed' && now?.write !== 'allowed')))
      )
        invalidate();
      last = now;
    };
    const offAccess = binding.accessChanged.subscribe(check);
    const offChange = binding.changes.subscribe(change => {
      if (change.docId === id && change.kind === 'access') invalidate();
    });
    try {
      return await withHandle(ws, id, { signal }, mode, work);
    } finally {
      offChange();
      offAccess();
    }
  };
}

/** A cloud notice can concern any note or a routine workspace upload. Hide
 * the marks and refresh membership. Keep the same viewer ID for a successful
 * recheck and never use a reply overtaken by a newer notice. */
export function pdfReadAccess(
  session: AccessSession,
  id: string,
  redraw: () => void,
  close: () => void
) {
  const busy = () =>
    new PluginError('busy', 'PDF access is changing. Try again.');
  let generation = 0;
  let pending: Promise<void> | undefined;
  const refresh = () => {
    if (session.core.local || session.signal.aborted) return;
    generation++;
    if (pending) return;
    redraw();
    const expired = new AbortController();
    const timer = setTimeout(() => expired.abort(busy()), 10000);
    const task = Promise.resolve().then(async () => {
      for (let attempts = 0; attempts < 8; attempts++) {
        const started = generation;
        await requireWorkspace(session);
        const permitted = await readableSubset(session, [id]);
        session.validate();
        if (started !== generation) continue;
        if (!permitted.has(id)) throw denied();
        pending = undefined;
        redraw();
        return;
      }
      throw busy();
    });
    pending = abortable(expired.signal, task).finally(() =>
      clearTimeout(timer)
    );
    pending.catch(close);
  };
  return {
    refresh,
    ready: () => !pending && !session.signal.aborted,
    generation: () => generation,
    signal: session.signal,
    async wait(signal: AbortSignal) {
      if (pending) await abortable(signal, pending);
      if (pending) throw busy();
      signal.throwIfAborted();
      session.validate();
    },
  };
}
