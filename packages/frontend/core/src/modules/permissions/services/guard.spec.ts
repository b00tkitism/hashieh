import { UserFriendlyError } from '@affine/error';
import { Framework, LiveData } from '@toeverything/infra';
import { defer, type Observable, Subject, throwError } from 'rxjs';
import { afterEach, expect, test, vi } from 'vitest';

import { WorkspaceService } from '../../workspace';
import { WorkspacePermission } from '../entities/permission';
import { GuardStore } from '../stores/guard';
import { WorkspacePermissionStore } from '../stores/permission';
import { GuardService } from './guard';
import { WorkspacePermissionService } from './permission';

const disposals: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
});

type Role = { isOwner: boolean; isAdmin: boolean; isTeam: boolean };
const owner: Role = { isOwner: true, isAdmin: false, isTeam: false };
const member: Role = { isOwner: false, isAdmin: false, isTeam: false };

/** Requests over the socket keep only the name and message of an error. */
const socketError = (name: string) => Object.assign(new Error(name), { name });

function setup(cached: Role | undefined = owner) {
  const cache$ = new LiveData<Role | undefined>(cached);
  const access$ = new Subject<unknown>();
  const server = {
    role: cached ?? member,
    doc: { Doc_Read: true, Doc_Update: false } as
      | Record<string, boolean>
      | false,
    workspace: { Workspace_Properties_Update: false },
    removed: false,
  };
  const notices$ = new Subject<unknown>();
  const getDocPermissions = vi.fn(async (_docId: string) => server.doc);
  const getWorkspacePermissions = vi.fn(async () => server.workspace);
  const workspaceService = {
    workspace: { id: 'space', flavour: 'affine-cloud', openOptions: {} },
  };
  const framework = new Framework();
  framework
    .service(
      WorkspaceService,
      () => workspaceService as unknown as WorkspaceService
    )
    .store(
      GuardStore,
      () =>
        ({
          getDocPermissions,
          getWorkspacePermissions,
          watchDocPermissions: () => notices$,
        }) as unknown as GuardStore
    )
    .store(
      WorkspacePermissionStore,
      () =>
        ({
          watchWorkspacePermissionCache: () => cache$.asObservable(),
          setWorkspacePermissionCache: (role: Role) => cache$.next(role),
          subscribeWorkspaceAccess: () => access$,
          fetchWorkspaceInfo: async () => {
            if (server.removed) throw socketError('SPACE_ACCESS_DENIED');
            return {
              workspace: {
                permissions: {
                  Workspace_Delete: server.role.isOwner,
                  Workspace_Settings_Update: server.role.isAdmin,
                  ...server.workspace,
                },
                team: false,
              },
            };
          },
        }) as unknown as WorkspacePermissionStore
    )
    .entity(WorkspacePermission, [WorkspaceService, WorkspacePermissionStore])
    .service(
      WorkspacePermissionService,
      provider =>
        new WorkspacePermissionService(
          provider.get(WorkspaceService),
          {} as never,
          provider.get(WorkspacePermissionStore)
        )
    )
    .service(GuardService, [
      GuardStore,
      WorkspaceService,
      WorkspacePermissionService,
    ]);
  const provider = framework.provider();
  const guard = provider.get(GuardService);
  disposals.push(() => {
    guard.dispose();
    provider.get(WorkspacePermissionService).dispose();
  });
  return {
    guard,
    server,
    getDocPermissions,
    getWorkspacePermissions,
    notices$,
    cache$,
    access$,
    /** The role changes on the server, which then tells this client. */
    async setRole(role: Role) {
      server.role = role;
      access$.next({ changed: true });
      await vi.waitFor(() => expect(cache$.value).toEqual(role));
    },
  };
}

