import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';

const settle = () => new Promise(setImmediate);

test('workspaces say what they are and which one is open', async t => {
  const { ctx, ws, host, workspace } = await openWorkspace(t);
  const known = [
    { id: ws.id, flavour: 'local' },
    { id: 'team', flavour: 'affine-cloud', name: 'Team' },
    { id: 'new', flavour: 'server' },
  ];
  host.binding.listWorkspaces = () => known;
  let changes = 0;
  const listener = ctx.workspaces.onDidChange(() => changes++);
  const [current, team, unnamed] = ctx.workspaces.list();
  assert.deepEqual(current, {
    id: ws.id,
    activeDocId: undefined,
    kind: 'local',
    open: true,
    shared: false,
    writable: true,
  });
  assert.deepEqual(ctx.workspaces.current, current);
  assert.deepEqual(team, {
    id: 'team',
    activeDocId: undefined,
    name: 'Team',
    kind: 'cloud',
    open: false,
    shared: false,
    writable: false,
  });
  assert.equal('name' in unnamed, false);
  assert.throws(() => ctx.docs.list(team), { code: 'closed' });

  workspace.docCollection.meta.setName('Mine');
  await settle();
  assert.equal(ctx.workspaces.current.name, 'Mine');
  assert.equal(changes, 1);
  // Something else in the note list.
  await ctx.tags.create(ws, { name: 'Work' });
  await settle();
  assert.equal(changes, 1);
  known.pop();
  host.binding.workspacesChanged.emit();
  host.binding.workspacesChanged.emit();
  await settle();
  assert.equal(changes, 2);
  host.binding.canWriteWorkspace = false;
  host.binding.accessChanged.emit();
  await settle();
  assert.equal(ctx.workspaces.current.writable, false);
  assert.equal(changes, 3);
  listener.dispose();
  host.binding.set();
  await settle();
  assert.equal(changes, 3);
  assert.equal(ctx.workspaces.current, undefined);
  assert.ok(ctx.workspaces.list().every(({ open }) => !open));
});

test('a published page belongs to a cloud workspace', async t => {
  const { ctx, ws, host } = await openWorkspace(t, {
    openOptions: { isSharedMode: true },
  });
  host.binding.listWorkspaces = () => [];
  const [page] = ctx.workspaces.list();
  assert.deepEqual(
    [page.id, page.kind, page.shared, page.writable],
    [ws.id, 'cloud', true, false]
  );
});

test('names of other workspaces that arrive later are a change', async t => {
  const { ctx, ws, host, root } = await openWorkspace(t);
  const { getProfile } = root.get(app.WorkspacesService);
  const team = { id: `team-${ws.id}`, flavour: 'affine-cloud' };
  const workspaces$ = new app.LiveData([{ id: ws.id, flavour: 'local' }, team]);
  const disconnect = app.connectWorkspaces(host.binding, {
    list: { workspaces$ },
    getProfile,
  });
  await settle();
  let changes = 0;
  ctx.workspaces.onDidChange(() => changes++);
  const names = () => ctx.workspaces.list().map(({ id, name }) => [id, name]);
  assert.deepEqual(names(), [
    [ws.id, undefined],
    [team.id, undefined],
  ]);
  // As the app does once the server has answered.
  getProfile(team).setProfile({ name: 'Team' });
  await settle();
  assert.deepEqual(names()[1], [team.id, 'Team']);
  assert.equal(changes, 1);
  getProfile(team).setProfile({ name: 'Team', isTeam: true });
  await settle();
  assert.equal(changes, 1);
  getProfile(team).setProfile({ name: 'Crew' });
  await settle();
  assert.deepEqual(names()[1], [team.id, 'Crew']);
  assert.equal(changes, 2);

  workspaces$.next([]);
  await settle();
  assert.deepEqual(
    ctx.workspaces.list().map(({ id }) => id),
    [ws.id]
  );
  assert.equal(changes, 3);
  disconnect();
  getProfile(team).setProfile({ name: 'Gone' });
  await settle();
  assert.equal(changes, 3);
});
