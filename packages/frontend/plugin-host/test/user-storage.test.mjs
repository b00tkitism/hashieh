import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace, sync } from './documents-fixture.mjs';
import { id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const open = async (t, options = {}) => {
  const space = await openWorkspace(t, {
    manifest: { capabilities: ['storage'] },
    ...options,
  });
  space.host.binding.userData = app.userDataServices();
  return space;
};

test("a plugin's values live beside the app's own settings of the user", async t => {
  const first = await open(t);
  const second = await open(t, { from: first });
  const { user } = first.ctx.storage;
  // Names with a meaning for the rows of the app's table.
  const values = { key: 'templateDoc', $$DELETED: true, page: 1 };
  user.transact(() => {
    for (const [name, value] of Object.entries(values)) {
      user.set(name, value);
    }
  });
  const settings = ({ scope }) =>
    scope.get(app.WorkspaceDBService).userdataDB('__local__').settings;
  assert.deepEqual(settings(first).find({ key: 'templateDoc' }), []);
  settings(first).create({ key: 'templateDoc', value: { on: true } });
  assert.deepEqual(settings(first).get('templateDoc').value, { on: true });
  // The first use on another device, before it has heard of the first one.
  second.ctx.storage.user.set('other', 2);
  sync(first, second);
  assert.deepEqual(second.ctx.storage.user.entries(), { ...values, other: 2 });
  assert.deepEqual(user.entries(), second.ctx.storage.user.entries());
  assert.deepEqual(settings(second).get('templateDoc').value, { on: true });
});

test('values are saved in the document of the user', async t => {
  const first = await open(t);
  const { user } = first.ctx.storage;
  const states = [];
  user.watchDelivery(({ status, pending }) => states.push([status, pending]));
  user.set('page', 1);
  await user.whenSynced({ stage: 'local' });
  const saved = await first.engine.storage.getDoc(
    'userdata$__local__$settings'
  );
  const copy = new Y.Doc();
  Y.applyUpdate(copy, saved.bin);
  assert.equal(copy.getMap(`plugin:${id}`).get('data:page'), 1);
  await user.whenSynced();
  while (states.at(-1)[0] !== 'idle') {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(states[0], ['idle', 0]);
  assert.deepEqual(states[1], ['saving', 1]);
});

test('in a server workspace the data belongs to the account', async t => {
  const { workspace, scope } = await open(t);
  const accounts = new app.LiveData(null);
  scope.get(app.WorkspaceServerService).bindServer({
    scope: { get: () => ({ session: { account$: accounts } }) },
  });
  const cloud = Object.create(workspace, {
    flavour: { value: 'affine-cloud' },
  });
  const data = app.coreUserData(cloud);
  let changes = 0;
  const stop = data.onDidChange(() => changes++);
  // The app has a document for this case too, but it would never sync.
  assert.equal(data.current(), undefined);
  accounts.next({ id: 'nora' });
  assert.equal(data.current().guid, 'userdata$nora$settings');
  accounts.next({ id: 'omid' });
  assert.equal(data.current().guid, 'userdata$omid$settings');
  const before = changes;
  assert.ok(before >= 2);
  stop();
  accounts.next(null);
  assert.equal(changes, before);
  const published = Object.create(cloud, {
    openOptions: { value: { isSharedMode: true } },
  });
  accounts.next({ id: 'nora' });
  assert.equal(app.coreUserData(published).current(), undefined);
});