test('a demoted owner loses what the role allowed and gets the actual permissions', async () => {
  const { guard, server, setRole, getDocPermissions } = setup();
  const doc$ = guard.can$('Doc_Update', 'doc');
  const workspace$ = guard.can$('Workspace_Properties_Update');
  const seen: unknown[] = [];
  const subscription = doc$.subscribe(value => seen.push(value));
  const watched = workspace$.subscribe(() => {});
  expect([doc$.value, workspace$.value]).toEqual([true, true]);

  await setRole(member);
  expect([doc$.value, workspace$.value]).not.toContain(true);
  await vi.waitFor(() =>
    expect([doc$.value, workspace$.value]).toEqual([false, false])
  );
  expect(getDocPermissions).toHaveBeenCalledWith('doc');
  expect(seen).toEqual([true, undefined, false]);

  server.doc = { Doc_Read: true, Doc_Update: true };
  guard.revalidateCan('Doc_Update', 'doc');
  await vi.waitFor(() => expect(doc$.value).toBe(true));
  subscription.unsubscribe();
  watched.unsubscribe();
});

test('a permission that is only read now and then does not keep an old answer', async () => {
  const { guard, setRole, getDocPermissions } = setup();
  const doc$ = guard.can$('Doc_Update', 'doc');
  expect(doc$.value).toBe(true);
  await setRole(member);
  expect(doc$.value).toBe(undefined);
  expect(guard.known('Doc_Update', 'doc')).toBe(undefined);
  // Nobody watches it, so nothing asks the server either.
  expect(getDocPermissions).not.toHaveBeenCalled();
});

test('permissions from before a promotion do not return after a demotion', async () => {
  const { guard, server, setRole } = setup(member);
  server.doc = { Doc_Read: true, Doc_Update: true };
  expect(await guard.can('Doc_Update', 'doc')).toBe(true);
  await setRole(owner);
  server.doc = { Doc_Read: true, Doc_Update: false };
  await setRole(member);
  expect(guard.known('Doc_Update', 'doc')).toBe(undefined);
  expect(await guard.can('Doc_Update', 'doc')).toBe(false);
});

test('revalidating a workspace permission stores the answer', async () => {
  const { guard, server } = setup(member);
  server.workspace = { Workspace_Properties_Update: true };
  const workspace$ = guard.can$('Workspace_Properties_Update');
  expect(workspace$.value).toBe(undefined);
  guard.revalidateCan('Workspace_Properties_Update');
  await vi.waitFor(() => expect(workspace$.value).toBe(true));
});

test('known answers come with a notice and never ask the server', async () => {
  const { guard, server, setRole, getDocPermissions } = setup(member);
  const answered: unknown[] = [];
  const roles = vi.fn();
  guard.answered$.subscribe(docId => answered.push(docId));
  guard.roleChecked$.subscribe(roles);
  expect(guard.known('Doc_Read', 'doc')).toBe(undefined);
  expect(getDocPermissions).not.toHaveBeenCalled();
  server.doc = false;
  await guard.can('Doc_Read', 'doc');
  await guard.can('Workspace_Properties_Update');
  expect(guard.known('Doc_Read', 'doc')).toBe(false);
  expect(answered).toEqual(['doc', undefined]);
  // The first answer in a session is nothing new.
  await setRole({ ...member });
  await vi.waitFor(() => expect(guard['lastAnswer']).toBeDefined());
  expect(roles).not.toHaveBeenCalled();
  // The same role again still means that other permissions may have changed.
  await setRole({ ...member });
  await vi.waitFor(() => expect(roles.mock.calls).toEqual([[false]]));
  server.workspace = { Workspace_Properties_Update: true };
  await setRole({ ...member });
  await vi.waitFor(() => expect(roles.mock.calls).toEqual([[false], [true]]));
  expect(guard.known('Doc_Read', 'doc')).toBe(false);
});

test('an owner who was removed loses the role, and nothing keeps asking', async () => {
  const { guard, server, access$, cache$ } = setup({ ...owner, isTeam: true });
  expect(guard.known('Doc_Update', 'doc')).toBe(true);
  server.removed = true;
  access$.next({ changed: true });
  await vi.waitFor(() =>
    expect(cache$.value).toEqual({
      isOwner: false,
      isAdmin: false,
      isTeam: true,
    })
  );
  expect(guard.known('Doc_Update', 'doc')).toBe(undefined);
});

