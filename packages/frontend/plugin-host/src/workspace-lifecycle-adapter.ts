import type { Server } from '../../core/src/modules/cloud/entities/server';
import type { ServersService } from '../../core/src/modules/cloud/services/servers';
import type { WorkspacesService } from '../../core/src/modules/workspace/services/workspaces';
import { denied } from './access-session';
import { PluginError } from './errors';
import { validId } from './reviewed-note';
import {
  type KnownWorkspace,
  type Workspace,
  WorkspaceBinding,
} from './workspace';
import { workspaceReview } from './workspace-lifecycle-dialog';

export type WorkspaceJump = (
  id: string,
  page: string,
  logic?: undefined,
  options?: { search: URLSearchParams }
) => void;

type NativeOptions = {
  workspaces: WorkspacesService;
  profiles: () => KnownWorkspace[];
  servers: ServersService;
  localCreation: () => boolean;
  mobile: boolean;
  available: () => boolean;
  canLeave: () => boolean;
  uncover: () => void;
  jump: WorkspaceJump;
};

export type Destination = {
  flavour: string;
  provider: object;
  cloud?: { server: Server; address: string; accountId: string };
};

export type Candidate = { id: string; name?: string; destination: Destination };
export type Creation = { name: string; destination: Destination };
export const changed = (reason = 'Choose the workspace again') =>
  new PluginError('stale', reason);
export const unavailable = () =>
  new PluginError('unavailable', 'Workspace action unavailable');

function serverAddress(server: Server) {
  if (!URL.canParse(server.baseUrl)) return;
  const url = new URL(server.baseUrl);
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  return url.href;
}

function watchRights(
  server: Server,
  workspaceId: string,
  ready: () => void,
  invalidated: (error: PluginError) => void,
  offline: () => void
) {
  const started = new Set<string>();
  const watch = (
    topic: 'workspace.access.changed' | 'workspace.members.changed'
  ) =>
    server.realtime
      .subscribe(topic, { workspaceId }, { endOnDisconnect: true })
      .subscribe({
        next(event) {
          if (
            event &&
            typeof event === 'object' &&
            'type' in event &&
            event.type === 'ready'
          ) {
            started.add(topic);
            if (started.size === 2) ready();
          } else if (
            !(
              topic === 'workspace.access.changed' &&
              event &&
              typeof event === 'object' &&
              'changed' in event &&
              event.changed === true &&
              'reason' in event &&
              event.reason === 'quota-state-changed'
            )
          )
            invalidated(changed('Workspace access changed'));
        },
        error: () =>
          invalidated(changed('Workspace access could not be verified')),
        complete: offline,
      });
  const first = watch('workspace.access.changed');
  try {
    first.add(watch('workspace.members.changed'));
  } catch (error) {
    first.unsubscribe();
    throw error;
  }
  return () => first.unsubscribe();
}

/** The router resolves by ID, even when it also receives server hints. Never
 * navigate with a duplicate ID or with a caller-provided route or server. */
