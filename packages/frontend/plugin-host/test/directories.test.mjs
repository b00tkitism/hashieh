import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { memory } from './host-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const grant = 'files.directory';
const denied = { code: 'permission_denied' },
  stale = { code: 'stale' },
  invalid = { code: 'invalid' };

async function setup(t, cloud = false) {
  const files = new Map([
    ['داده.txt', new File(['test'], 'داده.txt', { lastModified: 11 })],
    ['data.txt', new File(['2'], 'data.txt', { lastModified: 21 })],
  ]);
  const state = { permission: 'granted', approve: true, disconnects: 0 };
  const reviews = [],
    picker = [];
  const directory = {
    name: 'پوشه',
    kind: 'directory',
    async queryPermission({ mode }) {
      assert.equal(mode, 'read');
      return state.query?.() ?? state.permission;
    },
    async *values() {
      yield { name: 'hidden', kind: 'directory' };
      for (const name of files.keys()) yield { name, kind: 'file' };
    },
    async getFileHandle(name, { create }) {
      assert(!create);
      if (!files.has(name))
        throw new DOMException('/private/path', 'NotFoundError');
      return { getFile: async () => files.get(name) };
    },
  };
  // The fake IDB does not implement structured cloning of native handles.
  // Serialize just that part as a reference and keep its transactions real.
  const stored = new Map();
  const prototype = IDBObjectStore.prototype;
  const { put, get } = prototype;
  prototype.put = function (record, key) {
    if (typeof key !== 'string' || !key.startsWith('host:directory:'))
      return put.call(this, record, key);
    stored.set(record.id, record.folder);
    return put.call(this, { ...record, folder: record.id }, key);
  };
  prototype.get = function (key) {
    const req = get.call(this, key);
    if (typeof key === 'string' && key.startsWith('host:directory:'))
      req.addEventListener('success', () => {
        if (req.result) req.result.folder = stored.get(req.result.folder);
      });
    return req;
  };
  const globals = ['showDirectoryPicker', 'FileSystemObserver'].map(key => [
    key,
    Object.getOwnPropertyDescriptor(globalThis, key),
  ]);
  globalThis.showDirectoryPicker = async options => {
    picker.push(options);
    if (state.cancel) throw new DOMException('cancelled', 'AbortError');
    return directory;
  };
  globalThis.FileSystemObserver = class {
    constructor(notify) {
      state.notify = notify;
    }
    async observe(folder, options) {
      assert.equal(folder, directory);
      assert.deepEqual(options, { recursive: false });
      return state.observe?.();
    }
    disconnect() {
      state.disconnects++;
    }
  };
  t.after(() => {
    Object.assign(prototype, { put, get });
    for (const [key, value] of globals)
      if (value) Object.defineProperty(globalThis, key, value);
      else delete globalThis[key];
  });
  const storage = memory();
  const open = () =>
    setupWorkbench(t, cloud, [grant], {
      hostOptions: {
        storage,
        confirmChange: async review => {
          reviews.push(review);
          return state.review?.() ?? state.approve;
        },
      },
    });
  const base = await open();
  const { ctx, ws } = base;
  const api = ctx.directories;
  return {
    ...base,
    open,
    api,
    picker,
    directory,
    state,
    reviews,
    files,
    storage,
    request: options => api.request(ws, options),
    current: () => api.current(ws),
    list: (id, options) => api.list(ws, id, options),
    forget: id => api.forget(ws, id),
    read: (id, file) => api.read(ws, id, file),
    watch: (id, callback, options) =>
      api.onDidChange(ws, id, callback, options),
  };
}
test('unsupported platforms return an explicit result, grant checks precede a picker', async t => {
  const s = await setup(t);
  const grantControl = s.host.grants
    .list(s.entry)
    .find(x => x.permission === grant);
  assert(grantControl?.allowed);
  s.grant(grant, false);
  await assert.rejects(s.request(), denied);
  assert.equal(s.picker.length, 0);
  s.grant(grant, true);
  delete globalThis.showDirectoryPicker;
  await assert.rejects(s.current(), { code: 'unavailable' });
  await assert.rejects(s.request(), { code: 'unavailable' });
});
test('native dismissal, host rejection and replacement preserve the previously chosen folder', async t => {
  const s = await setup(t);
  s.state.cancel = true;
  assert.equal(await s.request(), null);
  assert.equal(s.reviews.length, 0);
  s.state.cancel = false;
  const first = await s.request();
  assert.deepEqual(Object.keys(first).sort(), ['id', 'name']);
  assert.equal(s.reviews[0].name, s.directory.name);
  assert.equal(s.reviews[0].workspace.id, s.ws.id);
  assert.deepEqual(s.picker, [{ mode: 'read' }, { mode: 'read' }]);
  s.state.approve = false;
  assert.equal(await s.request(), null);
  assert.equal(s.reviews[1].previous, first.name);
  assert.deepEqual(await s.current(), { ...first, permission: 'granted' });
  s.state.approve = true;
  const replacement = await s.request();
  assert.notEqual(first.id, replacement.id);
  await assert.rejects(s.forget(first.id), stale);
  await assert.rejects(s.list(first.id), stale);
  assert.equal((await s.current()).id, replacement.id);
});
test('only immediate files are returned with opaque single-use cursors and detached bytes', async t => {
  const s = await setup(t);
  const { id } = await s.request();
  const first = await s.list(id, { limit: 1 });
  assert.equal(first.items.length, 1);
  assert.deepEqual(first.items[0], {
    name: 'داده.txt',
    size: 4,
    lastModified: 11,
  });
  const second = await s.list(id, { cursor: first.next });
  assert.equal(second.items.length, 1);
  assert.equal(second.next, undefined);
  await assert.rejects(s.list(id, { cursor: first.next }), stale);
  await assert.rejects(s.list(id, { limit: 101 }), invalid);
  await assert.rejects(s.list(id, { limit: 0 }), invalid);
  const expected = first.items[0];
  const detached = await s.read(id, expected);
  assert.equal(await detached.text(), 'test');
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'file:a', 'x\u202e.txt']) {
    await assert.rejects(s.read(id, { ...expected, name }), invalid);
  }
  s.files.set(expected.name, new File(['changed'], expected.name));
  await assert.rejects(s.read(id, expected), stale);
  s.files.delete(expected.name);
  await assert.rejects(
    s.read(id, expected),
    error => error.code === 'not_found' && !error.message.includes('/private')
  );
  assert.equal(await detached.text(), 'test');
});
test('a permission change withholds filenames and data and a new grant cannot revive prior consent', async t => {
  const s = await setup(t);
  const { id } = await s.request();
  s.state.permission = 'prompt';
  assert.deepEqual(await s.current(), { id, permission: 'prompt' });
  await assert.rejects(s.list(id), denied);
  s.state.permission = 'granted';
  await s.watch(id, () => assert.fail());
  s.grant(grant, false);
  s.grant(grant, true);
  assert.equal(s.state.disconnects, 1);
  assert.equal(await s.current(), null);
  await assert.rejects(s.list(id), stale);
});
test('replacing a selection in another request invalidates pending approval', async t => {
  const s = await setup(t);
  const { id } = await s.request();
  s.state.review = async () => {
    await s.forget(id);
    return true;
  };
  await assert.rejects(s.request(), stale);
  assert.equal(await s.current(), null);
});
test('workspace or account changes during confirmation never save a folder', async t => {
  const s = await setup(t, true);
  s.state.review = async () => {
    s.server.account$.next({ id: 'bob' });
    s.server.account$.next({ id: 'alice' });
    return true;
  };
  await assert.rejects(s.request(), { code: 'closed' });
  assert.equal(await s.current(), null);
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(s.request(), denied);
});
test('revocation while the final cloud read is pending withholds names, bytes and cursors', async t => {
  const s = await setup(t, true);
  const original = s.server.realtime.request;
  for (const operation of ['current', 'list', 'read']) {
    const { id } = await s.request();
    const [file] = (await s.list(id)).items;
    let reads = 0;
    s.server.realtime.request = async (...args) => {
      if (args[0] === 'workspace.access.get' && ++reads === 2)
        await s.forget(id);
      return original(...args);
    };
    const pending =
      operation === 'read'
        ? s.read(id, file)
        : operation === 'list'
          ? s.list(id, { limit: 1 })
          : s.current();
    await assert.rejects(pending, stale);
    assert.equal(s.entry.lifetime.resources()['directory-page'], undefined);
    s.server.realtime.request = original;
  }
});
test('native watcher exposes only a coalesced change and detects a root removal in the same burst', async t => {
  const s = await setup(t);
  const { id } = await s.request();
  const events = [];
  await s.watch(id, event => events.push(event));
  await assert.rejects(
    s.watch(id, () => {}),
    { code: 'busy' }
  );
  const changed = [
    { type: 'modified', relativePathComponents: ['private.txt'] },
  ];
  s.state.notify(changed);
  s.state.notify(changed);
  await delay(500);
  assert.deepEqual(events, ['changed']);
  s.state.notify(changed);
  s.state.notify([{ type: 'disappeared', relativePathComponents: [] }]);
  assert.deepEqual(events, ['changed', 'closed']);
  assert.equal(s.state.disconnects, 1);
  s.state.notify(changed);
  assert.equal(s.entry.lifetime.resources()['directory-watch'], undefined);
});
test('account or workspace change, explicit forget and stop detach observers and ignore late events', async t => {
  const s = await setup(t, true);
  const { id } = await s.request();
  const events = [];
  const start = () => s.watch(id, event => events.push(event));
  (await start()).dispose();
  assert.equal(s.state.disconnects, 1);
  await start();
  s.server.account$.next({ id: 'bob' });
  assert.equal(s.state.disconnects, 2);
  s.server.account$.next({ id: 'alice' });
  await start();
  s.host.binding.set();
  assert.equal(s.state.disconnects, 3);
  assert.equal(events.length, 0);
});
test('abort settles a paused permission check and cleans an observer that finishes after cancellation', async t => {
  const s = await setup(t);
  const { id } = await s.request();
  for (const phase of ['query', 'observe']) {
    const controller = new AbortController();
    const pending = Promise.withResolvers(),
      started = Promise.withResolvers();
    s.state[phase] = () => {
      started.resolve();
      return pending.promise;
    };
    const request = s.watch(id, () => assert.fail(), {
      signal: controller.signal,
    });
    await started.promise;
    controller.abort();
    await assert.rejects(request, { name: 'AbortError' });
    const before = s.state.disconnects;
    pending.resolve('granted');
    await delay(20);
    if (phase === 'observe') assert(s.state.disconnects > before);
    delete s.state[phase];
  }
});
test('polling fallback refuses a folder too large for bounded monitoring but still provides pages', async t => {
  const s = await setup(t);
  delete globalThis.FileSystemObserver;
  const { id } = await s.request();
  s.directory.values = async function* () {
    for (let i = 0; i < 513; i++)
      yield { kind: 'directory', name: 'nested' + i };
  };
  await assert.rejects(
    s.watch(id, () => {}),
    { code: 'limit' }
  );
  const result = await s.list(id, { limit: 20 });
  assert.deepEqual(result.items, []);
  assert(result.next);
  await s.forget(id);
  assert.equal(s.entry.lifetime.resources()['directory-page'], undefined);
});

