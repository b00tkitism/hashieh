import type { WorkspaceServerService } from '@affine/core/modules/cloud';
import type { Workspace } from '@affine/core/modules/workspace';
import type { LiveData } from '@toeverything/infra';

/** A single mounted editor and actor. A pending upload belongs to the
 * workspace and avatar revision the user saw when choosing the file. */
export function profileWriter(
  workspace: Workspace,
  servers: WorkspaceServerService,
  owner: LiveData<boolean | null>,
  reduce: (file: File) => Promise<File>
) {
  const local = workspace.flavour === 'local';
  const server = local ? null : servers.server;
  const account = server?.account$.value?.id;
  const stop = new AbortController();
  const close = () => stop.abort();
  const meta = workspace.rootYDoc.getMap('meta');
  const revisions = { name: 0, avatar: 0 };
  const changed = () => {
    if (
      !local &&
      (servers.server !== server ||
        !account ||
        server?.account$.value?.id !== account)
    )
      close();
  };
  const handles = [
    owner.subscribe(value => {
      if (value !== true) close();
    }),
    ...(!local
      ? [
          servers.server$.subscribe(changed),
          server?.account$.subscribe(changed),
        ]
      : []),
  ];
  const observe = (event: { keysChanged: Set<string> }) => {
    if (event.keysChanged.has('avatar')) revisions.avatar++;
    if (event.keysChanged.has('name')) revisions.name++;
  };
  meta.observe(observe);
  let disposed = false;
  function prepare(field: 'name' | 'avatar') {
    const token = ++revisions[field];
    const current = () => {
      changed();
      const state = workspace.engine.doc.localState(workspace.id);
      if (
        stop.signal.aborted ||
        token !== revisions[field] ||
        owner.value !== true ||
        !state.ready ||
        !state.loaded ||
        state.localError ||
        workspace.openOptions.isSharedMode
      )
        throw new Error('Workspace unavailable');
    };
    return async (commit: () => void) => {
      current();
      if (!local) {
        if (!server || !account || globalThis.navigator?.onLine === false)
          throw new Error('No workspace server');
        const { accountId, workspaceId, access } =
          await server.realtime.request(
            'workspace.access.get',
            { workspaceId: workspace.id },
            { signal: stop.signal, timeoutMs: 10000 }
          );
        current();
        if (
          accountId !== account ||
          workspaceId !== workspace.id ||
          access?.role !== 'Owner' ||
          access.permissions?.Workspace_Read !== true ||
          access.permissions.Workspace_Sync !== true ||
          access.permissions.Workspace_Settings_Update !== true ||
          access.permissions.Workspace_Settings_Read !== true
        )
          throw new Error('Workspace access changed');
      }
      commit();
    };
  }
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      close();
      meta.unobserve(observe);
      handles.forEach(handle => handle?.unsubscribe());
    },
    async name(expected: string | undefined, value: string) {
      const apply = prepare('name');
      await apply(() => {
        if ((meta.get('name') ?? undefined) !== expected)
          throw new Error('Workspace name changed');
        workspace.setName(value);
      });
    },
    async avatar(file: File | null) {
      const apply = prepare('avatar');
      if (!file) {
        await apply(() => workspace.setAvatar(''));
        return;
      }
      const reduced = await reduce(file);
      let upload: Promise<string> | undefined;
      await apply(() => {
        upload = workspace.docCollection.blobSync.set(reduced);
      });
      const key = await upload;
      if (!key) throw new Error('Failed to store image');
      await apply(() => workspace.setAvatar(key));
    },
  };
}
