import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const { accountStorage } = await loadModule('../src/startup.ts', {
  localStorage: memory(),
});

const workspaceOf = (rootYDoc, changes = {}) => ({
  id: 'notes',
  flavour: 'local',
  rootYDoc,
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
  ...changes,
});

const schema = {
  type: 'object',
  properties: {
    color: { type: 'string', default: 'red' },
    size: { type: 'integer', default: 12, minimum: 1, maximum: 99 },
    name: { type: 'string' },
  },
};

/** One member's app with the plugin on. */
async function open({
  doc = new Y.Doc(),
  storage = accountStorage(),
  manifest = {},
  plugin = {},
  userData,
  workspace = {},
  settings = schema,
} = {}) {
  const host = createHost({ storage });
  host.binding.userData = userData;
  const source = fixture(
    id,
    {
      capabilities: ['storage', 'workspace.write'],
      contributes: { settings: { $ref: './settings.json' } },
      ...manifest,
    },
    { activate: ctx => ctx, ...plugin }
  );
  source.schema = structuredClone(settings);
  await host.load([source]);
  await host.start();
  const ctx = await host.activate(id);
  host.binding.set(workspaceOf(doc, workspace));
  return { host, ctx, doc, storage };
}

const exchange = (a, b) => {
  const [one, two] = [Y.encodeStateAsUpdate(a), Y.encodeStateAsUpdate(b)];
  Y.applyUpdate(a, two);
  Y.applyUpdate(b, one);
};

const keys = Array.from({ length: 50 }, (_, index) => `key-${index}`);

test('50 changes in one transaction are one event and one update at the peer', async () => {
  const { ctx, doc } = await open();
  const { workspace } = ctx.storage;
  const updates = [];
  const events = [];
  doc.on('update', update => updates.push(update));
  workspace.onDidChange((...event) => events.push(event));
  workspace.set('old', 1);
  assert.equal(updates.length, 1);
  workspace.transact(() => {
    keys.forEach((key, index) => workspace.set(key, index));
    workspace.delete('old');
    // Reads see what was just written.
    assert.equal(workspace.get('key-49'), 49);
    assert.equal(Object.keys(workspace.entries()).length, 50);
  });
  assert.equal(updates.length, 2);
  assert.deepEqual(events, [
    [['old'], { local: true }],
    [[...keys, 'old'], { local: true }],
  ]);
  const peer = await open();
  const seen = [];
  peer.ctx.storage.workspace.onDidChange((...event) => seen.push(event));
  Y.applyUpdate(peer.doc, updates[0]);
  Y.applyUpdate(peer.doc, updates[1]);
  assert.deepEqual(seen.at(-1), [[...keys, 'old'], { local: false }]);
  assert.equal(seen.length, 2);
  workspace.clear();
  assert.deepEqual(workspace.entries(), {});
  assert.equal(updates.length, 3);
  assert.equal(events.length, 3);
});

for (const kind of ['workspace', 'device'])
  test(`a failed, nested or asynchronous ${kind} transaction changes nothing`, async () => {
    const { ctx } = await open();
    const storage = ctx.storage[kind];
    storage.set('a', 1);
    const events = [];
    storage.onDidChange(changed => events.push(changed));
    assert.throws(
      () =>
        storage.transact(() => {
          storage.set('a', 2);
          storage.set('b', 2);
          throw new Error('Stop');
        }),
      /Stop/
    );
    assert.throws(
      () =>
        storage.transact(async () => {
          storage.set('a', 3);
        }),
      { code: 'invalid' }
    );
    assert.throws(() => storage.transact(() => storage.transact(() => {})), {
      code: 'invalid',
    });
    assert.deepEqual(storage.entries(), { a: 1 });
    assert.deepEqual(events, []);
    storage.transact(() => storage.set('b', 1));
    assert.deepEqual(events, [['b']]);
  });

test('device storage saves a transaction once and keeps what else was saved meanwhile', async () => {
  let writes = 0;
  const storage = memory();
  const { setItem } = storage;
  storage.setItem = (key, value) => {
    writes += key.endsWith(':device') ? 1 : 0;
    setItem(key, value);
  };
  const { ctx } = await open({ storage });
  const { device } = ctx.storage;
  const events = [];
  device.onDidChange((...event) => events.push(event));
  writes = 0;
  device.transact(() => keys.forEach(key => device.set(key, 1)));
  assert.equal(writes, 1);
  assert.deepEqual(events, [[keys, { local: true }]]);
  device.transact(() => {
    device.set('last', 1);
    ctx.settings.set('color', 'blue');
  });
  assert.equal(ctx.settings.get('color'), 'blue');
  assert.equal(device.get('last'), 1);
  device.clear();
  assert.deepEqual(device.entries(), {});
  assert.equal(ctx.settings.get('color'), 'blue');
});

