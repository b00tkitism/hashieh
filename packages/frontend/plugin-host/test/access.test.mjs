import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import { eventually } from './until.mjs';

/** Wait in steps, so that a busy computer gets as far as an idle one. */
async function delay(ms) {
  const steps = Math.min(Math.ceil(ms) || 1, 20);
  for (let step = 0; step < steps; step++) {
    await wait(ms / steps);
  }
}

/** Wait until the last question to the server is over, and forget them. */
async function atRest({ server }) {
  // Turns, because a busy computer can spend any time on one of them.
  let asked = 0;
  for (let turn = 0; turn < 20; turn++) {
    await delay(3);
    if (server.calls.length !== asked) {
      asked = server.calls.length;
      turn = 0;
    }
  }
  server.calls.length = 0;
}

// The real permission services and stores from core, over a stand-in for the
// server and the role saved on this device.
const core = await loadModule('./access-fixture.ts', {
  BUILD_CONFIG: { debug: false },
});
const page = new EventTarget();
/** Above 1, the waits of the host pass that much faster. */
let speed = 1;
/** If set, the waits of the host end only when a test calls `end`. */
let waits;
const { bindPermissions } = await loadModule(
  '../src/access.ts',
  {
    globalThis: {
      addEventListener: page.addEventListener.bind(page),
      removeEventListener: page.removeEventListener.bind(page),
    },
    setTimeout(callback, ms) {
      const wait = { ms, end: callback };
      return waits?.push(wait) ? wait : setTimeout(callback, ms / speed);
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

const namedError = name => Object.assign(new Error(name), { name });
const refuse = name => {
  throw namedError(name);
};

async function setup(
  t,
  { saved = member, docs = { d: editor }, search, active, capabilities } = {}
) {
  const server = {
    role: saved ?? member,
    docs,
    workspace: { Workspace_Properties_Update: true },
    /** Rights to the workspace's own document, where shared data is. */
    shared: editor,
    /** The user is no longer in the workspace. */
    removed: false,
    /** Notes that anyone may read, also from outside the workspace. */
    open: new Set(),
    /** Replaces every reply, to model a slow or missing connection. */
    reply: undefined,
    calls: [],
    /** Who listens for changes to a note, as topic:id. */
    topics: new Map(),
    /** Topics about notes that this user may not listen to. */
    refusedTopics: new Set(),
  };
  const respond = async (name, value) => {
    server.calls.push(name);
    // As the server does, decide when the question arrives.
    const answer = async () => {
      if (server.removed && !server.open.has(name)) {
        refuse('SPACE_ACCESS_DENIED');
      }
      return value();
    };
    return server.reply ? server.reply(name, answer) : answer();
  };
  /** How the app syncs the notes: a refused one waits until it is asked for. */
  const sync = { state: new Map(), requests: [] };
  const syncState = key => {
    if (!sync.state.has(key)) {
      sync.state.set(
        key,
        new core.LiveData({ synced: true, syncErrorName: null })
      );
    }
    return sync.state.get(key);
  };
  sync.send = key => {
    const refused = !server.docs[key]?.Doc_Update || server.refusesAll;
    syncState(key).next({
      synced: !refused,
      syncErrorName: refused ? 'DOC_ACTION_DENIED' : null,
    });
  };
  const role = new core.LiveData(saved);
  const listeners = new Set();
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
    engine: {
      doc: {
        waitForDocLoaded: async () => {},
        docState$: key => syncState(key).asObservable(),
        addPriority(key) {
          sync.requests.push(key);
          sync.send(key);
          return () => {};
        },
      },
    },
  };
  const realtime = {
    request: async (_op, _input, { signal }) => ({
      // Only the request for the role can be cancelled.
      access: await (signal
        ? respond('role', () => ({
            permissions: {
              ...server.workspace,
              Workspace_Delete: server.role.isOwner,
              Workspace_Settings_Update: server.role.isAdmin,
            },
            team: false,
          }))
        : respond('workspace', () => ({ permissions: server.workspace }))),
    }),
    subscribe(topic, { docId }) {
      if (!docId) {
        return new core.Observable(subscriber => {
          if (server.removed) {
            subscriber.error(namedError('SPACE_ACCESS_DENIED'));
            return;
          }
          listeners.add(subscriber);
          subscriber.next({ type: 'ready' });
          return () => listeners.delete(subscriber);
        });
      }
      return new core.Observable(subscriber => {
        const name = `${topic}:${docId}`;
        if (
          server.removed ||
          server.docs[docId] === false ||
          server.refusedTopics.has(topic)
        ) {
          subscriber.error(namedError('DOC_ACTION_DENIED'));
          return;
        }
        server.topics.set(name, subscriber);
        subscriber.next({ type: 'ready' });
        return () => server.topics.delete(name);
      });
    },
  };
  const gql = ({ variables: { docId } }) =>
    respond(docId, () => {
      const permissions = docId === 'w' ? server.shared : server.docs[docId];
      if (!permissions) refuse('DOC_ACTION_DENIED');
      return { workspace: { doc: { permissions } } };
    }).catch(({ name, message }) => {
      // Unlike an error from the socket, which has only a name and a message.
      throw { status: 403, type: 'NO_PERMISSION', name, message };
    });
  const servers = { server: { gql, realtime } };
  const device = {
    watch: () => role.asObservable(),
    set: (_, value) => role.next(value),
  };
  const framework = new core.Framework();
  let entity;
  framework
    .store(
      core.WorkspacePermissionStore,
      () => new core.WorkspacePermissionStore(servers, device)
    )
    .store(core.GuardStore, () => new core.GuardStore({ workspace }, servers))
    .entity(
      core.WorkspacePermission,
      provider =>
        (entity = new core.WorkspacePermission(
          { workspace },
          provider.get(core.WorkspacePermissionStore)
        ))
    )
    .service(
      core.WorkspacePermissionService,
      provider =>
        new core.WorkspacePermissionService(
          { workspace },
          {},
          provider.get(core.WorkspacePermissionStore)
        )
    )
    .service(
      core.GuardService,
      provider =>
        new core.GuardService(
          provider.get(core.GuardStore),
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
    sync,
    ws: plugin.workspaces.current,
    workspace,
    /** Tell this client that something about its access changed. */
    announce: () => listeners.forEach(to => to.next({ changed: true })),
    /** The realtime connection ends every subscription with this error. */
    drop: name => [...listeners].forEach(to => to.error(namedError(name))),
    listening: () => listeners.size,
    closePermissions: () => entity.dispose(),
    /** Tell those who listen that the rights to one note changed. */
    announceDoc: (key, topic = 'doc.grants.changed') =>
      server.topics.get(`${topic}:${key}`)?.next({ changed: true }),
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
  server.shared = reader;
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
  server.shared = editor;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false, true]));
  lab.write(doc);
  await eventually(() => plugin.storage.workspace.set('key', 2));
});

