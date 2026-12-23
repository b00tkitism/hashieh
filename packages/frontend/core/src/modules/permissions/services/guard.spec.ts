import { Framework, LiveData } from '@toeverything/infra';
import { Subject } from 'rxjs';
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

function setup(cached: Role | undefined = owner) {
  const cache$ = new LiveData<Role | undefined>(cached);
  const access$ = new Subject<unknown>();
  const server = {
    role: cached ?? member,
    doc: { Doc_Read: true, Doc_Update: false } as
      | Record<string, boolean>
      | false,
    workspace: { Workspace_Properties_Update: false },
  };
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
        }) as unknown as GuardStore
    )
    .store(
      WorkspacePermissionStore,
      () =>
        ({
          watchWorkspacePermissionCache: () => cache$.asObservable(),
          setWorkspacePermissionCache: (role: Role) => cache$.next(role),
          subscribeWorkspaceAccess: () => access$,
          fetchWorkspaceInfo: async () => ({
            workspace: {
              permissions: {
                Workspace_Delete: server.role.isOwner,
                Workspace_Settings_Update: server.role.isAdmin,
              },
              team: false,
            },
          }),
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
  // The same role again still means that other permissions may have changed.
  await setRole({ ...member });
  await vi.waitFor(() => expect(roles).toHaveBeenCalled());
  expect(guard.known('Doc_Read', 'doc')).toBe(false);
});
