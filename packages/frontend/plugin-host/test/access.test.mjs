import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

// The real permission services from core, over stores that stand in for the
// server and the role saved on this device.
const core = await loadModule('./access-fixture.ts', {
  BUILD_CONFIG: { debug: false },
});
const page = new EventTarget();
const { bindPermissions } = await loadModule(
  '../src/access.ts',
  {
    globalThis: {
      addEventListener: page.addEventListener.bind(page),
      removeEventListener: page.removeEventListener.bind(page),
    },
  },
  { '../../core/src/modules/permissions': core },
  // The host loads core with import(), which would bypass the mock.
  { supported: { 'dynamic-import': false } }
);

const owner = { isOwner: true, isAdmin: false, isTeam: false };
const member = { isOwner: false, isAdmin: false, isTeam: false };
const editor = { Doc_Read: true, Doc_Update: true };
const reader = { Doc_Read: true, Doc_Update: false };
const offline = () => Promise.reject(new TypeError('Failed to fetch'));

async function eventually(check) {
  for (let left = 200; ; left--) {
    try {
      return await check();
    } catch (error) {
      if (!left) throw error;
      await delay(10);
    }
  }
}

async function setup(
  t,
  { saved = member, docs = { d: editor }, search, active, capabilities } = {}
) {
  const server = {
    role: saved ?? member,
    docs,
    workspace: { Workspace_Properties_Update: true },
    /** Replaces every reply, to model a slow or missing connection. */
    reply: undefined,
    calls: [],
  };
  const respond = async (name, value) => {
    server.calls.push(name);
    return server.reply ? server.reply(name, value) : value();
  };
  const role = new core.LiveData(saved);
  const access = new core.Subject();
  const workspaceDocs = new Map(
    Object.keys(docs).map(key => {
      const spaceDoc = new Y.Doc();
      const block = new Y.Map([['prop:text', new Y.Text(`Text of ${key}`)]]);
      spaceDoc.getMap('blocks').set('b', block);
      return [key, { loaded: true, spaceDoc, load() {} }];
    })
  );
  const workspace = {
    id: 'w',
    flavour: 'affine-cloud',
    openOptions: {},
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: workspaceDocs,
      meta: { getDocMeta: key => ({ title: `Title of ${key}` }) },
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  const permissionStore = {
    watchWorkspacePermissionCache: () => role.asObservable(),
    setWorkspacePermissionCache: value => role.next(value),
    subscribeWorkspaceAccess: () => access,
    fetchWorkspaceInfo: () =>
      respond('role', () => ({
        workspace: {
          permissions: {
            Workspace_Delete: server.role.isOwner,
            Workspace_Settings_Update: server.role.isAdmin,
          },
          team: false,
        },
      })),
  };
  const framework = new core.Framework();
  let entity;
  framework
    .entity(
      core.WorkspacePermission,
      () =>
        (entity = new core.WorkspacePermission({ workspace }, permissionStore))
    )
    .service(
      core.WorkspacePermissionService,
      () =>
        new core.WorkspacePermissionService({ workspace }, {}, permissionStore)
    );
  framework.service(
    core.GuardService,
    provider =>
      new core.GuardService(
        {
          getDocPermissions: key => respond(key, () => server.docs[key]),
          getWorkspacePermissions: () =>
            respond('workspace', () => server.workspace),
        },
        { workspace },
        provider.get(core.WorkspacePermissionService)
      )
  );
  workspace.scope = framework.provider();

  const runtime = createHost({ search });
  bindPermissions(runtime);
  await runtime.load([
    fixture(
      id,
      { capabilities: capabilities ?? ['storage', 'workspace.write'] },
      { activate: context => context }
    ),
  ]);
  await runtime.start();
  const plugin = await runtime.activate(id);
  runtime.binding.set(workspace, active);
  t.after(() => {
    runtime.binding.set();
    workspace.scope.get(core.GuardService).dispose();
    entity.dispose();
    workspace.rootYDoc.destroy();
    workspaceDocs.forEach(({ spaceDoc }) => spaceDoc.destroy());
  });
  return {
    runtime,
    plugin,
    server,
    ws: plugin.workspaces.current,
    workspace,
    /** Tell this client that something about its access changed. */
    announce: () => access.next({ changed: true }),
    write: doc => doc.transact(() => doc.setText('b', 'Edited')),
    async ready() {
      await eventually(() => plugin.storage.workspace.set('ready', true));
    },
  };
}

test('a demoted owner cannot keep writing, and writes again once granted', async t => {
  const lab = await setup(t, { saved: owner, docs: { d: reader } });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  lab.write(doc);

  server.role = member;
  server.workspace = { Workspace_Properties_Update: false };
  lab.announce();
  await eventually(() =>
    assert.throws(() => lab.write(doc), { code: 'read_only' })
  );
  assert.throws(() => plugin.storage.workspace.set('key', 1), {
    code: 'read_only',
  });
  await eventually(() => assert.deepEqual(events, [false]));
  assert.equal(doc.canWrite, false);

  server.docs.d = editor;
  server.workspace = { Workspace_Properties_Update: true };
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false, true]));
  lab.write(doc);
  await eventually(() => plugin.storage.workspace.set('key', 2));
});