test('an ordinary member saves shared data wherever the server takes it', async t => {
  const lab = await setup(t);
  const { plugin, server } = lab;
  const shared = plugin.storage.workspace;
  const events = [];
  shared.onDidChangeWritable(value => events.push(value));
  // The server never lets members define properties. That is not about this.
  server.workspace = { Workspace_Properties_Update: false };
  await eventually(() => assert.deepEqual(events, [true]));
  shared.set('key', 1);
  assert.equal(lab.runtime.binding.canManageWorkspace, false);

  // Whoever may only read the workspace's own document would lose the change.
  server.shared = reader;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [true, false]));
  assert.throws(() => shared.set('key', 2), { code: 'read_only' });
  assert.equal(shared.get('key'), 1);
});

test('the note on screen follows its rights without a plugin', async t => {
  const lab = await setup(t, { active: 'd' });
  const { server, workspace } = lab;
  const guard = workspace.scope.get(core.GuardService);
  const may = () => guard.known('Doc_Update', 'd');
  await eventually(() => assert(server.topics.has('doc.grants.changed:d')));
  await eventually(() => assert.equal(may(), true));
  server.docs.d = reader;
  lab.announceDoc('d');
  await eventually(() => assert.equal(may(), false));
  server.docs.d = editor;
  lab.announceDoc('d');
  await eventually(() => assert.equal(may(), true));
});

test('what waited is sent once the right to write is back', async t => {
  const lab = await setup(t, { active: 'd' });
  const { runtime, server, sync, workspace } = lab;
  const may = () => runtime.binding.access.known(workspace, 'd').write;
  await eventually(() => assert(server.topics.has('doc.grants.changed:d')));
  await eventually(() => assert.equal(may(), 'allowed'));

  // The refusal can come before the notice. It says enough.
  server.docs.d = reader;
  sync.send('d');
  await eventually(() => assert.equal(may(), 'denied'));
  await delay(20);
  assert.deepEqual(sync.requests, []);

  server.docs.d = editor;
  lab.announceDoc('d');
  await eventually(() => assert.equal(may(), 'allowed'));
  assert.deepEqual(sync.requests, ['d']);
  assert.equal(sync.state.get('d').value.synced, true);
});

test('a change that was refused while the right came back is sent too', async t => {
  const lab = await setup(t, { active: 'd' });
  const { runtime, server, sync, workspace } = lab;
  const may = () => runtime.binding.access.known(workspace, 'd').write;
  await eventually(() => assert.equal(may(), 'allowed'));
  // The notice and its answer were here before the refusal.
  server.refusesAll = true;
  sync.send('d');
  server.refusesAll = false;
  await eventually(() => assert.deepEqual(sync.requests, ['d']));
  assert.equal(sync.state.get('d').value.synced, true);
  assert.equal(may(), 'allowed');
});

test('a server that refuses what it allows is not asked without end', async t => {
  const lab = await setup(t, { active: 'd' });
  const { server, sync } = lab;
  await eventually(() => assert(server.topics.has('doc.grants.changed:d')));
  server.refusesAll = true;
  sync.send('d');
  await eventually(() => assert.equal(sync.requests.length, 1));
  // Others change something in the workspace.
  for (let i = 0; i < 5; i++) {
    lab.announce();
    await delay(10);
  }
  assert.equal(sync.requests.length, 1);
  server.refusesAll = false;
  lab.announceDoc('d');
  await eventually(() => assert.equal(sync.requests.length, 2));
  assert.equal(sync.state.get('d').value.synced, true);
});

