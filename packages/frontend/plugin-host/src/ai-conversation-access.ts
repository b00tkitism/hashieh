import { type AccessContext, denied, openAccess } from './access-session';
import { aiAuthorization } from './ai';
import {
  type ChatAdapter,
  type ChatTarget,
  fromHistory,
  stale,
  unavailable,
} from './ai-conversation-state';
import { readableSubset } from './doc-visibility';
import { PluginError } from './errors';
import { abortable, invoke } from './lifetime';
import { requireWorkspace } from './metadata-session';
import type { Options } from './plugin';
import type { WorkspaceInfo } from './workspace';

export async function chatAccess(
  context: AccessContext,
  options: Options,
  ws: WorkspaceInfo,
  caller?: AbortSignal
) {
  const { host, entry, check } = context;
  check('ai.conversations');
  check('notes.read');
  const { binding, aiAccount: account } = host;
  const load = options.aiConversations;
  if (!account || !load || host.isShared) throw unavailable();
  const approved = aiAuthorization(host, entry, options);
  const end = new AbortController();
  const session = openAccess(
    context,
    ws,
    ['ai.conversations', 'notes.read'],
    caller ? AbortSignal.any([caller, end.signal]) : end.signal,
    true
  );
  const { core, signal, workspace } = session;
  const cleanups: Array<() => void> = [];
  const subscription = entry.lifetime.add(() => {
    signal.removeEventListener('abort', close);
    end.abort(stale());
    for (const stop of cleanups.splice(0).reverse())
      invoke(stop, 'Chat cleanup failed');
    session.dispose();
  }, 'ai-conversation');
  function close() {
    subscription.dispose();
  }
  function track(stop: () => void) {
    if (signal.aborted) stop();
    else cleanups.push(stop);
  }
  signal.addEventListener('abort', close, { once: true });
  try {
    const sources = new Map<string, { read: boolean; copy: boolean }>();
    let adapter: ChatAdapter | undefined;
    const validate = () => {
      session.validate();
      approved();
      if (
        host.aiAccount !== account ||
        host.isShared ||
        binding.workspace !== workspace ||
        (!core.local && session.account?.id !== account)
      )
        throw denied();
      if (globalThis.navigator?.onLine === false)
        throw new PluginError('offline', 'Reconnect to review chat text');
      adapter?.validate();
      for (const [id, previous] of sources) {
        const meta = workspace.docCollection.meta?.getDocMeta(id);
        const read = binding.access?.known(workspace, id).read;
        const copy = binding.access?.copy?.(workspace, id);
        if (
          !meta ||
          meta.trash ||
          !binding.hasDocument(id) ||
          read === 'denied' ||
          copy === 'denied' ||
          (previous.read && read !== 'allowed') ||
          (previous.copy && copy !== 'allowed')
        )
          throw denied();
        previous.read = read === 'allowed';
        previous.copy = copy === 'allowed';
      }
    };
    const refresh = () => {
      try {
        validate();
      } catch {
        close();
      }
    };
    validate();
    track(host.updates.subscribe(refresh));
    globalThis.addEventListener?.('offline', close);
    track(() => globalThis.removeEventListener?.('offline', close));
    if (!core.local) {
      await session.request(
        async () =>
          new Promise<void>(ready => {
            track(
              core.access.watchAccess(
                'workspace.members.changed',
                close,
                close,
                {
                  ready,
                  offline: close,
                  quotaChanged: () => {},
                }
              )
            );
          })
      );
    }
    await requireWorkspace(session, 'Workspace_Copilot');
    validate();
    adapter = await abortable(signal, load(account));
    validate();
    track(adapter.watchAccess(close));
    track(binding.accessChanged.subscribe(refresh));
    track(
      binding.changes.subscribe(change => {
        if (
          sources.has(change.docId) &&
          ['access', 'deleted', 'replaced', 'trashed'].includes(change.kind)
        )
          close();
      })
    );
    validate();
    const native = adapter;
    const watch = async (ids: string[]) => {
      for (const id of ids) sources.set(id, { read: false, copy: false });
      validate();
      if (!core.local && ids.length)
        await session.request(async () =>
          Promise.all(
            ids.map(
              id =>
                new Promise<void>(ready => {
                  track(
                    core.access.watchDocumentAccess(
                      id,
                      close,
                      close,
                      close,
                      false,
                      ready
                    )
                  );
                })
            )
          )
        );
      validate();
    };
    const authorize = async (target: ChatTarget, discover = false) => {
      validate();
      await requireWorkspace(session, 'Workspace_Copilot');
      const ids = [...sources.keys()];
      if (!core.local && ids.length) {
        const visible = await readableSubset(session, ids);
        if (ids.some(id => !visible.has(id))) throw denied();
        for (let start = 0; start < ids.length; start += 8) {
          await Promise.all(
            ids.slice(start, start + 8).map(async id => {
              const copied = await session.request(async () =>
                binding.permission?.(workspace, 'Doc_Copy', id, 'fresh')
              );
              if (copied !== true) throw denied();
            })
          );
        }
      }
      validate();
      if (target.workspaceId !== workspace.id) throw denied();
      const history = await session.request(signal =>
        native.history(target, signal)
      );
      validate();
      if (!history) throw stale();
      const text = fromHistory(target, history);
      const unknown = text.documents.filter(id => !sources.has(id));
      // Locally composed rows can lack the persisted source receipt. Watch
      // any additional IDs, then authorize the whole set before the picker.
      if (unknown.length) {
        if (!discover || sources.size + unknown.length > 32) throw denied();
        await watch(unknown);
        return null;
      }
      return { history, text };
    };
    return {
      session,
      adapter: native,
      signal,
      track,
      close,
      validate,
      authorize: async (target: ChatTarget, discover = false) => {
        const value =
          (await authorize(target, discover)) ?? (await authorize(target));
        if (!value) throw denied();
        return value;
      },
      watch,
    };
  } catch (error) {
    close();
    throw error;
  }
}

export type ChatAccess = Awaited<ReturnType<typeof chatAccess>>;