test('the write gates close as soon as the new role arrives', async t => {
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  server.role = member;
  // The server says who the user is now, but not yet what that permits.
  server.reply = (name, value) =>
    name === 'role' ? value() : new Promise(() => {});
  lab.announce();
  await eventually(() => assert.equal(doc.canWrite, false));
  assert.throws(() => plugin.storage.workspace.set('key', 1), {
    code: 'read_only',
  });
});

test('a revoked note becomes read-only on the handle a plugin already holds', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  const subscription = doc.onDidChangeWritable(value => events.push(value));
  lab.write(doc);
  server.docs.d = reader;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false]));
  assert.throws(() => lab.write(doc), { code: 'read_only' });
  assert.equal(doc.block('b').text, 'Edited');

  subscription.dispose();
  server.docs.d = editor;
  lab.announce();
  await plugin.docs.canRead(ws, 'd');
  await eventually(() => assert.equal(doc.canWrite, true));
  await delay(20);
  assert.deepEqual(events, [false]);
});

test('an old answer is checked again on use, even without any notice', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  server.docs.d = reader;
  const asked = () => server.calls.filter(name => name === 'd').length;
  for (let i = 0; i < 20; i++) lab.write(doc);
  assert.equal(asked(), 1);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
  // Yjs transactions cannot wait, so this one relies on the last answer.
  lab.write(doc);
  await eventually(() => assert.equal(doc.canWrite, false));
  assert.equal(asked(), 2);
  assert.throws(() => lab.write(doc), { code: 'read_only' });
});

test('a note the user may not read is hidden from every way of reading it', async t => {
  const hits = [{ docId: 'd' }, { docId: 'open' }];
  const lab = await setup(t, {
    docs: { d: editor, open: editor },
    search: async () => ({ items: hits, indexing: false }),
    active: 'd',
  });
  const { plugin, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  const changes = [];
  doc.onDidChangeWritable(value => events.push(value));
  plugin.docs.onDidChange(ws, event => changes.push(event));
  server.docs.d = false;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false]));

  const denied = { code: 'permission_denied' };
  assert.throws(() => doc.blocks(), denied);
  assert.throws(() => doc.records('b').keys(), denied);
  assert.equal(doc.canWrite, false);
  await assert.rejects(plugin.docs.get(ws, 'd'), denied);
  await assert.rejects(plugin.docs.readBlocks(ws, 'd'), denied);
  assert.equal(await plugin.docs.current(), undefined);
  assert.equal(plugin.docs.title(ws, 'd'), undefined);
  assert.equal(plugin.docs.title(ws, 'open'), 'Title of open');
  assert.deepEqual(await plugin.search.query(ws, 'text'), {
    items: [{ docId: 'open' }],
    indexing: false,
  });
  const results = [];
  for await (const { id: key, status } of plugin.docs.scan(ws)) {
    results.push([key, status]);
  }
  assert.deepEqual(results, [
    ['d', 'denied'],
    ['open', 'ready'],
  ]);
  assert.deepEqual(await plugin.docs.access(ws, 'd'), {
    read: 'denied',
    write: 'denied',
  });
  // Plugins that show the note learn that it has to go, and may come back.
  const invalidated = { docId: 'd', added: [], changed: [], removed: [] };
  assert.deepEqual(changes, [invalidated]);

  server.docs.d = editor;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false, true]));
  assert.deepEqual(changes, [invalidated, invalidated]);
  assert.equal(doc.block('b').text, 'Text of d');
  assert.equal((await plugin.docs.current()).id, 'd');
});