test('coming back to the window asks again, but not each time', async t => {
  const lab = await setup(t, { active: 'd' });
  const { server, workspace } = lab;
  const guard = workspace.scope.get(core.GuardService);
  await eventually(() => assert.equal(guard.known('Doc_Update', 'd'), true));
  await atRest(lab);
  server.docs.d = reader;
  page.dispatchEvent(new Event('focus'));
  await delay(20);
  assert.equal(asked(lab, 'd'), 0);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 11_000);
  page.dispatchEvent(new Event('focus'));
  page.dispatchEvent(new Event('focus'));
  await eventually(() => assert.equal(guard.known('Doc_Update', 'd'), false));
  assert.equal(asked(lab, 'd'), 1);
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
  const invalidated = {
    docId: 'd',
    added: [],
    changed: [],
    removed: [],
    kind: 'access',
    source: 'unknown',
    self: false,
  };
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
  await atRest(lab);
  server.reply = offline;
  waits = [];
  t.after(() => (waits = undefined));
  // The host starts to wait when it has nothing more to ask.
  const waitOf = async ms => {
    const isIt = wait => wait.ms === ms;
    await eventually(() => assert.equal(waits.filter(isIt).length, 1));
    return waits.splice(waits.findIndex(isIt), 1)[0];
  };
  const handles = await Promise.all(
    Object.keys(docs).map(key => plugin.docs.get(ws, key))
  );
  const canWrite = () => handles.map(handle => handle.canWrite);
  assert.deepEqual(canWrite(), [false, false, false]);
  const first = await waitOf(1000);
  server.calls.length = 0;
  first.end();
  const second = await waitOf(2000);
  assert.equal(server.calls.length, 1);
  server.reply = undefined;
  second.end();
  await eventually(() => assert.deepEqual(canWrite(), [true, true, true]));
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
  assert(waited > 4500 && waited < 12_000, `waited ${waited} ms`);
  assert.equal(doc.canWrite, false);
  assert.equal(doc.block('b').text, 'Text of d');
  // Other notes would only wait for the same server.
  const next = performance.now();
  await plugin.docs.get(ws, 'e');
  assert(performance.now() - next < 2000);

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

const later = t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
};
const asked = ({ server }, key) =>
  server.calls.filter(name => name === key).length;

for (const [name, read] of Object.entries({
  'docs.get': ({ plugin, ws }) => plugin.docs.get(ws, 'd'),
  'docs.readBlocks': ({ plugin, ws }) => plugin.docs.readBlocks(ws, 'd'),
  'docs.scan': async ({ plugin, ws }) => {
    for await (const { status } of plugin.docs.scan(ws)) {
      assert.equal(status, 'ready');
    }
  },
  'docs.title': async ({ plugin, ws }) =>
    assert.equal(plugin.docs.title(ws, 'd'), 'Title of d'),
  'docs.current': async ({ plugin }) => assert(await plugin.docs.current()),
  'search.query': async ({ plugin, ws }) =>
    assert.equal((await plugin.search.query(ws, 'text')).items.length, 1),
  'a held handle': async ({ held }) => assert(held.blocks()),
})) {
  test(`${name} finds out that access to a refused note was granted again`, async t => {
    const lab = await setup(t, {
      // Without write access nothing else asks about the note.
      capabilities: [],
      active: 'd',
      search: async () => ({ items: [{ docId: 'd' }], indexing: false }),
    });
    const { plugin, server, ws } = lab;
    lab.held = await plugin.docs.get(ws, 'd');
    const changes = [];
    plugin.docs.onDidChange(ws, ({ docId }) => changes.push(docId));
    server.docs.d = false;
    assert.equal(await plugin.docs.canRead(ws, 'd'), false);
    assert.deepEqual(changes, ['d']);

    // The server announces nothing about this to a user without access.
    server.docs.d = editor;
    server.calls.length = 0;
    await assert.rejects(read(lab));
    await delay(20);
    assert.equal(asked(lab, 'd'), 0, 'a recent refusal is not questioned');
    later(t);
    await assert.rejects(read(lab));
    await eventually(() => assert.deepEqual(changes, ['d', 'd']));
    await read(lab);
    assert.equal(asked(lab, 'd'), 1);
  });
}

test('a member removed from the workspace loses the notes and the workspace', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  lab.write(doc);
  server.removed = true;
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false]));
  assert.throws(() => lab.write(doc), { code: 'permission_denied' });
  assert.throws(() => doc.blocks(), { code: 'permission_denied' });
  await eventually(() =>
    assert.throws(() => plugin.storage.workspace.set('key', 1), {
      code: 'read_only',
    })
  );
  assert.deepEqual(await plugin.docs.access(ws, 'd'), {
    read: 'denied',
    write: 'denied',
  });
  // A refusal is an answer. Nothing keeps asking.
  await atRest(lab);
  await delay(1500);
  assert.deepEqual(server.calls, []);

  // Nothing is announced to someone outside, so the next use finds out.
  server.removed = false;
  later(t);
  assert.throws(() => plugin.storage.workspace.set('key', 1));
  await eventually(() => plugin.storage.workspace.set('key', 1));
  await eventually(() => assert.deepEqual(events, [false, true]));
  lab.write(doc);
});