test('the role answer alone says that the user is not in the workspace', async () => {
  const { guard, server, access$, getWorkspacePermissions } = setup(member);
  await guard.can('Workspace_Properties_Update');
  const answered: unknown[] = [];
  guard.answered$.subscribe(docId => answered.push(docId));
  server.removed = true;
  access$.next({ changed: true });
  await vi.waitFor(() => expect(answered).toEqual([undefined]));
  expect(guard.known('Workspace_Read')).toBe(false);
  expect(getWorkspacePermissions).toHaveBeenCalledTimes(1);
});

test('a reply from before a removal is asked for again', async () => {
  const { guard, server, getDocPermissions, getWorkspacePermissions } =
    setup(member);
  await guard.can('Workspace_Properties_Update');
  const send = holdReply(getDocPermissions, writable);
  const pending = guard.can('Doc_Read', 'doc');
  server.doc = false;
  // Nothing was announced, so this answer is the first sign.
  getWorkspacePermissions.mockResolvedValueOnce(false as never);
  expect(await guard.can('Workspace_Properties_Update')).toBe(false);
  send();
  expect(await pending).toBe(false);
  expect(getDocPermissions).toHaveBeenCalledTimes(2);
});

/** Holds back the reply to the next question about a doc. */
function holdReply(getDocPermissions: ReturnType<typeof vi.fn>, value: object) {
  const reply = Promise.withResolvers<object>();
  getDocPermissions.mockImplementationOnce(() => reply.promise);
  return () => reply.resolve(value);
}
const writable = { Doc_Read: true, Doc_Update: true };

test('a reply from before a role change is asked for again', async () => {
  const { guard, setRole, getDocPermissions } = setup(member);
  const send = holdReply(getDocPermissions, writable);
  const pending = guard.can('Doc_Update', 'doc');
  await setRole(owner);
  await setRole(member);
  send();
  expect(await pending).toBe(false);
  expect(guard.known('Doc_Update', 'doc')).toBe(false);
  expect(getDocPermissions).toHaveBeenCalledTimes(2);
});

test('a reply on its way counts if the role was fetched again unchanged', async () => {
  const { guard, setRole, getDocPermissions } = setup(member);
  await setRole({ ...member });
  const send = holdReply(getDocPermissions, writable);
  const pending = guard.can('Doc_Update', 'doc');
  const checked = vi.fn();
  guard.roleChecked$.subscribe(checked);
  for (let i = 1; i <= 3; i++) {
    await setRole({ ...member });
    await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(i));
  }
  send();
  expect(await pending).toBe(true);
  expect(getDocPermissions).toHaveBeenCalledTimes(1);
});

test('confirm asks the server for an admin and notices a lost role', async () => {
  const { guard, server, cache$, getDocPermissions } = setup();
  server.doc = writable;
  expect(await guard.can('Doc_Read', 'doc')).toBe(true);
  expect(getDocPermissions).not.toHaveBeenCalled();
  expect(await guard.confirm('Doc_Read', 'doc')).toBe(true);
  expect(getDocPermissions).toHaveBeenCalledTimes(1);
  getDocPermissions.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(guard.confirm('Doc_Read', 'doc')).rejects.toThrow('fetch');
  // One doc can be refused without any change to the role.
  server.doc = false;
  expect(await guard.confirm('Doc_Read', 'doc')).toBe(false);
  expect(cache$.value).toEqual(owner);
  server.removed = true;
  expect(await guard.confirm('Doc_Read', 'doc')).toBe(false);
  expect(cache$.value?.isOwner).toBe(false);
  expect(guard.known('Doc_Read', 'doc')).toBe(false);
});

