import { scoped } from './access-control';
import {
  type AccessContext,
  denied,
  openAccess,
  unavailable,
} from './access-session';
import { readableSubset } from './doc-visibility';
import { abortable, bounded } from './lifetime';
import { isEnabled } from './plugin';
import { isDenied } from './read-permission';
import { validId } from './reviewed-note';

export function available(context: AccessContext, id: string) {
  const { binding } = context.host;
  const { workspace } = binding;
  return (
    !!workspace &&
    validId(id) &&
    id !== workspace.id &&
    binding.hasDocument(id) &&
    !!workspace.docCollection.meta?.getDocMeta(id) &&
    !workspace.docCollection.meta.getDocMeta(id)?.trash &&
    !isDenied(binding, workspace, id)
  );
}

export function editable(context: AccessContext, id: string) {
  const { host, entry } = context;
  const { binding } = host;
  const { workspace } = binding;
  return (
    !!workspace &&
    host.grants.has(entry, 'workspace.write') &&
    binding.access?.known(workspace, id).write !== 'denied' &&
    !(binding.activeDocId === id && binding.readOnly)
  );
}

export function validateSource(
  context: AccessContext,
  workspaceId: string,
  grant:
    | 'notes.read'
    | 'workspace.write'
    | 'workbench.navigate'
    | 'sync.read' = 'notes.read'
) {
  const { host, entry } = context;
  const { workspace } = host.binding;
  if (
    !workspace ||
    workspace.id !== workspaceId ||
    workspace.openOptions?.isSharedMode ||
    host.entries.get(entry.manifest.id) !== entry ||
    !isEnabled(entry.status)
  )
    throw denied();
  context.check(grant);
}

/** One mounted projection or one mobile or row command owns these listeners. Never
 * enumerate the workspace. Check only IDs supplied by the extension or the
 * explicit native selection. A refused ID never receives a subscription. */