test('an owner removed from the workspace cannot keep writing', async t => {
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  lab.write(doc);
  server.removed = true;
  lab.announce();
  await eventually(() =>
    assert.throws(() => lab.write(doc), { code: 'permission_denied' })
  );
  assert.throws(() => plugin.storage.workspace.set('key', 1), {
    code: 'read_only',
  });
});

test('a removal without any notice is found on the next use', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  server.removed = true;
  later(t);
  plugin.storage.workspace.set('key', 1);
  assert.equal(doc.blocks().length, 1);
  await eventually(() => {
    assert.throws(() => plugin.storage.workspace.set('key', 2), {
      code: 'read_only',
    });
    assert.throws(() => doc.blocks(), { code: 'permission_denied' });
  });
});

for (const [name, saved] of Object.entries({ owner, member })) {
  test(`a demoted ${name} cannot keep reading through a handle that nobody watches`, async t => {
    const lab = await setup(t, { saved, capabilities: [] });
    const { plugin, server, ws } = lab;
    const doc = await plugin.docs.get(ws, 'd');
    await delay(20);
    const changes = [];
    plugin.docs.onDidChange(ws, ({ docId }) => changes.push(docId));
    assert.equal(doc.blocks().length, 1);
    server.role = member;
    server.docs.d = false;
    // An owner can end up with what an ordinary member may do.
    if (name === 'member') {
      server.workspace = { Workspace_Properties_Update: false };
    }
    lab.announce();
    await eventually(() => assert.deepEqual(changes, ['d']));
    assert.throws(() => doc.blocks(), { code: 'permission_denied' });
    for await (const { status } of plugin.docs.scan(ws)) {
      assert.equal(status, 'denied');
    }
  });
}

test('reading through a handle checks an old answer again', async t => {
  const lab = await setup(t, { capabilities: [] });
  const { plugin, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  assert(await plugin.docs.canRead(ws, 'd'));
  server.docs.d = false;
  later(t);
  assert.equal(doc.blocks().length, 1);
  await eventually(() =>
    assert.throws(() => doc.blocks(), { code: 'permission_denied' })
  );
});

test('a promotion does not interrupt writing', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  server.role = owner;
  server.docs.d = reader;
  lab.announce();
  await delay(50);
  assert.deepEqual(events, []);
  lab.write(doc);
});

test('a late reply from before a role change does not open the note again', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  doc.onDidChangeWritable(value => events.push(value));
  await eventually(() => assert.equal(asked(lab, 'd'), 1));

  const sent = Promise.withResolvers();
  server.reply = async (_, value) => {
    server.reply = undefined;
    const answer = await value();
    await sent.promise;
    return answer;
  };
  const reading = plugin.docs.canRead(ws, 'd');
  await eventually(() => assert.equal(asked(lab, 'd'), 2));
  server.docs.d = false;
  server.workspace = { Workspace_Properties_Update: false };
  lab.announce();
  await eventually(() => assert.deepEqual(events, [false]));
  sent.resolve();
  assert.equal(await reading, false);
  await delay(20);
  assert.equal(doc.canWrite, false);
  assert.deepEqual(events, [false]);
});

test('of two replies about a note, the one to the later question counts', async t => {
  const lab = await setup(t);
  const { plugin, server, ws } = lab;
  const doc = await plugin.docs.get(ws, 'd');
  const sent = Promise.withResolvers();
  server.reply = async (_, value) => {
    server.reply = undefined;
    const answer = await value();
    await sent.promise;
    return answer;
  };
  const first = plugin.docs.canRead(ws, 'd');
  await eventually(() => assert.equal(server.reply, undefined));
  server.docs.d = false;
  assert.equal(await plugin.docs.canRead(ws, 'd'), false);
  sent.resolve();
  assert.equal(await first, false);
  assert.equal(doc.canWrite, false);
});

test('Z09 native content listeners share the note permission watch and release it', async t => {
  const lab = await setup(t, { docs: { d: reader } });
  const { plugin, server, ws } = lab;
  const note = await plugin.docs.get(ws, 'd');
  const text = note.sharedText('b', 'message');
  const first = text.onDidChange(() => {});
  await eventually(() => assert.equal(server.topics.size, 2));
  const next = note.watchRecords('b', () => {});
  first.dispose();
  assert.equal(server.topics.size, 2);
  server.docs.d = false;
  lab.announceDoc('d');
  await eventually(() =>
    assert.throws(() => text.value, { code: 'permission_denied' })
  );
  next.dispose();
  assert.equal(server.topics.size, 0);
});

