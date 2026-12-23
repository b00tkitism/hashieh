import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const window = new Window();
const notices = () => [...window.document.querySelectorAll('.ext-toast')];
// Every message is its own key.
const I18n = new Proxy({}, { get: (_, key) => () => key });
const page = () =>
  loadModule(
    './local-records.ts',
    {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      MutationObserver: window.MutationObserver,
      getComputedStyle: window.getComputedStyle.bind(window),
    },
    { '@affine/i18n': { I18n } }
  );
const main = await page();
const wait = () => new Promise(resolve => setTimeout(resolve, 20));
const until = async ready => {
  for (let turn = 0; !ready() && turn < 200; turn++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(ready());
};
const text = object => JSON.parse(JSON.stringify(object));
const full = () => new DOMException('Full', 'QuotaExceededError');
const pairs = async store =>
  (await store.entries()).map(({ key, value }) => [key, value]);

const workspace = (key, flavour = 'local') => ({
  id: key,
  flavour,
  rootYDoc: new Y.Doc(),
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
});

/** Start the plugin in a new page, or in another one with the same storage. */
async function setup(
  t,
  ws,
  { module = main, account, storage = memory(), entry = {}, stop = [] } = {}
) {
  const host = createHost({ storage }, module.Host);
  host.account = account ?? 'local';
  host.binding.set(ws);
  await host.load([
    {
      ...fixture(
        id,
        { capabilities: ['storage'] },
        {
          activate: ctx => ctx,
          deactivate: () => stop.forEach(run => run()),
        }
      ),
      ...entry,
    },
  ]);
  await host.start();
  t.after(() => host.binding.set());
  const ctx = await host.activate(id);
  return { host, ctx, local: ctx.storage.local, ws };
}

/** Let writes of matching records fail as they do when storage is full. */
function failWrites(t, matches = () => true) {
  const { put } = IDBObjectStore.prototype;
  return t.mock.method(IDBObjectStore.prototype, 'put', function (...args) {
    if (matches(...args)) {
      throw full();
    }
    return put.apply(this, args);
  });
}

const dismiss = () =>
  notices().forEach(notice => notice.lastElementChild.click());
afterEach(dismiss);

test('a commit that reached the disk never rejects', async t => {
  const { ctx, host, local } = await setup(t, workspace('durable'));
  const store = await local.open('notes');
  let finish;
  const { transaction } = IDBDatabase.prototype;
  t.mock.method(IDBDatabase.prototype, 'transaction', function (...args) {
    const tx = transaction.apply(this, args);
    if (args[1] === 'readwrite') {
      tx.addEventListener('complete', () => finish());
    }
    return tx;
  });
  // The session ends just as the data arrives on the disk.
  finish = () => host.binding.set();
  const [revision] = await store.commit([{ key: 'one', value: 'saved' }]);
  assert.equal(typeof revision, 'string');
  // A chat tool of the plugin starts then. Until it ends, storage is closed.
  let tool;
  finish = () => {};
  host.binding.set(workspace('durable'));
  const during = await ctx.storage.local.open('notes');
  finish = () => {
    tool = t.mock.method(host.ai, 'isRunning', () => true);
  };
  await during.commit([{ key: 'two', value: 'saved' }]);
  finish = () => {};
  await assert.rejects(during.get('two'), { code: 'permission_denied' });
  tool.mock.restore();
  host.binding.set(workspace('durable'));
  const again = await ctx.storage.local.open('notes');
  assert.deepEqual(await again.get('one'), { revision, value: 'saved' });
});

test('an update can be rolled back and repeated without losing edits', async t => {
  // Another release always starts with a new page.
  const start = async () => (await setup(t, workspace('rollback'))).local;
  const seen = [];
  const v1 = async () => (await start()).open('notes');
  const v2 = async () =>
    (await start()).open('notes', {
      version: 2,
      migrate(key, value, from) {
        seen.push([key, from]);
        return { text: value };
      },
    });
  await (
    await v1()
  ).commit([
    { key: 'edited', value: 'a' },
    { key: 'gone', value: 'b' },
    { key: 'same', value: 'c' },
  ]);
  const second = await v2();
  await second.commit([
    { key: 'same', value: { text: 'c', color: 'red' } },
    { key: 'made', value: { text: 'new' } },
  ]);
  // The user rolls back. The older release reads what it wrote.
  const first = await v1();
  assert.deepEqual(await pairs(first), [
    ['edited', 'a'],
    ['gone', 'b'],
    ['same', 'c'],
  ]);
  await assert.rejects(second.get('same'), { code: 'version' });
  await first.commit([
    { key: 'edited', value: 'a2' },
    { key: 'gone', delete: true },
    { key: 'added', value: 'd' },
  ]);
  seen.length = 0;
  const repeated = await v2();
  // Only what changed since is converted. The rest is as v2 left it.
  assert.deepEqual(seen, [
    ['added', 1],
    ['edited', 1],
  ]);
  assert.deepEqual(await pairs(repeated), [
    ['added', { text: 'd' }],
    ['edited', { text: 'a2' }],
    ['made', { text: 'new' }],
    ['same', { text: 'c', color: 'red' }],
  ]);
  assert.deepEqual(await pairs(await v1()), [
    ['added', 'd'],
    ['edited', 'a2'],
    ['same', 'c'],
  ]);
});

test('a release that the user replaced cannot convert the data back', async t => {
  const storage = memory();
  const entry = { savedApproval: 'one' };
  storage.setItem(`enabled:${id}`, 'one');
  const old = await setup(t, workspace('stale'), { storage, entry });
  await old.local.open('notes');
  storage.setItem(`enabled:${id}`, 'two');
  const current = await setup(t, workspace('stale'), {
    storage,
    entry: { savedApproval: 'two' },
  });
  const options = { version: 2, migrate: (_, value) => value };
  await current.local.open('notes', options);
  await assert.rejects(old.local.open('notes'), { code: 'version' });
  await current.local.open('notes', options);
});

test('originals of a migration are deleted after a month', async t => {
  const { local } = await setup(t, workspace('expiry'));
  const options = { version: 2, migrate: (_, value) => value };
  await (await local.open('notes')).commit([{ key: 'one', value: 1 }]);
  await local.open('notes', options);
  const { now } = Date;
  t.mock.method(Date, 'now', () => now() + 31 * 24 * 60 * 60_000);
  await local.open('notes', options);
  const older = await setup(t, workspace('expiry'));
  await assert.rejects(older.local.open('notes'), { code: 'version' });
});

test('saving writes the new value and an index, not earlier versions', async t => {
  const { local } = await setup(t, workspace('history'));
  const store = await local.open('drawings', { history: 20 });
  const value = n => `${n}`.padEnd(1000, '.');
  for (let n = 0; n < 25; n++) {
    await store.commit([{ key: 'scene', value: value(n) }]);
  }
  const { put } = IDBObjectStore.prototype;
  const written = [];
  t.mock.method(IDBObjectStore.prototype, 'put', function (saved, key) {
    written.push(JSON.stringify(saved).length);
    return put.call(this, saved, key);
  });
  await store.commit([{ key: 'scene', value: value(25) }]);
  assert.equal(written.length, 2);
  assert.ok(Math.max(...written) < 1100, String(written));
  const history = await store.history('scene');
  assert.equal(history.length, 20);
  assert.equal(history[0].value, value(24));
  assert.equal(history.at(-1).value, value(5));
  assert.equal((await store.get('scene')).value, value(25));
  // A writer or handle that does not mention history keeps it.
  const plain = await local.open('drawings');
  await plain.commit([{ key: 'scene', value: 'next' }]);
  assert.equal((await plain.history('scene')).length, 20);
  await plain.commit([{ key: 'scene', delete: true }]);
  assert.deepEqual(await plain.history('scene'), []);
  assert.deepEqual(await plain.keys(), []);
});

test('history that an older host stored stays readable', async t => {
  const { local } = await setup(t, workspace('inline'));
  await local.open('drawings');
  await main.transact(main.database('local', id), 'readwrite', async store => {
    store.put(
      {
        revision: 'b',
        value: 'second',
        history: [{ revision: 'a', value: 'first' }],
      },
      ['inline', 'drawings', 'scene']
    );
  });
  const store = await local.open('drawings', { history: 5 });
  assert.equal((await store.history('scene'))[0].value, 'first');
  await store.commit([{ key: 'scene', expected: 'b', value: 'third' }]);
  assert.deepEqual(
    (await store.history('scene')).map(({ value }) => value),
    ['second', 'first']
  );
});

test('entries reads one consistent page of records', async t => {
  const { local } = await setup(t, workspace('entries'));
  const store = await local.open('notes');
  const keys = ['a', 'meta:1', 'meta:2', 'meta:3', 'meta\uffff', 'z'];
  await store.commit(keys.map(key => ({ key, value: key })));
  const read = async options =>
    (await store.entries(options)).map(({ key }) => key);
  assert.deepEqual(await read(), [...keys].sort());
  const { transaction } = IDBDatabase.prototype;
  const opened = t.mock.method(
    IDBDatabase.prototype,
    'transaction',
    function (...args) {
      return transaction.apply(this, args);
    }
  );
  assert.deepEqual(await read({ prefix: 'meta:' }), keys.slice(1, 4));
  assert.equal(opened.mock.callCount(), 1);
  assert.deepEqual(await read({ prefix: 'meta:', after: 'meta:1', limit: 1 }), [
    'meta:2',
  ]);
  // IndexedDB itself refuses a count that does not fit in 32 bits.
  for (const limit of [2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(await read({ limit }), [...keys].sort());
    assert.deepEqual(await read({ prefix: 'meta:', limit }), keys.slice(1, 4));
  }
  assert.deepEqual(await read({ prefix: 'meta:', after: 'z' }), []);
  assert.deepEqual(await read({ prefix: 'meta\uffff' }), ['meta\uffff']);
  assert.deepEqual(await read({ keys: ['z', 'missing', 'a'] }), ['z', 'a']);
  for (const options of [
    { limit: 0 },
    { limit: 1.5 },
    { keys: ['a'], limit: 1 },
    { prefix: 1 },
    { keys: [1] },
  ]) {
    await assert.rejects(store.entries(options), { code: 'invalid' });
  }
});

test('collections can be listed and dropped', async t => {
  const { local, host } = await setup(t, workspace('names'));
  await local.open('b', { version: 3 });
  const notes = await local.open('a', { history: 2 });
  await notes.commit([{ key: 'one', value: 1 }]);
  await notes.commit([{ key: 'one', value: 2 }]);
  const writer = local.writer('c', () => undefined);
  await writer.commit([{ key: 'x', value: 1 }]);
  assert.deepEqual(await local.collections(), [
    { name: 'a', version: 1 },
    { name: 'b', version: 3 },
    { name: 'c', version: 1 },
  ]);
  await local.drop('a');
  await local.drop('a');
  assert.deepEqual(
    (await local.collections()).map(({ name }) => name),
    ['b', 'c']
  );
  await assert.rejects(notes.get('one'), { code: 'closed' });
  await assert.rejects(notes.commit([{ key: 'one', value: 1 }]), {
    code: 'closed',
  });
  const stored = await main.transact(
    main.database('local', id),
    'readonly',
    store =>
      main.read(
        store.getAllKeys(
          IDBKeyRange.bound(['names', 'a'], ['names', 'a', [[[]]]])
        )
      )
  );
  assert.deepEqual(stored.value, []);
  assert.deepEqual(await (await local.open('a')).keys(), []);
  await assert.rejects(local.drop(''), { code: 'invalid' });
  writer.dispose();
  // Another workspace has its own collections.
  host.binding.set(workspace('names-2'));
  assert.deepEqual(await local.collections(), []);
});

test('handles hear about changes from every window', async t => {
  const first = await setup(t, workspace('events'));
  const second = await setup(t, workspace('events'), { module: await page() });
  const elsewhere = await setup(t, workspace('events-2'));
  const heard = [];
  const listen = async ({ local }, name, collection = 'notes') => {
    const store = await local.open(collection);
    return {
      store,
      stop: store.onDidChange(event => heard.push([name, text(event)])),
    };
  };
  const a = await listen(first, 'first');
  const b = await listen(second, 'second');
  await listen(elsewhere, 'elsewhere');
  await listen(first, 'other', 'other');
  await a.store.commit([
    { key: 'x', value: 1 },
    { key: 'y', delete: true },
  ]);
  const keys = ['x', 'y'];
  await until(() => heard.length === 2);
  assert.deepEqual(heard, [
    ['first', { keys, local: true }],
    ['second', { keys, local: false }],
  ]);
  heard.length = 0;
  // A failed commit is no change.
  await assert.rejects(
    b.store.commit([{ key: 'x', expected: null, value: 2 }]),
    {
      code: 'conflict',
    }
  );
  b.stop.dispose();
  second.host.binding.set();
  await second.host.binding.set(workspace('events'));
  const writer = first.local.writer('notes', () => [{ key: 'z', value: 1 }]);
  await writer.close();
  first.host.binding.set();
  await wait();
  assert.deepEqual(heard, [['first', { keys: ['z'], local: true }]]);
});

test('persistent storage is requested once and may be missing', async t => {
  const { local } = await setup(t, workspace('persist'));
  const original = Object.getOwnPropertyDescriptor(navigator, 'storage');
  t.after(() => {
    if (original) {
      Object.defineProperty(navigator, 'storage', original);
    } else {
      delete navigator.storage;
    }
  });
  const use = storage =>
    Object.defineProperty(navigator, 'storage', {
      value: storage,
      configurable: true,
    });
  use(undefined);
  assert.equal(await local.persist(), false);
  assert.equal(await local.persisted(), false);
  assert.deepEqual(await local.estimate(), {
    usage: undefined,
    quota: undefined,
  });
  let granted = false;
  const persist = t.mock.fn(async () => (granted = true));
  use({ persist, persisted: async () => granted });
  assert.equal(await local.persisted(), false);
  assert.equal(await local.persist(), true);
  assert.equal(await local.persist(), true);
  assert.equal(persist.mock.callCount(), 1);
});

test('a writer keeps the format and history of its collection', async t => {
  const { local } = await setup(t, workspace('writer-version'));
  await (await local.open('notes')).commit([{ key: 'one', value: 'a' }]);
  const options = {
    version: 2,
    history: 3,
    migrate: (_, value) => ({ text: value }),
  };
  const writer = local.writer('notes', () => undefined, options);
  await writer.commit([{ key: 'one', value: { text: 'b' } }]);
  await writer.commit([{ key: 'one', value: { text: 'c' } }]);
  await writer.close();
  const store = await local.open('notes', options);
  assert.deepEqual(
    (await store.history('one')).map(({ value }) => value),
    [{ text: 'b' }, { text: 'a' }]
  );
  // Without options a writer cannot damage a newer format.
  const old = local.writer('notes', () => undefined);
  await assert.rejects(old.commit([{ key: 'one', value: 1 }]), {
    code: 'version',
  });
});

test('hiding and restoring the page saves each change once', async t => {
  const { local } = await setup(t, workspace('pages'));
  const store = await local.open('notes');
  let dirty;
  const capture = t.mock.fn(() => {
    const changes = dirty && [{ key: 'draft', value: dirty }];
    dirty = undefined;
    return changes;
  });
  const writer = local.writer('notes', capture);
  dirty = 'one';
  window.dispatchEvent(new window.Event('pagehide'));
  await main.flushWriters();
  const saved = await store.get('draft');
  assert.equal(saved.value, 'one');
  // The browser restores the page from its cache. The writer still works.
  await writer.commit([{ key: 'other', value: 1 }]);
  dirty = 'two';
  Object.defineProperty(window.document, 'hidden', {
    value: true,
    configurable: true,
  });
  window.document.dispatchEvent(new window.Event('visibilitychange'));
  delete window.document.hidden;
  await main.flushWriters();
  assert.equal((await store.get('draft')).value, 'two');
  await writer.close();
  assert.equal((await store.get('draft')).value, 'two');
  const calls = capture.mock.callCount();
  await main.flushWriters();
  assert.equal(capture.mock.callCount(), calls);
  await assert.rejects(writer.commit([]), { code: 'closed' });
});

const journals = async name => {
  const { value } = await main.transact(
    main.database('local', id),
    'readonly',
    store => main.read(store.getAllKeys())
  );
  return value.filter(
    ([ws, , key]) => ws === name && key?.[0]?.[0] === 'journal'
  );
};

for (const event of ['beforeunload', 'pagehide']) {
  test(`a batch survives a page that ends in ${event}`, async t => {
    const name = `ends-${event}`;
    const ending = await page();
    const { local } = await setup(t, workspace(name), { module: ending });
    const store = await local.open('notes', { history: 2 });
    await store.commit([{ key: 'draft', value: 'old' }]);
    let draft = [{ key: 'draft', value: new Uint8Array([1, 2]).buffer }];
    const writer = local.writer('notes', () => {
      const batch = draft;
      draft = undefined;
      return batch;
    });
    await wait();
    // The plugin's own save has not finished either.
    const stuck = t.mock.method(IDBFactory.prototype, 'open', () => ({}));
    writer.commit([{ key: 'early', value: 'committed' }]);
    window.dispatchEvent(new window.Event(event));
    await wait();
    stuck.mock.restore();
    assert.equal((await journals(name)).length, 2);
    const next = await setup(t, workspace(name));
    const saved = await next.local.open('notes');
    assert.deepEqual(
      [...new Uint8Array((await saved.get('draft')).value)],
      [1, 2]
    );
    assert.equal((await saved.get('early')).value, 'committed');
    assert.equal((await saved.history('draft'))[0].value, 'old');
    assert.deepEqual(await journals(name), []);
  });
}

test('a page that goes on after storing a journal saves the batch once', async t => {
  const { local } = await setup(t, workspace('once'));
  const store = await local.open('notes', { history: 5 });
  let draft = 'one';
  local.writer('notes', () => {
    const value = draft;
    draft = undefined;
    return value && [{ key: 'draft', value }];
  });
  await wait();
  window.dispatchEvent(new window.Event('beforeunload'));
  window.dispatchEvent(new window.Event('pagehide'));
  await main.flushWriters();
  await wait();
  assert.equal((await store.get('draft')).value, 'one');
  assert.deepEqual(await store.history('draft'), []);
  assert.deepEqual(await journals('once'), []);
  draft = 'two';
  window.dispatchEvent(new window.Event('pagehide'));
  await store.commit([{ key: 'draft', value: 'three' }]);
  await wait();
  assert.equal((await store.get('draft')).value, 'three');
  assert.deepEqual(
    (await store.history('draft')).map(({ value }) => value),
    ['two', 'one']
  );
});

test('a journal of another format is converted or waits', async t => {
  const name = 'journal-format';
  const old = await setup(t, workspace(name), { module: await page() });
  await old.local.open('notes');
  old.local.writer('notes', () => [{ key: 'draft', value: 'text' }]);
  await wait();
  const stuck = t.mock.method(IDBFactory.prototype, 'open', () => ({}));
  window.dispatchEvent(new window.Event('pagehide'));
  await wait();
  stuck.mock.restore();
  const next = (await setup(t, workspace(name))).local;
  const store = await next.open('notes', {
    version: 2,
    migrate: (_, value, from) => ({ value, from }),
  });
  assert.deepEqual((await store.get('draft')).value, {
    value: 'text',
    from: 1,
  });
  assert.deepEqual(await journals(name), []);
});

test('a journal that conflicts with newer data is offered to the user', async t => {
  const name = 'journal-conflict';
  const old = await setup(t, workspace(name), { module: await page() });
  await old.local.open('notes');
  old.local.writer('notes', () => [
    { key: 'draft', expected: null, value: 'mine' },
  ]);
  await wait();
  const stuck = t.mock.method(IDBFactory.prototype, 'open', () => ({}));
  window.dispatchEvent(new window.Event('pagehide'));
  await wait();
  stuck.mock.restore();
  await main.transact(
    main.database('local', id),
    'readwrite',
    async records => {
      records.put({ revision: 'r', value: 'theirs', history: [] }, [
        name,
        'notes',
        'draft',
      ]);
    }
  );
  const { local, host } = await setup(t, workspace(name));
  const store = await local.open('notes');
  assert.equal((await store.get('draft')).value, 'theirs');
  assert.equal(host.unsavedWork.labels().length, 1);
  await store.commit([{ key: 'draft', delete: true }]);
  notices()[0].querySelector('.ext-toast-action').click();
  window.document.querySelector('dialog .ext-accept').click();
  await until(() => !host.unsavedWork.labels().length);
  assert.equal((await store.get('draft')).value, 'mine');
});

for (const how of ['close', 'disable', 'dispose', 'workspace']) {
  test(`a final batch that fails on ${how} is offered to the user`, async t => {
    const key = `lost-${how}`;
    const { local, host } = await setup(t, workspace(key));
    await local.open('notes');
    const error = t.mock.method(console, 'error', () => {});
    const writer = local.writer('notes', () => [
      { key: 'draft', value: { title: 'Mine' } },
    ]);
    const writes = failWrites(t);
    if (how === 'close') {
      await assert.rejects(writer.close(), { code: 'quota' });
    } else if (how === 'dispose') {
      writer.dispose();
    } else if (how === 'disable') {
      await host.enable(id, false);
    } else {
      host.binding.set();
    }
    await until(() => notices().length);
    assert.equal(error.mock.callCount(), 1);
    assert.equal(notices().length, 1);
    assert.equal(host.unsavedWork.labels().length, 1);
    writes.mock.restore();
    notices()[0].querySelector('.ext-toast-action').click();
    const panel = window.document.querySelector('dialog');
    panel.querySelector('.ext-accept').click();
    await until(() => !host.unsavedWork.labels().length);
    assert.equal(window.document.querySelector('dialog'), null);
    const { value } = await main.transact(
      main.database('local', id),
      'readonly',
      store => main.read(store.get([key, 'notes', 'draft']))
    );
    assert.deepEqual(value.value, { title: 'Mine' });
  });
}

test('closing the choices of a failed batch decides nothing', async t => {
  const { local, host } = await setup(t, workspace('undecided'));
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  failWrites(t);
  const writer = local.writer('notes', () => [{ key: 'draft', value: 1 }]);
  await assert.rejects(writer.close());
  notices()[0].querySelector('.ext-toast-action').click();
  await wait();
  const [discard] = window.document
    .querySelector('dialog')
    .querySelectorAll('.ext-footer button');
  // A retry that fails explains itself and keeps the choices open.
  window.document.querySelector('dialog .ext-accept').click();
  const status = window.document.querySelector('dialog [role=status]');
  await until(() => status.textContent);
  assert.ok(discard.isConnected);
  window.document.querySelector('dialog .ext-close').click();
  await until(() => notices().length === 1);
  assert.equal(host.unsavedWork.labels().length, 1);
  notices()[0].querySelector('.ext-toast-action').click();
  window.document.querySelector('dialog .ext-footer button').click();
  await until(() => !host.unsavedWork.labels().length);
  await wait();
  assert.equal(notices().length, 0);
});

test('only a file that is known to be stored replaces a failed batch', async t => {
  const { local, host } = await setup(t, workspace('exported'));
  let save;
  host.options.nativeSave = blob => save(blob);
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  failWrites(t);
  const writer = local.writer('notes', () => [{ key: 'draft', value: 1 }]);
  await assert.rejects(writer.close());
  notices()[0].querySelector('.ext-toast-action').click();
  const panel = window.document.querySelector('dialog');
  const [, file] = panel.querySelectorAll('.ext-footer button');
  for (const [outcome, status] of [
    // The user copied or shared the file instead, or nobody can tell.
    [async () => undefined, ''],
    [async () => ({ saved: false }), ''],
    [() => Promise.reject(new Error('Disk full')), 'Disk full'],
  ]) {
    save = outcome;
    file.click();
    assert.equal(file.disabled, true);
    await until(() => !file.disabled);
    assert.equal(panel.querySelector('[role=status]').textContent, status);
    assert.equal(host.unsavedWork.labels().length, 1);
  }
  let saved;
  save = async blob => {
    saved = blob;
    return { saved: true };
  };
  file.click();
  await until(() => !host.unsavedWork.labels().length);
  assert.deepEqual(JSON.parse(await saved.text()).changes, [
    { key: 'draft', value: 1 },
  ]);
});

for (const failsAfter of [false, true]) {
  const when = failsAfter ? 'just after' : 'before';
  test(`a batch that fails ${when} the user saved a file is kept`, async t => {
    const key = `exported-${failsAfter}`;
    const { local, host } = await setup(t, workspace(key));
    const store = await local.open('notes');
    t.mock.method(console, 'error', () => {});
    let answer;
    let file;
    host.options.nativeSave = blob => {
      file = blob;
      return new Promise(resolve => (answer = resolve));
    };
    const writes = failWrites(t);
    const pending = [{ key: 'one', value: 'first' }];
    const writer = local.writer('notes', () => pending.splice(0));
    await main.flushWriters();
    const exported = async () => JSON.parse(await file.text()).changes;
    const save = () => {
      if (!window.document.querySelector('dialog')) {
        notices()[0].querySelector('.ext-toast-action').click();
      }
      const panel = window.document.querySelector('dialog');
      panel.querySelectorAll('.ext-footer button')[1].click();
      return panel.querySelector('[role=status]');
    };
    const status = save();
    await until(() => answer);
    // The save dialog of a phone hides the page, so the host asks for more.
    pending.push({ key: 'two', value: 'second' });
    const flushed = main.flushWriters();
    if (!failsAfter) {
      await flushed;
    }
    answer({ saved: true });
    await flushed;
    await wait();
    assert.deepEqual(await exported(), [{ key: 'one', value: 'first' }]);
    assert.equal(host.unsavedWork.labels().length, 1);
    if (!failsAfter) {
      assert.equal(status.textContent, 'com.affine.plugins.unsaved.newer');
    }
    // Another file has everything, and then nothing is left to lose.
    answer = undefined;
    save();
    await until(() => answer);
    answer({ saved: true });
    await until(() => !host.unsavedWork.labels().length);
    assert.deepEqual(await exported(), [
      { key: 'one', value: 'first' },
      { key: 'two', value: 'second' },
    ]);
    writes.mock.restore();
    await writer.close();
    assert.deepEqual(await pairs(store), []);
  });
}

test('discarding after a download warns once about changes it lacks', async t => {
  const { local, host } = await setup(t, workspace('downloaded'));
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  // Nobody can tell whether the file was stored.
  const nativeSave = t.mock.fn(async () => undefined);
  host.options.nativeSave = nativeSave;
  failWrites(t);
  const pending = [{ key: 'one', value: 'first' }];
  local.writer('notes', () => pending.splice(0));
  await main.flushWriters();
  notices()[0].querySelector('.ext-toast-action').click();
  const panel = window.document.querySelector('dialog');
  const [discard, file] = panel.querySelectorAll('.ext-footer button');
  const status = panel.querySelector('[role=status]');
  file.click();
  await until(() => nativeSave.mock.callCount() && !file.disabled);
  pending.push({ key: 'one', value: 'newer' });
  await main.flushWriters();
  discard.click();
  await until(() => !discard.disabled);
  assert.equal(host.unsavedWork.labels().length, 1);
  assert.equal(status.textContent, 'com.affine.plugins.unsaved.newer');
  discard.click();
  await until(() => !host.unsavedWork.labels().length);
});

test('a dismissed failure is tried again with the next flush', async t => {
  const { local, host } = await setup(t, workspace('dismissed'));
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  const writes = failWrites(t);
  const writer = local.writer('notes', () => [{ key: 'draft', value: 1 }]);
  await assert.rejects(writer.close());
  assert.equal(main.hasWriters(), true);
  dismiss();
  assert.equal(host.unsavedWork.labels().length, 1);
  writes.mock.restore();
  await main.flushWriters();
  assert.equal(host.unsavedWork.labels().length, 0);
  assert.equal(main.hasWriters(), false);
  const store = await local.open('notes');
  assert.equal((await store.get('draft')).value, 1);
});

test('a later batch replaces one that failed', async t => {
  const { local, host } = await setup(t, workspace('recovered'));
  const store = await local.open('notes');
  t.mock.method(console, 'error', () => {});
  let next = 'one';
  const writer = local.writer('notes', () => {
    const value = next;
    next = undefined;
    return value ? [{ key: 'draft', value }] : [];
  });
  const writes = failWrites(t);
  await main.flushWriters();
  assert.equal(host.unsavedWork.labels().length, 1);
  writes.mock.restore();
  // The plugin handed the batch over, so the host saves it on the next flush.
  await main.flushWriters();
  assert.equal((await store.get('draft')).value, 'one');
  assert.equal(host.unsavedWork.labels().length, 0);
  assert.equal(notices().length, 0);
  await writer.close();
});

test('removing a plugin does not ask about its last batch', async t => {
  const { local, host } = await setup(t, workspace('removed'));
  await local.open('notes');
  local.writer('notes', () => [{ key: 'draft', value: 1 }]);
  await host.removeCatalogPlugin(id);
  await wait();
  assert.equal(notices().length, 0);
});

test('plugin data follows a workspace to the cloud', async t => {
  const old = await setup(t, workspace('move-old'));
  const other = await setup(t, workspace('move-old'), { module: await page() });
  const store = await old.local.open('drafts', { version: 2, history: 2 });
  await store.commit([{ key: 'one', value: 'first' }]);
  await store.commit([{ key: 'one', value: 'second' }]);
  // Data of a disabled plugin moves as well.
  await main.transact(
    main.database('local', 'org.example.disabled'),
    'readwrite',
    async records => {
      records.put(1, ['move-old', 'notes']);
      records.put({ revision: 'r', value: 'kept', history: [] }, [
        'move-old',
        'notes',
        'one',
      ]);
    }
  );
  let journal = [{ key: 'pending', value: 'journal' }];
  const writer = old.local.writer(
    'drafts',
    () => {
      const batch = journal;
      journal = undefined;
      return batch;
    },
    { version: 2 }
  );
  assert.equal(
    await main.copyPluginData('move-old', 'move-new', 'alice'),
    true
  );
  // The old session continues in the new place until it closes.
  await writer.commit([{ key: 'late', value: 'after' }]);
  await wait();
  const theirs = await other.local.open('drafts', { version: 2 });
  assert.equal((await theirs.get('late')).value, 'after');
  await main.deletePluginData('move-old');
  journal = [{ key: 'last', value: 'closing' }];
  await writer.close();
  const cloud = await setup(t, workspace('move-new', 'cloud'), {
    account: 'alice',
  });
  const moved = await cloud.local.open('drafts', { version: 2 });
  assert.deepEqual(await pairs(moved), [
    ['last', 'closing'],
    ['late', 'after'],
    ['one', 'second'],
    ['pending', 'journal'],
  ]);
  assert.equal((await moved.history('one'))[0].value, 'first');
  const keys = async (account, plugin) =>
    (
      await main.transact(main.database(account, plugin), 'readonly', records =>
        main.read(records.getAllKeys())
      )
    ).value.filter(([ws]) => ws.startsWith('move-'));
  assert.deepEqual(await keys('local', id), []);
  assert.equal((await keys('alice', 'org.example.disabled')).length, 2);
});

test('a copy that fails keeps the old data and can be repeated', async t => {
  const old = await setup(t, workspace('retry-old'));
  const store = await old.local.open('drafts');
  await store.commit([
    { key: 'one', value: 1 },
    { key: 'two', value: 2 },
  ]);
  const error = t.mock.method(console, 'error', () => {});
  const writes = failWrites(t, (_, key) => key[0] === 'retry-new');
  assert.equal(
    await main.copyPluginData('retry-old', 'retry-new', 'alice'),
    false
  );
  assert.equal(error.mock.callCount(), 1);
  assert.equal(notices().length, 1);
  writes.mock.restore();
  // The session goes on where it was.
  await store.commit([{ key: 'two', value: 3 }]);
  assert.equal((await store.get('two')).value, 3);
  // The account already has a value of its own.
  const cloud = await setup(t, workspace('retry-new', 'cloud'), {
    account: 'alice',
  });
  const own = await cloud.local.open('drafts');
  await own.commit([{ key: 'one', value: 'own' }]);
  assert.equal(
    await main.copyPluginData('retry-old', 'retry-new', 'alice'),
    true
  );
  assert.deepEqual(await pairs(await cloud.local.open('drafts')), [
    ['one', 'own'],
    ['two', 3],
  ]);
});

test('deleting a workspace deletes its plugin data and stops late writes', async t => {
  const { local, host } = await setup(t, workspace('deleted'));
  const store = await local.open('notes');
  await store.commit([{ key: 'one', value: 1 }]);
  local.writer('notes', () => [{ key: 'late', value: 1 }]);
  await main.deletePluginData('deleted');
  await assert.rejects(store.commit([{ key: 'one', value: 1 }]), {
    code: 'closed',
  });
  host.binding.set();
  await wait();
  assert.equal(notices().length, 0);
  const { value } = await main.transact(
    main.database('local', id),
    'readonly',
    records => main.read(records.getAllKeys())
  );
  assert.deepEqual(
    value.filter(([ws]) => ws === 'deleted'),
    []
  );
});

test('device values and settings report changes from another window', async t => {
  const saved = new Map();
  const localStorage = {
    get length() {
      return saved.size;
    },
    key: index => [...saved.keys()][index] ?? null,
    getItem: key => saved.get(key) ?? null,
    setItem: (key, text) => saved.set(key, text),
    removeItem: key => saved.delete(key),
  };
  const { accountStorage } = await loadModule('../src/startup.ts', {
    localStorage,
    window,
  });
  const storage = accountStorage();
  storage.setAccount('alice');
  const { ctx } = await setup(t, workspace('device'), { storage });
  const heard = [];
  const stop = ctx.storage.device.onDidChange(keys => heard.push(keys));
  ctx.settings.onDidChange('theme', value => heard.push(value));
  const send = (account, previous, next) => {
    const key = `extensions:${account}:plugin:${id}:device`;
    const event = new window.Event('storage');
    Object.assign(event, {
      storageArea: localStorage,
      key,
      oldValue: previous && JSON.stringify(previous),
      newValue: next && JSON.stringify(next),
    });
    if (next) {
      localStorage.setItem(key, JSON.stringify(next));
    }
    window.dispatchEvent(event);
  };
  const first = { 'data:pin': 1, 'data:same': 1 };
  const next = { 'data:same': 1, settings: { theme: 'dark' } };
  send('alice', null, first);
  assert.equal(ctx.storage.device.get('pin'), 1);
  send('bob', null, { 'data:other': 1 });
  send('alice', first, next);
  // The plugin was removed in that window.
  send('alice', next, null);
  stop.dispose();
  send('alice', next, first);
  assert.deepEqual(heard, [['pin', 'same'], 'dark', ['pin'], undefined]);
});