test('access lost during a scan withholds the text that was already read', async t => {
  const docs = Object.fromEntries(['a', 'b', 'c'].map(key => [key, editor]));
  const lab = await setup(t, { docs });
  const { plugin, server, ws } = lab;
  const results = [];
  for await (const result of plugin.docs.scan(ws, { concurrency: 3 })) {
    results.push([result.id, result.status, 'blocks' in result]);
    if (result.id === 'a') {
      server.docs.b = false;
      assert.equal(await plugin.docs.canRead(ws, 'b'), false);
    }
  }
  assert.deepEqual(results, [
    ['a', 'ready', true],
    ['b', 'denied', false],
    ['c', 'ready', true],
  ]);
});

test('offline, an earlier grant stands and an unknown one is not a refusal', async t => {
  const lab = await setup(t, { docs: { known: editor, other: editor } });
  const { plugin, server, ws } = lab;
  const known = await plugin.docs.get(ws, 'known');
  server.reply = offline;
  lab.write(known);
  assert.equal(await plugin.docs.canRead(ws, 'known'), false);
  const allowed = { read: 'allowed', write: 'allowed' };
  const unknown = { read: 'unknown', write: 'unknown' };
  assert.deepEqual(await plugin.docs.access(ws, 'known'), allowed);
  assert.deepEqual(await plugin.docs.access(ws, 'other'), unknown);

  const other = await plugin.docs.get(ws, 'other');
  assert.equal(other.canWrite, false);
  assert.equal(other.block('b').text, 'Text of other');
  assert.equal((await plugin.docs.readBlocks(ws, 'other')).length, 1);
  const events = [];
  other.onDidChangeWritable(value => events.push(value));

  server.reply = undefined;
  page.dispatchEvent(new Event('online'));
  await eventually(() => assert.deepEqual(events, [true]));
  lab.write(other);
  assert.deepEqual(await plugin.docs.access(ws, 'other'), allowed);
  await delay(20);
  assert.deepEqual(events, [true]);
});

test('failed checks are repeated without an online event, one request at a time', async t => {
  const docs = Object.fromEntries(['a', 'b', 'c'].map(key => [key, editor]));
  const lab = await setup(t, { docs });
  const { plugin, server, ws } = lab;
  await lab.ready();
  server.reply = offline;
  const handles = await Promise.all(
    Object.keys(docs).map(key => plugin.docs.get(ws, key))
  );
  server.calls.length = 0;
  await delay(1200);
  assert.equal(server.calls.length, 1);
  server.reply = undefined;
  await delay(2300);
  assert.deepEqual(
    handles.map(handle => handle.canWrite),
    [true, true, true]
  );
});