for (const topic of ['doc.grants.changed', 'doc.share-state.changed']) {
  test(`a watched note follows ${topic} without being used`, async t => {
    const lab = await setup(t);
    const { plugin, server, ws } = lab;
    const doc = await plugin.docs.get(ws, 'd');
    const events = [];
    const subscription = doc.onDidChangeWritable(value => events.push(value));
    await eventually(() => assert.equal(server.topics.size, 2));
    server.docs.d = reader;
    lab.announceDoc('d', topic);
    await eventually(() => assert.deepEqual(events, [false]));
    server.docs.d = editor;
    lab.announceDoc('d', topic);
    await eventually(() => assert.deepEqual(events, [false, true]));

    // A notice while a check is under way makes that check outdated.
    server.reply = async (_, value) => {
      server.reply = undefined;
      const answer = await value();
      server.docs.d = reader;
      lab.announceDoc('d', topic);
      return answer;
    };
    lab.announceDoc('d', topic);
    await eventually(() => assert.deepEqual(events, [false, true, false]));

    subscription.dispose();
    assert.equal(server.topics.size, 0);
  });
}

test('listening to a note ends with the workspace and is not needed by an owner', async t => {
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  doc.onDidChangeWritable(() => {});
  await delay(20);
  assert.equal(server.topics.size, 0);
  server.role = member;
  lab.announce();
  await eventually(() => assert.equal(server.topics.size, 2));
  lab.runtime.binding.set();
  assert.equal(server.topics.size, 0);
});

test('a menu offers writing again after a read-only note became writable', async t => {
  const { isWritable } = await loadModule('../src/targets.ts');
  const lab = await setup(t, { docs: { d: reader }, capabilities: [] });
  const { plugin, runtime, server, workspace, ws } = lab;
  assert(await plugin.docs.canRead(ws, 'd'));
  assert.equal(isWritable(runtime.binding, workspace, 'd'), false);
  server.docs.d = editor;
  later(t);
  await eventually(() =>
    assert.equal(isWritable(runtime.binding, workspace, 'd'), true)
  );
});

// Uploads are announced like changed access, and arrive faster than replies.
for (const name of ['a note opens', 'canRead answers']) {
  test(`${name} while a stream of uploads is announced`, async t => {
    const lab = await setup(t);
    const { plugin, server, ws } = lab;
    await lab.ready();
    server.calls.length = 0;
    server.reply = async (key, value) => {
      const answer = await value();
      await delay(key === 'd' ? 60 : 10);
      return answer;
    };
    const uploads = setInterval(lab.announce, 20);
    t.after(() => clearInterval(uploads));
    if (name === 'canRead answers') {
      assert.equal(await plugin.docs.canRead(ws, 'd'), true);
    } else {
      const doc = await plugin.docs.get(ws, 'd');
      assert.equal(doc.canWrite, true);
      doc.onDidChangeWritable(() => {});
    }
    assert.equal(asked(lab, 'd'), 1);
    // A watched note is checked now and then, not after every upload.
    await delay(1500);
    assert(asked(lab, 'd') <= 4, `asked ${asked(lab, 'd')} times`);
  });
}

for (const [name, ask] of Object.entries({
  'docs.canRead': ({ plugin, ws }) => plugin.docs.canRead(ws, 'd'),
  'docs.access': ({ plugin, ws }) => plugin.docs.access(ws, 'd'),
  'the app': ({ workspace }) =>
    workspace.scope.get(core.GuardService).can('Doc_Read', 'd'),
})) {
  const assertHidden = async ({ plugin, ws }) => {
    await assert.rejects(plugin.docs.readBlocks(ws, 'd'), {
      code: 'permission_denied',
    });
    assert.equal(plugin.docs.title(ws, 'd'), undefined);
    for await (const { status } of plugin.docs.scan(ws)) {
      assert.equal(status, 'denied');
    }
  };

  test(`a note that only ${name} asked about is hidden after a removal`, async t => {
    const lab = await setup(t);
    await lab.ready();
    assert(await ask(lab));
    lab.server.removed = true;
    lab.announce();
    await eventually(() => assertHidden(lab));
  });

  test(`a note that only ${name} asked about is checked again when read later`, async t => {
    const lab = await setup(t);
    const { plugin, server, ws } = lab;
    assert(await ask(lab));
    server.docs.d = false;
    later(t);
    assert.equal((await plugin.docs.readBlocks(ws, 'd')).length, 1);
    await eventually(() => assertHidden(lab));
    assert.equal(asked(lab, 'd'), 2);
  });
}