export function createWorkspaceLifecycleAdapter({
  workspaces,
  profiles,
  servers,
  localCreation,
  mobile,
  available,
  canLeave,
  uncover,
  jump,
}: NativeOptions) {
  const provider = (flavour: string) =>
    workspaces.getWorkspaceFlavourProvider({ id: '', flavour });
  const destinations: Destination[] = [];
  const local = provider('local');
  if (local) destinations.push({ flavour: 'local', provider: local });
  for (const server of servers.servers$.value) {
    const flavour = server.id;
    const accountId = server.account$.value?.id;
    const address = serverAddress(server);
    const registered = provider(flavour);
    if (!accountId || !address || !registered || flavour === 'local') continue;
    destinations.push({
      flavour,
      provider: registered,
      cloud: { server, address, accountId },
    });
  }
  const eligible = destinations.filter(site => site.cloud || localCreation());
  const byFlavour = new Map(destinations.map(site => [site.flavour, site]));
  const known = () => workspaces.list.workspaces$.value;
  const ids = new Map<string, number>();
  for (const { id } of known()) ids.set(id, (ids.get(id) ?? 0) + 1);
  // Reuse the host's live names. Calling the profile service again on each
  // guard check would acquire another native profile-pool reference.
  const initial = new Map(profiles().map(row => [row.id, row]));
  const rows: Candidate[] = [];
  for (const metadata of known()) {
    const { id, flavour } = metadata;
    const destination = byFlavour.get(flavour);
    if (!destination || ids.get(id) !== 1 || !validId(id)) continue;
    const profile = initial.get(id);
    const name = profile?.flavour === flavour ? profile.name : undefined;
    rows.push({ id, name, destination });
  }
  const checkDestination = (site: Destination) => {
    const { flavour, cloud } = site;
    if (provider(flavour) !== site.provider)
      throw changed('Workspace provider changed');
    if (cloud) {
      const { server, address, accountId } = cloud;
      const matches = servers.servers$.value.filter(
        item => item.id === flavour
      );
      if (
        matches.length !== 1 ||
        matches[0] !== server ||
        server.account$.value?.id !== accountId ||
        serverAddress(server) !== address
      )
        throw changed('Workspace account changed');
    }
  };
  const expired = new Set<string>();
  const checkRow = (row: Candidate) => {
    if (expired.has(row.id)) throw changed('Workspace left the list');
    checkDestination(row.destination);
    const matches = known().filter(item => item.id === row.id);
    if (matches.length !== 1 || matches[0].flavour !== row.destination.flavour)
      throw changed('Workspace identity changed');
    if (
      profiles().find(
        item => item.id === row.id && item.flavour === row.destination.flavour
      )?.name !== row.name
    )
      throw changed('Workspace name changed');
  };
  const checkCreation = (site: Destination) => {
    checkDestination(site);
    if (!eligible.includes(site) || (!site.cloud && !localCreation()))
      throw unavailable();
  };
  return {
    review: workspaceReview,
    rows,
    eligible,
    checkRow,
    checkCreation,
    available,
    canLeave,
    uncover,
    /** Reusing an account, server or active ID after removing it must not
     * make a previous approval valid again. */
    watch(validate: () => void, invalidated: (error: PluginError) => void) {
      const inspect = () => {
        try {
          validate();
          for (const site of destinations) checkDestination(site);
        } catch (error) {
          invalidated(error instanceof PluginError ? error : changed());
        }
      };
      const subscription = servers.servers$.subscribe(inspect);
      try {
        for (const { cloud } of destinations)
          if (cloud) subscription.add(cloud.server.account$.subscribe(inspect));
        subscription.add(
          workspaces.list.workspaces$.subscribe(entries => {
            // A picker can still display a candidate while the repository drops
            // and restores it. That is a new choice, even with the same ID.
            const visible = new Map<string, string | undefined>();
            for (const { id, flavour } of entries)
              visible.set(id, visible.has(id) ? undefined : flavour);
            for (const row of rows)
              if (visible.get(row.id) !== row.destination.flavour)
                expired.add(row.id);
            inspect();
          })
        );
        return () => subscription.unsubscribe();
      } catch (error) {
        subscription.unsubscribe();
        throw error;
      }
    },
    watchRights,
    /** Hold a second native workspace without changing the app's active
     * session. Never reuse its permission cache or editor references. */
    retainSource(row: Candidate, current: WorkspaceBinding) {
      checkRow(row);
      if (row.id === current.workspace?.id || !rows.includes(row))
        throw changed();
      const reference = workspaces.open({
        metadata: { id: row.id, flavour: row.destination.flavour },
      });
      const binding = new WorkspaceBinding();
      let released = false;
      const dispose = () => {
        if (released) return;
        released = true;
        try {
          binding.set();
        } finally {
          reference.dispose();
        }
      };
      try {
        const workspace = reference.workspace as unknown as Workspace;
        if (
          workspace.id !== row.id ||
          workspace.flavour !== row.destination.flavour ||
          workspace.openOptions?.isSharedMode
        )
          throw changed();
        binding.documents = current.documents;
        binding.organisation = current.organisation;
        if (!current.bindSourcePermissions) throw unavailable();
        current.bindSourcePermissions(binding);
        binding.set(workspace, undefined, true);
        checkRow(row);
        return { binding, dispose };
      } catch (error) {
        dispose();
        throw error;
      }
    },
    async mayOpen(row: Candidate, signal: AbortSignal) {
      const site = row.destination.cloud;
      if (!site) return;
      const { access, accountId, workspaceId } =
        await site.server.realtime.request(
          'workspace.access.get',
          { workspaceId: row.id },
          { signal, timeoutMs: 10000 }
        );
      if (
        accountId !== site.accountId ||
        workspaceId !== row.id ||
        access?.permissions?.Workspace_Read !== true ||
        access?.permissions?.Workspace_Sync !== true
      )
        throw denied();
    },
    async mayCreate(site: Destination, signal: AbortSignal) {
      if (!site.cloud) return;
      const { server, accountId } = site.cloud;
      // Use the native server client and its session, never credentials,
      // endpoints or account IDs from the caller. Check the same identity
      // used by the provider's create mutation, not just cached profile data.
      const [response, { state, accountId: quotaOwner }] = await Promise.all([
        server.fetch('/api/auth/session', { signal, cache: 'no-store' }),
        server.realtime.request(
          'user.quota-state.get',
          {},
          { signal, timeoutMs: 10000 }
        ),
      ]);
      if (
        quotaOwner !== accountId ||
        !response.ok ||
        (await response.json())?.user?.id !== accountId
      )
        throw denied();
      if (
        !Number.isFinite(state?.storageQuota) ||
        !Number.isFinite(state?.usedStorageQuota)
      )
        throw unavailable();
      if (state.usedStorageQuota >= state.storageQuota)
        throw new PluginError('quota', 'Workspace storage is full');
    },
    async create({ name, destination }: Creation) {
      checkCreation(destination);
      const { flavour, cloud } = destination;
      const identity = new AbortController();
      const changedSite = () => {
        try {
          checkCreation(destination);
        } catch {
          identity.abort(changed());
        }
      };
      const subscription = servers.servers$.subscribe(changedSite);
      try {
        if (cloud)
          subscription.add(cloud.server.account$.subscribe(changedSite));
        identity.signal.throwIfAborted();
        const metadata = await workspaces.create(flavour, collection => {
          identity.signal.throwIfAborted();
          checkCreation(destination);
          collection.meta.initialize();
          collection.doc.getMap('meta').set('name', name);
          return Promise.resolve();
        });
        identity.signal.throwIfAborted();
        if (
          metadata.flavour !== flavour ||
          !validId(metadata.id) ||
          ids.has(metadata.id)
        )
          throw changed();
        return { id: metadata.id, name, destination };
      } finally {
        subscription.unsubscribe();
      }
    },
    jump(row: Candidate) {
      if (!mobile) return jump(row.id, 'all');
      const { flavour, cloud } = row.destination;
      const search = new URLSearchParams({ flavour });
      if (cloud) search.set('server', cloud.server.baseUrl);
      jump(row.id, 'home', undefined, { search });
    },
  };
}

export type WorkspaceLifecycleAdapter = ReturnType<
  typeof createWorkspaceLifecycleAdapter
>;