test('canWrite follows the rights of the member', async () => {
  const { host, ctx } = await open();
  const { workspace, device } = ctx.storage;
  assert.equal(workspace.canWrite, true);
  assert.equal(device.canWrite, true);
  host.binding.canWriteWorkspace = false;
  assert.equal(workspace.canWrite, false);
  assert.equal(device.canWrite, true);
  assert.throws(() => workspace.transact(() => {}), { code: 'read_only' });
  assert.throws(() => workspace.clear(), { code: 'read_only' });
  host.binding.set();
  assert.equal(workspace.canWrite, false);
});

test('two members who change different settings while apart both keep their change', async () => {
  const a = await open();
  const b = await open();
  a.ctx.settings.set('name', 'Notes', 'workspace');
  exchange(a.doc, b.doc);
  const seen = [];
  b.ctx.settings.onDidChange('color', v => seen.push(v), 'workspace');
  b.ctx.settings.onDidChange('size', v => seen.push(v), 'workspace');
  a.ctx.settings.set('color', 'blue', 'workspace');
  // As the form does, which saves all of them.
  b.host.save(id, { ...b.host.settings(id, true), size: 20 }, true);
  exchange(a.doc, b.doc);
  for (const { ctx, host } of [a, b]) {
    assert.deepEqual(host.settings(id, true), {
      color: 'blue',
      size: 20,
      name: 'Notes',
    });
    assert.equal(ctx.settings.get('size', 'workspace'), 20);
  }
  assert.deepEqual(seen, [20, 'blue']);
});

test('a removed setting stays removed when another one changes elsewhere', async () => {
  const a = await open();
  const b = await open();
  a.ctx.settings.set('name', 'Notes', 'workspace');
  exchange(a.doc, b.doc);
  const { name: _, ...rest } = a.host.settings(id, true);
  a.host.save(id, rest, true);
  b.ctx.settings.set('size', 20, 'workspace');
  exchange(a.doc, b.doc);
  for (const { host } of [a, b]) {
    assert.deepEqual(host.settings(id, true), { color: 'red', size: 20 });
  }
});

test('settings of an app that saves them as one object are read and followed', async () => {
  const { ctx, host, doc } = await open();
  const map = doc.getMap('plugin-settings');
  map.set(id, { size: 5, name: 'old' });
  assert.equal(ctx.settings.get('size', 'workspace'), 5);
  ctx.settings.set('color', 'blue', 'workspace');
  // Such an app still finds everything.
  assert.deepEqual(map.get(id), { size: 5, name: 'old', color: 'blue' });
  map.set(id, { ...map.get(id), color: 'green' });
  assert.equal(ctx.settings.get('color', 'workspace'), 'green');
  ctx.settings.set('size', 6, 'workspace');
  assert.deepEqual(host.settings(id, true), {
    size: 6,
    name: 'old',
    color: 'green',
  });
});