test('an owner removed while the connection was down loses access', async t => {
  waits = [];
  t.after(() => (waits = undefined));
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  lab.write(doc);
  server.removed = true;
  // What the server answers when the client subscribes again.
  lab.drop('SPACE_ACCESS_DENIED');
  await eventually(() =>
    assert.throws(() => lab.write(doc), { code: 'permission_denied' })
  );
  assert.throws(() => plugin.storage.workspace.set('key', 1), {
    code: 'read_only',
  });
  assert.equal(await plugin.docs.canRead(ws, 'd'), false);
  // News during a round of questions is good for one more, after a pause. But
  // it comes to an end, however long the host would wait.
  let ended;
  let rounds = 0;
  do {
    assert(++rounds < 10, 'nothing keeps asking');
    await atRest(lab);
    ended = waits.splice(0);
    ended.forEach(wait => wait.end());
  } while (ended.length);
  assert.deepEqual(server.calls, []);
  assert.equal(lab.listening(), 0);
  waits = undefined;

  // Added again: the next use finds out, and later changes are heard.
  server.removed = false;
  server.role = member;
  later(t);
  assert.throws(() => plugin.storage.workspace.set('key', 1));
  await eventually(() => plugin.storage.workspace.set('key', 1));
  await eventually(() => assert.equal(lab.listening(), 1));
});

test('changes are heard again after the subscription failed', async t => {
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const doc = await plugin.docs.get(ws, 'd');
  const may = () => lab.runtime.binding.access.known(lab.workspace, 'd').write;
  await eventually(() => assert.equal(may(), 'allowed'));
  lab.write(doc);
  lab.drop('RealtimeUnauthenticated');
  assert.equal(lab.listening(), 0);
  // A permission refresh can block writes before the reconnect timer fires.
  // Check both the new subscription and the role missed while disconnected.
  server.role = member;
  server.docs.d = reader;
  await eventually(() => assert.equal(lab.listening(), 1));
  await eventually(() => assert.equal(may(), 'denied'));
  assert.throws(() => lab.write(doc), { code: 'read_only' });
  // A later change must reach the replacement listener.
  server.role = owner;
  server.docs.d = editor;
  lab.announce();
  await eventually(() => assert.equal(may(), 'allowed'));
  lab.write(doc);
  assert.equal(lab.listening(), 1);
});

test('a role that arrives after the workspace closed starts nothing', async t => {
  const lab = await setup(t);
  await lab.ready();
  const reply = Promise.withResolvers();
  lab.server.calls.length = 0;
  lab.server.reply = async (_, value) => {
    await reply.promise;
    return value();
  };
  // Refused, but still a member: the client would listen again.
  lab.drop('SPACE_ACCESS_DENIED');
  await eventually(() => assert.equal(asked(lab, 'role'), 1));
  lab.closePermissions();
  reply.resolve();
  await delay(1200);
  assert.equal(lab.listening(), 0);
});

test('reading a note is enough to hear of changes again after a return', async t => {
  const lab = await setup(t, { capabilities: [] });
  const { plugin, server, ws } = lab;
  assert(await plugin.docs.canRead(ws, 'd'));
  server.removed = true;
  lab.drop('SPACE_ACCESS_DENIED');
  await eventually(() => assert.equal(plugin.docs.title(ws, 'd'), undefined));
  server.removed = false;
  later(t);
  plugin.docs.title(ws, 'd');
  await eventually(() =>
    assert.equal(plugin.docs.title(ws, 'd'), 'Title of d')
  );
  await eventually(() => assert.equal(lab.listening(), 1));
});

test('canRead asks the server for an owner too', async t => {
  const lab = await setup(t, { saved: owner });
  const { plugin, server, ws } = lab;
  await lab.ready();
  assert.equal(await plugin.docs.canRead(ws, 'd'), true);
  assert.equal(asked(lab, 'd'), 1);
  server.reply = offline;
  assert.equal(await plugin.docs.canRead(ws, 'd'), false);
  // The saved role still counts for everything on this device.
  const allowed = { read: 'allowed', write: 'allowed' };
  assert.deepEqual(await plugin.docs.access(ws, 'd'), allowed);
  lab.write(await plugin.docs.get(ws, 'd'));

  // The refusal is the first sign that the owner was removed.
  server.reply = undefined;
  server.removed = true;
  assert.deepEqual(await plugin.docs.access(ws, 'd'), {
    read: 'denied',
    write: 'denied',
  });
  assert.equal(await plugin.docs.canRead(ws, 'd'), false);
});

test('a refused topic is tried again although the other one is open', async t => {
  const lab = await setup(t, { docs: { d: reader } });
  const { plugin, server, ws } = lab;
  server.refusedTopics.add('doc.grants.changed');
  const doc = await plugin.docs.get(ws, 'd');
  const events = [];
  const subscription = doc.onDidChangeWritable(value => events.push(value));
  await eventually(() =>
    assert.deepEqual([...server.topics.keys()], ['doc.share-state.changed:d'])
  );
  // Editors may see who else has access, and so listen to that as well.
  server.refusedTopics.clear();
  server.docs.d = editor;
  lab.announceDoc('d', 'doc.share-state.changed');
  await eventually(() => assert.deepEqual(events, [true]));
  assert.equal(server.topics.size, 2);
  server.docs.d = reader;
  lab.announceDoc('d', 'doc.grants.changed');
  await eventually(() => assert.deepEqual(events, [true, false]));
  subscription.dispose();
  assert.equal(server.topics.size, 0);
});

const names = count => Array.from({ length: count }, (_, i) => `n${i}`);
const every = (keys, value) =>
  Object.fromEntries(keys.map(key => [key, value]));
