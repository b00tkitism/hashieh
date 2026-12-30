import {
  type AccessContext,
  type AccessSession,
  denied,
  openAccess,
} from './access-session';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { abortable } from './lifetime';
import { hasWriters } from './local-writer';
import { requireWorkspace } from './metadata-session';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';
import type {
  Destination,
  LayoutAdapter,
  NativeLayout,
  NativePane,
} from './workbench-layout-types';
import type { WorkspaceInfo } from './workspace';

const nativeRoutes = new Map<string, Destination>([
  ['/all', 'all'],
  ['/trash', 'trash'],
  ['/tag', 'tags'],
  ['/collection', 'collections'],
]);

export function route(
  pane: NativePane
): { kind: Destination; docId?: string } | undefined {
  const kind = nativeRoutes.get(pane.path);
  if (kind) return { kind };
  if (!pane.path.startsWith('/')) return;
  const id = pane.path.slice(1);
  if (!id || id.includes('/') || !validId(id)) return;
  return { kind: 'document', docId: id };
}

export const expired = () =>
  new PluginError('stale', 'Read the workspace layout again');
export const unavailable = () =>
  new PluginError('unavailable', 'This layout is unavailable');
const busy = () =>
  new PluginError('busy', 'Save pending work before closing this pane');
const offline = () =>
  new PluginError('offline', 'Reconnect to confirm layout access');
export type LayoutCheck = {
  session: AccessSession;
  adapter: LayoutAdapter;
  refresh: () => Promise<NativeLayout>;
  check: () => void;
  apply: (
    action: Parameters<LayoutAdapter['apply']>[0],
    validate: () => void,
    dispatch: () => void
  ) => Promise<void>;
  paneSafe: () => void;
};

/** One continuous account, workspace, layout and set of grants throughout
 * a read or a confirmation. Reauthorize only the views in this workspace. */
export async function withLayout<T>(
  context: AccessContext,
  ws: WorkspaceInfo,
  write: boolean,
  external: AbortSignal | undefined,
  run: (scope: LayoutCheck) => Promise<T>
) {
  const { host } = context;
  const { binding } = host;
  const controller = new AbortController();
  const session = openAccess(
    context,
    ws,
    write
      ? ['workbench.read', 'notes.read', 'workbench.manage']
      : ['workbench.read', 'notes.read'],
    external
      ? AbortSignal.any([external, controller.signal])
      : controller.signal,
    true
  );
  const { workspace, core, signal } = session;
  const stop: Array<() => void> = [];
  const dirty = () => controller.abort(expired());
  const disconnected = () => controller.abort(offline());
  const refused = () => controller.abort(denied());
  let end: ReturnType<typeof setTimeout> | undefined;
  const timeout = () => {
    clearTimeout(end);
    end = setTimeout(
      () =>
        controller.abort(
          new PluginError('timeout', 'Workspace layout timed out')
        ),
      20000
    );
  };
  try {
    timeout();
    if (binding.waitForNavigation)
      await abortable(signal, binding.waitForNavigation(signal));
    session.validate();
    const bind = binding.paneLayout;
    if (!bind) throw unavailable();
    const adapter = bind();
    const stopWatching = adapter.watch(dirty);
    stop.push(stopWatching);
    let permitted = new Set<string>();
    const check = () => {
      session.validate();
      if (binding.paneLayout !== bind) throw expired();
      if (!core.local && globalThis.navigator?.onLine === false)
        throw offline();
      adapter.check();
      for (const id of permitted) if (!visible(id)) throw expired();
    };
    const visible = (id: string) =>
      id !== workspace.id &&
      binding.hasDocument(id) &&
      !workspace.docCollection.meta?.getDocMeta(id)?.trash &&
      !isDenied(binding, workspace, id);
    check();
    const changed = binding.accessChanged.subscribe(dirty);
    stop.push(
      changed,
      binding.changes.subscribe(change => {
        if (change.kind === 'access') dirty();
      })
    );
    const capture = await abortable(signal, adapter.capture(signal));
    check();
    const all = capture.tabs.flatMap(tab => tab.panes);
    if (capture.tabs.length > 64 || all.length > 96)
      throw new PluginError('limit', 'Too many workspace views');
    const ids = [
      ...new Set(
        all.flatMap(pane => {
          const id = route(pane)?.docId;
          return id && visible(id) ? [id] : [];
        })
      ),
    ];
    // Never open a document stream until the server confirms the viewer.
    if (!core.local) await requireWorkspace(session);
    const candidates = [...(await readableSubset(session, ids))];
    if (!core.local) {
      globalThis.addEventListener?.('offline', disconnected);
      stop.push(() =>
        globalThis.removeEventListener?.('offline', disconnected)
      );
      await session.request(async () => {
        const ready = new Promise<void>(resolve => {
          stop.push(
            core.access.watchAccess(
              'workspace.members.changed',
              dirty,
              refused,
              { ready: resolve, offline: disconnected }
            )
          );
        });
        const documents = candidates.map(
          id =>
            new Promise<void>(resolve => {
              stop.push(
                core.access.watchDocumentAccess(
                  id,
                  dirty,
                  refused,
                  disconnected,
                  false,
                  resolve
                )
              );
            })
        );
        await Promise.all([ready, ...documents]);
      });
    }
    const refresh = async () => {
      timeout();
      check();
      await requireWorkspace(session);
      const allowed = await readableSubset(session, candidates);
      permitted = allowed;
      const latest = await abortable(signal, adapter.capture(signal));
      check();
      if (JSON.stringify(latest) !== JSON.stringify(capture)) throw expired();
      const tabs = latest.tabs.filter(
        tab =>
          tab.panes.length &&
          tab.panes.every(pane => {
            const target = route(pane);
            if (!target) return false;
            return (
              !target.docId ||
              (visible(target.docId) && allowed.has(target.docId))
            );
          })
      );
      clearTimeout(end);
      return { desktop: latest.desktop, tabs };
    };
    const paneSafe = () => {
      if (host.unsavedWork.labels().length || hasWriters()) throw busy();
    };
    return await run({
      session,
      adapter,
      refresh,
      check,
      paneSafe,
      async apply(action, validate, dispatch) {
        timeout();
        validate();
        await abortable(
          signal,
          adapter.apply(action, validate, () => {
            validate();
            stopWatching();
            dispatch();
            // After sending a tab command its effect may precede the reply.
            clearTimeout(end);
            end = setTimeout(
              () =>
                controller.abort(
                  new PluginError(
                    'timeout',
                    'Read the layout before retrying this action'
                  )
                ),
              10000
            );
          })
        );
      },
    });
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (error instanceof PluginError) throw error;
    throw unavailable();
  } finally {
    clearTimeout(end);
    for (const release of stop) release();
    session.dispose();
    controller.abort();
  }
}