export async function checkedRows(
  context: AccessContext,
  workspaceId: string,
  ids: readonly string[],
  pending: AbortSignal,
  withdraw: (offline?: boolean) => void,
  intent: 'display' | 'read' | 'write' | 'navigation' | 'quick-create' | 'sync',
  deliver: (visible: ReadonlySet<string>) => void
) {
  const grant =
    intent === 'navigation'
      ? 'workbench.navigate'
      : intent === 'quick-create'
        ? 'workspace.write'
        : intent === 'sync'
          ? 'sync.read'
          : 'notes.read';
  if (grant !== 'notes.read' && ids.length) throw denied();
  validateSource(context, workspaceId, grant);
  const write = intent === 'write';
  const session = openAccess(
    context,
    { id: workspaceId },
    write ? ['notes.read', 'workspace.write'] : [grant],
    pending,
    true
  );
  const {
    host: { binding },
  } = context;
  const { core, workspace, signal } = session;
  const watched = new Set<string>();
  const known = new Set<string>();
  const inputs = new Set(ids);
  const stops: (() => void)[] = [];
  let closed = false;
  let generation = 0;
  let quota = 0;
  let verified: ReadonlySet<string> | undefined;
  let checking: Promise<void> | undefined;
  const stop = () => {
    if (closed) return;
    closed = true;
    signal.removeEventListener('abort', ended);
    while (stops.length) stops.pop()?.();
    session.dispose();
  };
  function ended() {
    stop();
    if (!pending.aborted) withdraw();
  }
  signal.addEventListener('abort', ended, { once: true });
  const track = (dispose: () => void) => {
    if (closed) dispose();
    else stops.push(dispose);
  };
  const cancel = () => withdraw();
  const offline = () => withdraw(true);
  const check = () => {
    if (closed) throw denied();
    session.validate();
    validateSource(context, workspaceId, grant);
    if (
      binding.workspace !== workspace ||
      (!core.local && globalThis.navigator?.onLine === false)
    )
      throw unavailable();
  };
  const read = async (targets: string[]) => {
    for (let i = 0; i < 3; i++) {
      check();
      const before = generation;
      if (!core.local) {
        const { access } = scoped(
          session,
          await session.request(core.access.workspace)
        );
        if (
          !['Owner', 'Admin', 'Collaborator', 'External'].includes(
            access?.role
          ) ||
          access.permissions?.Workspace_Read !== true ||
          access.permissions?.Workspace_Sync !== true
        )
          throw denied();
      }
      const result = await readableSubset(session, targets);
      check();
      if (before !== generation) continue;
      for (const id of result) if (!available(context, id)) result.delete(id);
      if (intent !== 'display' && result.size !== inputs.size) throw denied();
      return result;
    }
    throw unavailable();
  };
  const permit = async () => {
    if (
      intent === 'quick-create' &&
      (await binding.permission?.(
        workspace,
        'Workspace_CreateDoc',
        undefined,
        'fresh'
      )) !== true
    )
      throw denied();
    for (const id of watched) {
      check();
      if (
        !editable(context, id) ||
        (await binding.permission?.(workspace, 'Doc_Update', id, 'fresh')) !==
          true
      )
        throw denied();
    }
  };
  const verify = async () => {
    if (closed) throw denied();
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = quota;
      check();
      if (write || intent === 'quick-create')
        await bounded(() => abortable(signal, permit()));
      const latest = await read([...watched]);
      check();
      if (before !== quota) continue;
      if (
        write &&
        [...latest].some(
          id =>
            !editable(context, id) ||
            (binding.access &&
              binding.access.known(workspace, id).write !== 'allowed')
        )
      )
        throw denied();
      if (verified) {
        if (
          latest.size !== verified.size ||
          [...verified].some(id => !latest.has(id))
        )
          throw denied();
      } else {
        // Deliver in the same turn as the last successful generation check.
        verified = latest;
        deliver(latest);
      }
      return;
    }
    throw unavailable();
  };
  // Consumers with a persistent read (e.g. delivery diagnostics) need the
  // same fresh permission check before each later release.
  const refresh = () =>
    (checking ??= verify().finally(() => {
      checking = undefined;
    }));
  const quotaChanged = () => {
    generation++;
    quota++;
    if (verified)
      queueMicrotask(() => {
        if (!closed) refresh().catch(cancel);
      });
  };
  try {
    check();
    track(
      binding.changes.subscribe(change => {
        if (
          inputs.has(change.docId) &&
          [
            'access',
            'deleted',
            'trashed',
            'replaced',
            'created',
            'restored',
          ].includes(change.kind)
        )
          cancel();
      })
    );
    track(
      binding.accessChanged.subscribe(() => {
        generation++;
        for (const id of watched) {
          if (!available(context, id) || (write && !editable(context, id)))
            return cancel();
          if (binding.access?.known(workspace, id).read === 'allowed')
            known.add(id);
          else if (known.has(id)) return cancel();
        }
      })
    );
    if (!core.local) {
      await session.request(
        async () =>
          new Promise<void>(ready =>
            track(
              core.access.watchAccess(
                'workspace.members.changed',
                cancel,
                offline,
                { ready, offline, quotaChanged }
              )
            )
          )
      );
    }
    const candidates = [...inputs].filter(id => available(context, id));
    const first = await read(candidates);
    for (const id of first) {
      watched.add(id);
      if (binding.access?.known(workspace, id).read === 'allowed')
        known.add(id);
    }
    if (!core.local && watched.size) {
      await session.request(async () => {
        await Promise.all(
          [...watched].map(
            id =>
              new Promise<void>(ready => {
                check();
                track(
                  core.access.watchDocumentAccess(
                    id,
                    cancel,
                    offline,
                    offline,
                    false,
                    ready
                  )
                );
              })
          )
        );
      });
    }
    await refresh();
    return async () => {
      // An approval cannot reuse an access request started before the user
      // clicked. Let a concurrent background refresh finish, then check again.
      if (checking) await checking;
      await refresh();
    };
  } catch (error) {
    stop();
    throw error;
  }
}