const askedNotes = ({ server }) =>
  server.calls.filter(name => name in server.docs).length;
const scanned = async ({ plugin, ws }) => {
  const results = {};
  for await (const { id: key, status } of plugin.docs.scan(ws)) {
    results[key] = status;
  }
  return results;
};
const replyAfter = (server, ms) => {
  server.reply = async (_, value) => {
    const answer = await value();
    await delay(ms);
    return answer;
  };
};
const hurry = t => {
  speed = 100;
  t.after(() => (speed = 1));
};

test('checking watched notes ends although it takes longer than the longest pause', async t => {
  const keys = names(40);
  const lab = await setup(t, { docs: every(keys, editor) });
  const { plugin, server, ws } = lab;
  await lab.ready();
  for (const key of keys) {
    (await plugin.docs.get(ws, key)).onDidChangeWritable(() => {});
  }
  await atRest(lab);
  hurry(t);
  // The longest pause is 300 ms now, and asking about all notes takes 800.
  replyAfter(server, 20);
  lab.announce();
  await delay(30);
  lab.announce();
  await eventually(() => assert.equal(askedNotes(lab), 80));
  await delay(1500);
  assert.equal(askedNotes(lab), 80, 'nothing asks without a new notice');
});

test('notices that arrive one after the other are spaced out more and more', async t => {
  const lab = await setup(t);
  const { plugin, ws } = lab;
  await lab.ready();
  (await plugin.docs.get(ws, 'd')).onDidChangeWritable(() => {});
  await eventually(() => assert(asked(lab, 'd') > 0));
  waits = [];
  t.after(() => (waits = undefined));
  const before = asked(lab, 'd');
  lab.announce();
  let paused;
  // Every pause starts with the answers of a round.
  for (const [round, ms] of [1, 2, 4, 8, 16, 30, 30].entries()) {
    await eventually(() => {
      paused = waits.filter(wait => wait.ms === ms * 1000);
      assert.equal(paused.length, 1);
    });
    waits.length = 0;
    assert.equal(asked(lab, 'd') - before, round + 1);
    for (let i = 0; i < 3; i++) {
      lab.announce();
      await delay(0);
    }
    assert.equal(asked(lab, 'd') - before, round + 1, 'nothing asks earlier');
    paused[0].end();
  }
});

test('uploads do not ask about refused notes', async t => {
  const keys = names(20);
  const lab = await setup(t, { docs: every(keys, false) });
  const { plugin, server, ws } = lab;
  await lab.ready();
  for (const key of keys) {
    assert.equal(await plugin.docs.canRead(ws, key), false);
  }
  server.calls.length = 0;
  for (let i = 0; i < 3; i++) {
    lab.announce();
    await delay(30);
  }
  assert.equal(askedNotes(lab), 0);

  // A new role can allow them, and then nobody has to use them first.
  Object.assign(server.docs, every(keys, reader));
  server.workspace = { Workspace_Properties_Update: false };
  lab.announce();
  await eventually(() =>
    assert.equal(plugin.docs.title(ws, 'n19'), 'Title of n19')
  );
  assert.equal(askedNotes(lab), 20);
});

for (const [name, saved] of Object.entries({ owner, member })) {
  test(`a removed ${name} cannot read notes that were only scanned`, async t => {
    const lab = await setup(t, { saved, docs: { d: editor, unused: editor } });
    const { plugin, server, ws } = lab;
    await lab.ready();
    const changes = [];
    plugin.docs.onDidChange(ws, ({ docId }) => changes.push(docId));
    server.calls.length = 0;
    assert.equal(plugin.docs.title(ws, 'd'), 'Title of d');
    assert.equal((await plugin.docs.readBlocks(ws, 'd')).length, 1);
    assert.equal(askedNotes(lab), 0);

    // Only the role gets through. That answer says enough.
    server.removed = true;
    server.reply = (key, value) => (key === 'role' ? value() : offline());
    lab.announce();
    await eventually(() => assert.equal(plugin.docs.title(ws, 'd'), undefined));
    assert.deepEqual(changes, ['d']);
    await assert.rejects(plugin.docs.readBlocks(ws, 'd'), {
      code: 'permission_denied',
    });
    assert.deepEqual(await scanned(lab), { d: 'denied', unused: 'denied' });
    assert.throws(() => plugin.storage.workspace.set('key', 1), {
      code: 'read_only',
    });
  });
}

test('a removal hides notes with an earlier grant before they are asked about', async t => {
  const keys = names(30);
  const lab = await setup(t, { docs: every(keys, editor) });
  const { plugin, server, ws } = lab;
  await lab.ready();
  const handle = await plugin.docs.get(ws, 'n29');
  for (const key of keys) assert(await plugin.docs.canRead(ws, key));
  server.open.add('n3');
  server.removed = true;
  const waiting = Promise.withResolvers();
  server.reply = async (name, value) => {
    if (name in server.docs) await waiting.promise;
    return value();
  };
  lab.announce();
  await eventually(() =>
    assert.throws(() => handle.blocks(), { code: 'permission_denied' })
  );
  assert.deepEqual(await scanned(lab), every(keys, 'denied'));

  // The server still lets anyone read this one.
  waiting.resolve();
  await eventually(async () =>
    assert.deepEqual(await scanned(lab), {
      ...every(keys, 'denied'),
      n3: 'ready',
    })
  );
});