test('switching away and back retires an open directory page', async t => {
  const s = await setup(t, true);
  const { id } = await s.request();
  const { next } = await s.list(id, { limit: 1 });
  assert(next);
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  await assert.rejects(s.list(id, { cursor: next }), stale);
  assert.equal((await s.list(id)).items.length, 2);
});

test('revocation removes old handles while preserving new approval and local records', async t => {
  const s = await setup(t);
  const plugin = s.entry.manifest.id;
  const name =
    'affine-plugin-local:' + JSON.stringify([s.host.dataAccount, plugin]);
  const result = request =>
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const first = await s.request();
  const db = await result(indexedDB.open(name));
  t.after(() => db.close());
  const store = mode => db.transaction('local', mode).objectStore('local');
  const key = [s.ws.id, 'example', 'key'];
  await result(store('readwrite').put('untouched', key));
  const prefix = 'host:directory:' + s.host.grants.folderEpoch(plugin) + ':';
  const original = prefix + s.ws.id;
  assert.equal((await result(store('readonly').get(original))).id, first.id);
  s.grant(grant, false);
  s.grant(grant, true);
  const second = await s.request();
  for (let i = 0; i < 80; i++) {
    if (!(await result(store('readonly').get(original)))) break;
    await delay(10);
  }
  assert.equal(await result(store('readonly').get(original)), undefined);
  assert.equal(await result(store('readonly').get(key)), 'untouched');
  assert.equal((await s.current()).id, second.id);
});

test('cancelling an unresolved native picker allows retry and drops its late selection', async t => {
  const s = await setup(t);
  const initial = globalThis.showDirectoryPicker;
  const pending = Promise.withResolvers();
  globalThis.showDirectoryPicker = () => pending.promise;
  const stop = new AbortController();
  const first = s.request({ signal: stop.signal });
  stop.abort();
  await assert.rejects(first);
  globalThis.showDirectoryPicker = initial;
  const saved = await s.request();
  pending.resolve(s.directory);
  await delay(5);
  assert.equal(s.reviews.length, 1);
  assert.equal((await s.current()).id, saved.id);
});

test('a stalled operating system picker times out and cannot replace a later selection', async t => {
  const s = await setup(t);
  const initial = globalThis.showDirectoryPicker;
  const pending = Promise.withResolvers();
  globalThis.showDirectoryPicker = () => pending.promise;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = s.request();
  t.mock.timers.tick(120000);
  await assert.rejects(first, { code: 'timeout' });
  t.mock.timers.reset();
  globalThis.showDirectoryPicker = initial;
  const saved = await s.request();
  pending.resolve(s.directory);
  await delay(5);
  assert.equal(s.reviews.length, 1);
  assert.equal((await s.current()).id, saved.id);
});