test('a server that never answers gives a read-only handle that recovers', async t => {
  const lab = await setup(t, { saved: null, docs: { d: editor, e: editor } });
  const { plugin, server, ws } = lab;
  const waiting = [];
  server.reply = (_, value) =>
    new Promise(resolve => waiting.push(() => resolve(value())));
  // The role was never saved on this device, so every check waits for it.
  const start = performance.now();
  const doc = await plugin.docs.get(ws, 'd');
  const waited = performance.now() - start;
  assert(waited > 4500 && waited < 8000, `waited ${waited} ms`);
  assert.equal(doc.canWrite, false);
  assert.equal(doc.block('b').text, 'Text of d');
  // Other notes would only wait for the same server.
  const next = performance.now();
  await plugin.docs.get(ws, 'e');
  assert(performance.now() - next < 1000);

  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  server.reply = undefined;
  waiting.forEach(send => send());
  await eventually(() => assert.deepEqual(events, [true]));
  lab.write(doc);
});

test('plugins without write access never wait for the server', async t => {
  const lab = await setup(t, { capabilities: [] });
  lab.server.reply = () => new Promise(() => {});
  const doc = await lab.plugin.docs.get(lab.ws, 'd');
  assert.equal(doc.canWrite, false);
  assert.equal(doc.blocks().length, 1);
});

test('a lower workspace role closes held handles that nobody watches', async t => {
  const docs = Object.fromEntries(['a', 'b', 'c'].map(key => [key, editor]));
  const lab = await setup(t, { docs });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const handles = await Promise.all(
    Object.keys(docs).map(key => plugin.docs.get(ws, key))
  );
  handles.forEach(lab.write);
  // Neither role is an admin, so only the rights in the workspace tell.
  server.workspace = { Workspace_Properties_Update: false };
  for (const key of Object.keys(docs)) server.docs[key] = reader;
  server.calls.length = 0;
  const send = [];
  let most = 0;
  server.reply = async (name, value) => {
    if (name in docs) {
      await new Promise(resolve => {
        send.push(resolve);
        most = Math.max(most, send.length);
      });
      send.pop();
    }
    return value();
  };
  lab.announce();
  await eventually(() => assert.equal(send.length, 1));
  // Closed before the server has said what is left, but still readable.
  for (const handle of handles) {
    assert.throws(() => lab.write(handle), { code: 'read_only' });
    assert.equal(handle.block('b').text, 'Edited');
  }
  await eventually(() => {
    send.at(-1)?.();
    assert.deepEqual(
      server.calls.filter(name => name in docs),
      Object.keys(docs)
    );
    assert.equal(send.length, 0);
  });
  assert.equal(most, 1);
  assert.deepEqual(await plugin.docs.access(ws, 'c'), {
    read: 'allowed',
    write: 'denied',
  });
});

test('a notice that changes nothing asks only about watched notes, one by one', async t => {
  const docs = Object.fromEntries(
    ['a', 'b', 'c', 'd'].map(key => [key, editor])
  );
  const lab = await setup(t, { docs });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const events = [];
  for (const key of ['a', 'b', 'c', 'd']) {
    const doc = await plugin.docs.get(ws, key);
    if (key !== 'd') doc.onDidChangeWritable(value => events.push(value));
  }
  server.calls.length = 0;
  let running = 0;
  let most = 0;
  server.reply = async (name, value) => {
    if (!(name in docs)) return value();
    most = Math.max(most, ++running);
    await delay(5);
    running--;
    return value();
  };
  // Every change of the storage in use is announced like this.
  lab.announce();
  await eventually(() =>
    assert.deepEqual(
      server.calls.filter(name => name in docs),
      ['a', 'b', 'c']
    )
  );
  await delay(30);
  assert.equal(server.calls.filter(name => name in docs).length, 3);
  assert.equal(most, 1);
  assert.deepEqual(events, []);
});

test('closing the workspace ends the checks', async t => {
  const lab = await setup(t);
  const { plugin, runtime, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  server.docs.d = reader;
  server.calls.length = 0;
  runtime.binding.set();
  lab.announce();
  page.dispatchEvent(new Event('online'));
  await delay(20);
  assert.deepEqual(events, []);
  assert.deepEqual(
    server.calls.filter(name => name !== 'role'),
    []
  );
  assert.throws(() => doc.canWrite, { code: 'closed' });
});
