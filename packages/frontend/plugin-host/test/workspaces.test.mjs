import assert from 'node:assert/strict';
import { test } from 'node:test';

import { openWorkspace } from './documents-fixture.mjs';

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