test('notes hidden by a removal come back after a return', async t => {
  const lab = await setup(t, { capabilities: [] });
  const { plugin, server, ws } = lab;
  const changes = [];
  plugin.docs.onDidChange(ws, ({ docId }) => changes.push(docId));
  await delay(20);
  assert.equal(plugin.docs.title(ws, 'd'), 'Title of d');
  server.removed = true;
  lab.announce();
  await eventually(() => assert.deepEqual(changes, ['d']));
  server.removed = false;
  lab.announce();
  await eventually(() => assert.deepEqual(changes, ['d', 'd']));
  assert.equal(plugin.docs.title(ws, 'd'), 'Title of d');
});

for (const [name, revoke] of Object.entries({
  'a notice about a watched note': async lab => {
    lab.announceDoc('d');
  },
  'a write through a held handle': async lab => {
    lab.write(lab.doc);
  },
})) {
  test(`${name} does not wait behind old answers for other notes`, async t => {
    const keys = names(30);
    const lab = await setup(t, { docs: { d: editor, ...every(keys, editor) } });
    const { plugin, server, ws } = lab;
    await lab.ready();
    lab.doc = await plugin.docs.get(ws, 'd');
    if (name.includes('watched')) lab.doc.onDidChangeWritable(() => {});
    for (const key of keys) assert(await plugin.docs.canRead(ws, key));
    await atRest(lab);
    replyAfter(server, 10);
    later(t);
    for (const key of keys) plugin.docs.title(ws, key);
    server.docs.d = reader;
    await revoke(lab);
    await eventually(() => assert.equal(lab.doc.canWrite, false));
    // One was on its way, and one more can start before this test looks.
    assert(askedNotes(lab) <= 4, `asked about ${askedNotes(lab)} notes`);
    await eventually(() => assert.equal(askedNotes(lab), 31));
  });
}

test('actions ask the server, and offline its last answer stands', async t => {
  const { runtime, server, workspace } = await setup(t, {
    docs: { known: editor, refused: { ...editor, Doc_Trash: false } },
  });
  server.docs.known = { ...editor, Doc_Trash: true };
  server.workspace.Workspace_CreateDoc = true;
  const may = (action, key) =>
    runtime.binding.permission(workspace, action, key);
  assert.equal(await may('Workspace_CreateDoc'), true);
  assert.equal(await may('Doc_Trash', 'known'), true);
  assert.equal(await may('Doc_Trash', 'refused'), false);

  server.reply = offline;
  assert.equal(await may('Workspace_CreateDoc'), true);
  assert.equal(await may('Doc_Trash', 'known'), true);
  // Nobody has asked for this one yet.
  assert.equal(await may('Doc_Trash', 'other'), undefined);

  server.reply = undefined;
  server.workspace.Workspace_CreateDoc = false;
  assert.equal(await may('Workspace_CreateDoc'), false);
});

test('what only owners and admins may do is asked for each time', async t => {
  const { runtime, server, workspace } = await setup(t, { saved: owner });
  const { binding } = runtime;
  const define = () =>
    binding.permission(workspace, 'Workspace_Properties_Update');
  await eventually(() => assert.equal(binding.canManageWorkspace, true));
  assert.equal(await define(), true);
  assert.equal(await binding.managePermission(workspace), true);

  // Without an answer the last one stands, but not for what cannot be undone.
  server.reply = offline;
  assert.equal(await define(), true);
  assert.equal(await binding.managePermission(workspace), undefined);

  // A slow server gets longer here than for what a plugin asks.
  const late = Promise.withResolvers();
  server.reply = (_, answer) => late.promise.then(answer);
  const slow = binding.managePermission(workspace);
  assert.equal(await define(), true);
  late.resolve();
  assert.equal(await slow, true);

  // Somebody else is the owner now, and this page has not heard of it.
  server.reply = undefined;
  server.role = member;
  server.workspace = { Workspace_Properties_Update: false };
  assert.equal(binding.canManageWorkspace, true);
  assert.equal(await binding.managePermission(workspace), false);
  assert.equal(await define(), false);
  await eventually(() => assert.equal(binding.canManageWorkspace, false));
});

test('a member may use a note at once that the server gets a moment later', async t => {
  const { runtime, server } = await setup(t);
  const { binding } = runtime;
  const workspace = binding.require();
  await eventually(() => assert.equal(binding.canWriteWorkspace, true));
  const late = () => {
    let left = 2;
    server.reply = (name, answer) =>
      name === 'd' && left-- > 0 ? refuse('DOC_NOT_FOUND') : answer();
  };
  late();
  assert.equal(await binding.permission(workspace, 'Doc_Update', 'd'), true);
  late();
  assert.equal(await binding.docReadPermission(workspace, 'd'), true);
});