test('confirm notices that somebody else owns the workspace now', async () => {
  const { guard, server, cache$, getWorkspacePermissions } = setup();
  const manage = 'Workspace_Properties_Update';
  server.workspace = { [manage]: true };
  expect(await guard.confirm(manage)).toBe(true);
  // Nothing has announced it.
  server.role = member;
  server.workspace = { [manage]: false };
  expect(await guard.can(manage)).toBe(true);
  expect(await guard.confirm(manage)).toBe(false);
  expect(cache$.value).toEqual(member);
  getWorkspacePermissions.mockRejectedValue(new TypeError('Failed to fetch'));
  await expect(guard.confirm(manage)).rejects.toThrow('fetch');
});

test('a reply from before a notice about the doc is asked for again', async () => {
  const { guard, notices$, getDocPermissions } = setup(member);
  guard.watchDoc('doc').subscribe();
  const send = holdReply(getDocPermissions, writable);
  const pending = guard.can('Doc_Update', 'doc');
  notices$.next({ changed: true });
  send();
  expect(await pending).toBe(false);
  expect(getDocPermissions).toHaveBeenCalledTimes(2);
});

test('replies in the wrong order leave the answer to the latest question', async () => {
  const { guard, getDocPermissions } = setup(member);
  const send = holdReply(getDocPermissions, writable);
  const first = guard.can('Doc_Update', 'doc');
  expect(await guard.can('Doc_Update', 'doc')).toBe(false);
  send();
  expect(await first).toBe(false);
  expect(guard.known('Doc_Update', 'doc')).toBe(false);
  expect(getDocPermissions).toHaveBeenCalledTimes(2);
});

test('the store tells a refusal from a failure and tries a refused topic again', async () => {
  const gql = vi.fn();
  const request = vi.fn();
  const topics: Record<string, Observable<object>> = {
    'doc.grants.changed': throwError(() => socketError('DOC_ACTION_DENIED')),
  };
  const shareState$ = new Subject<object>();
  topics['doc.share-state.changed'] = shareState$;
  const framework = new Framework();
  framework.store(
    GuardStore,
    () =>
      new GuardStore(
        { workspace: { id: 'space' } } as never,
        {
          server: {
            gql,
            realtime: {
              request,
              subscribe: (topic: string) => defer(() => topics[topic]),
            },
          },
        } as never
      )
  );
  const store = framework.provider().get(GuardStore);
  for (const name of ['DOC_ACTION_DENIED', 'SPACE_ACCESS_DENIED'] as const) {
    gql.mockRejectedValueOnce(
      new UserFriendlyError({
        status: 403,
        code: name,
        type: 'NO_PERMISSION',
        name,
        message: name,
      })
    );
    expect(await store.getDocPermissions('doc')).toBe(false);
  }
  gql.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await expect(store.getDocPermissions('doc')).rejects.toThrow('fetch');
  request.mockRejectedValueOnce(socketError('SPACE_ACCESS_DENIED'));
  expect(await store.getWorkspacePermissions()).toBe(false);
  request.mockRejectedValueOnce(socketError('RealtimeRequestTimeout'));
  await expect(store.getWorkspacePermissions()).rejects.toThrow('Timeout');

  const seen: unknown[] = [];
  const retry$ = new Subject<void>();
  const subscription = store
    .watchDocPermissions('doc', retry$)
    .subscribe(event => seen.push(event));
  shareState$.next({ type: 'ready' });
  shareState$.next({ changed: true });
  expect(seen).toEqual([{ changed: true }]);
  retry$.next();
  const grants$ = new Subject<object>();
  topics['doc.grants.changed'] = grants$;
  grants$.next({ changed: 'missed' });
  retry$.next();
  retry$.next();
  grants$.next({ changed: 'heard' });
  expect(seen).toEqual([{ changed: true }, { changed: 'heard' }]);
  subscription.unsubscribe();
  expect([grants$.observed, shareState$.observed]).toEqual([false, false]);
});