/** The document that the app keeps for one account in this workspace. */
function accountOf(user) {
  let current = user;
  const documents = new Map();
  const listeners = new Set();
  const doc = name => {
    if (name && !documents.has(name)) {
      documents.set(name, new Y.Doc({ guid: `userdata$${name}$settings` }));
    }
    return documents.get(name);
  };
  return {
    doc,
    signIn(name) {
      current = name;
      listeners.forEach(changed => changed());
    },
    userData: () => ({
      current: () => doc(current),
      onDidChange(changed) {
        const listener = () => changed();
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  };
}

test('each account has its own values, and its devices merge them key by key', async () => {
  const laptop = accountOf('nora');
  const phone = accountOf('nora');
  const other = accountOf('omid');
  const a = await open({ userData: laptop.userData });
  const b = await open({ userData: phone.userData });
  const c = await open({ userData: other.userData });
  const events = [];
  b.ctx.storage.user.onDidChange((...event) => events.push(event));
  a.ctx.storage.user.transact(() => {
    a.ctx.storage.user.set('page', 3);
    a.ctx.storage.user.set('pins', ['x']);
  });
  b.ctx.storage.user.set('page-2', 5);
  exchange(a.doc, b.doc);
  exchange(a.doc, c.doc);
  exchange(laptop.doc('nora'), phone.doc('nora'));
  for (const { ctx } of [a, b]) {
    assert.deepEqual(ctx.storage.user.entries(), {
      page: 3,
      pins: ['x'],
      'page-2': 5,
    });
  }
  assert.deepEqual(events, [
    [['page-2'], { local: true }],
    [['page', 'pins'], { local: false }],
  ]);
  assert.deepEqual(c.ctx.storage.user.entries(), {});
  // Nothing of it is in what everyone loads.
  assert.deepEqual(c.ctx.storage.workspace.entries(), {});
});

test('a member who can only read the workspace keeps values of their own', async () => {
  const { userData } = accountOf('nora');
  const { host, ctx } = await open({
    userData,
    manifest: { capabilities: ['storage'] },
  });
  host.binding.canWriteWorkspace = false;
  assert.equal(ctx.storage.user.canWrite, true);
  ctx.storage.user.set('page', 3);
  assert.equal(ctx.storage.user.get('page'), 3);
  assert.throws(() => ctx.storage.workspace.set('page', 3));
});

test('listeners follow the account, and nobody signed in means no storage', async () => {
  const account = accountOf('nora');
  const { host, ctx } = await open({ userData: account.userData });
  const { user } = ctx.storage;
  const events = [];
  user.onDidChange(keys => events.push(keys));
  user.set('a', 1);
  account.signIn(undefined);
  assert.equal(user.canWrite, false);
  assert.throws(() => user.get('a'), { code: 'unavailable' });
  assert.throws(() => user.set('a', 2), { code: 'unavailable' });
  account.signIn('omid');
  assert.equal(user.get('a'), undefined);
  user.set('b', 1);
  account.doc('nora').getMap(`plugin:${id}`).set('data:c', 1);
  assert.deepEqual(events, [['a'], ['b']]);
  host.binding.set();
  assert.equal(user.canWrite, false);
  assert.throws(() => user.get('b'), { code: 'closed' });
});

test('a published page has no storage of the user', async () => {
  const { ctx } = await open({
    userData: () => ({ current: () => undefined, onDidChange: () => () => {} }),
    workspace: { openOptions: { isSharedMode: true } },
  });
  assert.equal(ctx.storage.user.canWrite, false);
  assert.throws(() => ctx.storage.user.entries(), {
    code: 'unavailable',
    message: /Published/,
  });
});

test('a key must be text, and a value that JSON does not have removes it', async () => {
  const { ctx } = await open();
  const { workspace } = ctx.storage;
  assert.throws(() => workspace.set(1, 1), { code: 'invalid' });
  workspace.set('a', 1);
  assert.deepEqual(workspace.entries(), { a: 1 });
  workspace.set('a', undefined);
  assert.deepEqual(workspace.entries(), {});
});

test('two windows of one account see each other change settings and device storage', async () => {
  const shared = memory();
  const windows = [new EventTarget(), new EventTarget()];
  const areas = new Map();
  const members = [];
  for (const window of windows) {
    const localStorage = {
      get length() {
        return shared.keys().length;
      },
      key: index => shared.keys()[index],
      getItem: shared.getItem,
      removeItem: shared.removeItem,
      // A browser tells every window but the one that writes.
      setItem(key, newValue) {
        const oldValue = shared.getItem(key);
        shared.setItem(key, newValue);
        const values = { key, oldValue, newValue, storageArea: localStorage };
        for (const other of windows.filter(item => item !== window)) {
          values.storageArea = areas.get(other);
          other.dispatchEvent(Object.assign(new Event('storage'), values));
        }
      },
    };
    areas.set(window, localStorage);
    const module = await loadModule(
      '../src/startup.ts',
      { localStorage, window },
      { '@affine/i18n': {} }
    );
    members.push(await open({ storage: module.accountStorage() }));
  }
  const [a, b] = members;
  const seen = [];
  b.ctx.settings.onDidChange('color', value => seen.push(value));
  b.ctx.storage.device.onDidChange((...event) => seen.push(event));
  a.ctx.settings.set('size', 20);
  a.ctx.settings.set('color', 'blue');
  a.ctx.storage.device.transact(() => {
    a.ctx.storage.device.set('x', 1);
    a.ctx.storage.device.set('y', 1);
  });
  assert.deepEqual(seen, ['blue', [['x', 'y'], { local: false }]]);
  assert.equal(b.ctx.settings.get('size'), 20);
});
