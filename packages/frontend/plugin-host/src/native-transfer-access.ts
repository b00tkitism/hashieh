import { type AccessContext, denied, openAccess } from './access-session';
import { stale } from './confirmed-change';
import { readableSubset } from './doc-visibility';
import { hasDocumentList, waitForDocumentList } from './doc-writes';
import { PluginError } from './errors';
import { requireWorkspace } from './metadata-session';
import {
  largeTransfer,
  progress,
  type TransferOptions,
} from './native-transfer-types';
import { isDenied } from './read-permission';
import { checkId } from './reviewed-note';
import type { WorkspaceInfo } from './workspace';

export type TransferAccess = ReturnType<typeof transferAccess>;

/** A transfer holds the same account, grant and workspace from the first
 * user gesture through final dispatch. Each referenced page must be readable
 * and copyable too, even when only its link will appear in the export. */
export function transferAccess(
  context: AccessContext,
  ws: WorkspaceInfo,
  options: TransferOptions,
  sourceId?: string,
  scope?: (id: string) => void
) {
  const { host, entry } = context;
  const stop = new AbortController();
  const external = options.signal
    ? AbortSignal.any([options.signal, stop.signal])
    : stop.signal;
  const session = openAccess(
    context,
    ws,
    sourceId
      ? ['notes.read', 'notes.export']
      : ['workspace.write', 'notes.import'],
    external,
    true
  );
  const { workspace, core, signal, binding } = session;
  const targets = new Map<
    string,
    { title?: string; read: boolean; copy: boolean }
  >();
  const cancel = () => stop.abort(stale());
  const deny = () => stop.abort(denied());
  const required = new Map<string, AbortSignal>();
  const watchers: Array<() => void> = [];
  let generation = 0;
  let verified = -1;
  const refresh = () => {
    generation++;
  };
  const disconnected = () =>
    stop.abort(
      new PluginError('offline', 'Reconnect to confirm transfer permissions')
    );
  const busy = () =>
    new PluginError('busy', 'Transfer permissions are changing. Try again.');
  const need = (name: 'storage' | 'notes.read') => {
    session.validate();
    context.check(name);
    if (!required.has(name)) {
      const grant = host.grants.signal(entry, name);
      grant.throwIfAborted();
      grant.addEventListener('abort', deny, { once: true });
      required.set(name, grant);
    }
  };
  const include = (id: string) => {
    checkId(ws, id);
    scope?.(id);
    if (targets.has(id)) return;
    if (targets.size >= 32) throw largeTransfer();
    targets.set(id, {
      read: binding.access?.known(workspace, id).read === 'allowed',
      copy: binding.access?.copy?.(workspace, id) === 'allowed',
    });
    if (!core.local) {
      // A targeted revocation expires any decision in flight. One broad
      // workspace listener covers unrelated notices, including uploads.
      watchers.push(
        core.access.watchDocumentAccess(
          id,
          deny,
          deny,
          disconnected,
          id === sourceId ? refresh : false
        )
      );
      session.validate();
    }
  };
  const changed = () => {
    for (const [id, previous] of targets) {
      const read = binding.access?.known(workspace, id).read;
      const copy = binding.access?.copy?.(workspace, id);
      // A refresh emits even for its own successful permission check.
      if (
        read === 'denied' ||
        (previous.read && read !== 'allowed') ||
        (sourceId &&
          (copy === 'denied' || (previous.copy && copy !== 'allowed')))
      ) {
        deny();
        return;
      }
      previous.read = read === 'allowed';
      previous.copy = copy === 'allowed';
    }
  };
  const rights = binding.accessChanged.subscribe(changed);
  const changes = binding.changes.subscribe(change => {
    if (!targets.has(change.docId)) return;
    if (change.kind === 'access') deny();
    if (['trashed', 'deleted', 'replaced'].includes(change.kind)) cancel();
  });
  const check = () => {
    session.validate();
    for (const [id, previous] of targets) {
      scope?.(id);
      const meta = workspace.docCollection.meta?.getDocMeta(id);
      if (
        !meta ||
        meta.trash ||
        !binding.hasDocument(id) ||
        isDenied(binding, workspace, id) ||
        (sourceId && binding.access?.copy?.(workspace, id) === 'denied')
      )
        throw denied();
      if (previous.title !== undefined && previous.title !== (meta.title ?? ''))
        throw stale();
    }
  };
  const once = async () => {
    session.validate();
    if (!sourceId && !hasDocumentList(workspace)) {
      await waitForDocumentList({ binding }, workspace, signal);
      session.validate();
    }
    await requireWorkspace(session);
    const ids = [...targets.keys()];
    if (ids.length) {
      const visible = await readableSubset(session, ids);
      if (ids.some(id => !visible.has(id))) throw denied();
    }
    const verify = async (
      action: 'Doc_Copy' | 'Workspace_CreateDoc',
      id?: string
    ) => {
      if (core.local) {
        if (action === 'Workspace_CreateDoc' && !binding.canWriteWorkspace)
          throw new PluginError('read_only', 'The workspace is read-only');
        return;
      }
      const result = await session.request(async () =>
        binding.permission?.(workspace, action, id, 'fresh')
      );
      if (result === false) throw denied();
      if (result !== true)
        throw new PluginError(
          'offline',
          'Reconnect to confirm transfer permissions'
        );
    };
    if (sourceId) {
      for (let start = 0; start < ids.length; start += 8)
        await Promise.all(
          ids.slice(start, start + 8).map(id => verify('Doc_Copy', id))
        );
    } else await verify('Workspace_CreateDoc');
    check();
    for (const [id, prior] of targets)
      prior.title ??= workspace.docCollection.meta?.getDocMeta(id)?.title ?? '';
  };
  const authorize = async () => {
    const timer = setTimeout(() => stop.abort(busy()), 10000);
    try {
      // A workspace notification racing any response invalidates the
      // entire group, including earlier replies about closed notes.
      for (let attempt = 0; attempt < 8; attempt++) {
        const started = generation;
        await once();
        session.validate();
        if (started === generation) {
          verified = started;
          return;
        }
      }
      throw busy();
    } finally {
      clearTimeout(timer);
    }
  };
  const authorized = () => {
    check();
    if (verified !== generation) throw stale();
  };
  const dispose = () => {
    for (const unwatch of watchers.splice(0)) unwatch();
    rights();
    changes();
    for (const grant of required.values())
      grant.removeEventListener('abort', deny);
    stop.abort();
    session.dispose();
  };
  try {
    if (sourceId) include(sourceId);
    else if (!core.local) {
      watchers.push(
        core.access.watchAccess('workspace.members.changed', refresh, deny, {
          ready: () => {},
          offline: disconnected,
        })
      );
      session.validate();
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    binding,
    session,
    workspace,
    signal,
    check,
    cancel,
    include,
    need,
    authorize,
    authorized,
    current() {
      check();
      return verified === generation;
    },
    dispose,
    report: progress(session, options),
  };
}
