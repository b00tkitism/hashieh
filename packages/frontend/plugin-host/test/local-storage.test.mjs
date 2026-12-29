import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';
import { until } from './until.mjs';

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

/** Requests to open a database, and transactions, that go on. */
const atWork = new Set();
for (const [{ prototype }, method, ends] of [
  [IDBFactory, 'open', ['success', 'error', 'blocked']],
  [IDBDatabase, 'transaction', ['complete', 'abort']],
]) {
  const run = prototype[method];
  prototype[method] = function (...args) {
    const work = run.apply(this, args);
    atWork.add(work);
    ends.forEach(end => work.addEventListener(end, () => atWork.delete(work)));
    return work;
  };
}
/** Until the databases have nothing more to do, however long that takes. */
const wait = async () => {
  await new Promise(resolve => setTimeout(resolve, 20));
  for (let calm = 0; calm < 10; calm = atWork.size ? 0 : calm + 1) {
    await new Promise(resolve => setImmediate(resolve));
  }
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

test('a published note cannot reopen or drop private collections with the same workspace ID', async t => {
  const member = workspace('published-collections', 'affine-cloud');
  const { host, local } = await setup(t, member, { account: 'reader' });
  const store = await local.open('notes');
  await store.commit([{ key: 'one', value: 'private' }]);
  host.binding.set(
    {
      ...workspace(member.id, member.flavour),
      openOptions: { isSharedMode: true },
    },
    'shared',
    true
  );
  const denied = { code: 'permission_denied' };
  await assert.rejects(store.get('one'), { name: 'AbortError' });
  await assert.rejects(local.open('notes'), denied);
  await assert.rejects(local.collections(), denied);
  await assert.rejects(local.drop('notes'), denied);
  assert.throws(() => local.writer('notes', () => []), denied);
  host.binding.set(member);
  assert.deepEqual(await pairs(await local.open('notes')), [
    ['one', 'private'],
  ]);
});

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

for (const again of [false, true]) {
  const steps = again ? 'two rollbacks' : 'a rollback';
  test(`a release that follows ${steps} keeps newer edits`, async t => {
    const name = `steps-${again}`;
    const open = async version => {
      const { local } = await setup(t, workspace(name));
      return local.open('notes', {
        version,
        migrate: (_, value, from) => `${value}<${from}`,
      });
    };
    const edit = async (version, ...keys) =>
      (await open(version)).commit(
        keys.map(key => ({ key, value: `${key}${version}` }))
      );
    await edit(1, 'a', 'b', 'c', 'd');
    await edit(3, 'a', 'b', 'c', 'made');
    await edit(1, 'b');
    // This release is older than the one that was rolled back.
    await edit(2, 'c', 'e');
    if (again) {
      await edit(1, 'd');
    }
    assert.deepEqual(await pairs(await open(3)), [
      ['a', 'a3'],
      ['b', 'b1<1<2'],
      ['c', 'c2<2'],
      ['d', 'd1<1'],
      ['e', 'e2<2'],
      ['made', 'made3'],
    ]);
  });
}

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
    const stored = await journals(name);
    assert.equal(new Set(stored.map(([, , [, at]]) => at)).size, 2);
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
  // The page stores it when it can, which takes longer on a busy machine.
  await until(async () => (await journals(name)).length);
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

/** Return each batch once, as `capture` must. */
const once = (...batches) => {
  return () => batches.shift();
};

/** End the page. `work` starts with it, and nothing of it can finish. */
async function endPage(t, work) {
  const stuck = t.mock.method(IDBFactory.prototype, 'open', () => ({}));
  work?.();
  window.dispatchEvent(new window.Event('pagehide'));
  await wait();
  stuck.mock.restore();
}

/** Open the collection when no page can still be ending. */
async function laterOpen(t, name) {
  const { now } = Date;
  t.mock.method(Date, 'now', () => now() + 120_000);
  const { local } = await setup(t, workspace(name), { module: await page() });
  await local.open('notes');
}

/** End the page as soon as its next regular write has a transaction. */
function endDuringWrite(t) {
  const { transaction } = IDBDatabase.prototype;
  const mock = t.mock.method(
    IDBDatabase.prototype,
    'transaction',
    function (...args) {
      const tx = transaction.apply(this, args);
      if (args[1] === 'readwrite') {
        mock.mock.restore();
        void endPage(t);
      }
      return tx;
    }
  );
}

test('a large journal consists of small records', async t => {
  const name = 'journal-size';
  const ending = await setup(t, workspace(name), { module: await page() });
  const scene = {
    text: 'Größe \ud83d\ude00\n'.repeat(20_000),
    list: [null, 1.5],
  };
  const image = new Uint8Array(200_001).map((_, index) => index % 251);
  const batch = [
    { key: 'scene', value: scene },
    { key: 'image', value: image.buffer },
    { key: 'old', delete: true },
    { key: 'empty', value: new ArrayBuffer(0) },
    { key: 'none', expected: null, value: null },
  ];
  ending.local.writer('notes', once(batch));
  await wait();
  const { put, add } = IDBObjectStore.prototype;
  const sizes = [];
  for (const [method, run] of Object.entries({ put, add })) {
    t.mock.method(IDBObjectStore.prototype, method, function (value, key) {
      sizes.push(value.byteLength ?? JSON.stringify(value).length);
      return run.call(this, value, key);
    });
  }
  await endPage(t);
  // Chromium stores records from 64 KiB only while the page still runs.
  assert.ok(sizes.length > 10);
  assert.ok(Math.max(...sizes) < 40_000, String(Math.max(...sizes)));
  const { local } = await setup(t, workspace(name));
  const store = await local.open('notes');
  assert.deepEqual((await store.get('scene')).value, scene);
  assert.deepEqual(new Uint8Array((await store.get('image')).value), image);
  assert.equal((await store.get('empty')).value.byteLength, 0);
  assert.equal((await store.get('none')).value, null);
  assert.deepEqual(await journals(name), []);
});

for (const expected of [undefined, null]) {
  const kind = expected === null ? 'expected' : 'unconditional';
  test(`a page that ends during its ${kind} write saves it once`, async t => {
    const name = `during-${kind}`;
    const ending = await setup(t, workspace(name), { module: await page() });
    const { local, host } = await setup(t, workspace(name));
    const other = await local.open('notes');
    const writer = ending.local.writer('notes', () => undefined);
    await writer.commit([{ key: 'before', value: 1 }]);
    await wait();
    endDuringWrite(t);
    await writer.commit([{ key: 'draft', expected, value: 'one' }]);
    await wait();
    // Another window goes on with the saved value.
    const { value, revision } = await other.get('draft');
    assert.equal(value, 'one');
    await other.commit([{ key: 'draft', expected: revision, value: 'two' }]);
    const next = await setup(t, workspace(name), { module: await page() });
    const store = await next.local.open('notes');
    assert.equal((await store.get('draft')).value, 'two');
    assert.deepEqual(host.unsavedWork.labels(), []);
    assert.deepEqual(next.host.unsavedWork.labels(), []);
    await laterOpen(t, name);
    assert.deepEqual(await journals(name), []);
  });
}

test('a write that a hidden page interrupts is repeated', async t => {
  const { local } = await setup(t, workspace('interrupted'));
  const store = await local.open('notes', { history: 5 });
  const writer = local.writer('notes', () => undefined);
  await writer.commit([{ key: 'draft', value: 'one' }]);
  await wait();
  const { get } = IDBObjectStore.prototype;
  const abort = t.mock.method(IDBTransaction.prototype, 'abort');
  const mock = t.mock.method(IDBObjectStore.prototype, 'get', function (key) {
    mock.mock.restore();
    window.dispatchEvent(new window.Event('pagehide'));
    return get.call(this, key);
  });
  const [revision] = await writer.commit([{ key: 'draft', value: 'two' }]);
  assert.equal(abort.mock.callCount(), 1);
  assert.deepEqual(await store.get('draft'), { revision, value: 'two' });
  assert.equal((await store.history('draft')).length, 1);
  assert.deepEqual(await journals('interrupted'), []);
});

test('a journal stays until its batch is saved', async t => {
  const name = 'journal-kept';
  const old = await setup(t, workspace(name), { module: await page() });
  const store = await old.local.open('notes');
  await store.commit([{ key: 'a', value: 'start' }]);
  const { revision: expected } = await store.get('a');
  old.local.writer(
    'notes',
    once(
      [
        { key: 'a', expected, value: 'one' },
        { key: 'b', value: 'one' },
      ],
      [{ key: 'a', expected, value: 'two' }]
    )
  );
  await wait();
  t.mock.method(console, 'error', () => {});
  const writes = failWrites(t, (_, key) => typeof key[2] === 'string');
  window.dispatchEvent(new window.Event('pagehide'));
  await until(() => old.host.unsavedWork.labels().length);
  assert.ok((await journals(name)).length);
  assert.equal((await store.get('a')).value, 'start');
  // The page was only hidden. It ends with a newer batch.
  await endPage(t);
  writes.mock.restore();
  const next = await setup(t, workspace(name));
  assert.deepEqual(await pairs(await next.local.open('notes')), [
    ['a', 'two'],
    ['b', 'one'],
  ]);
  assert.deepEqual(next.host.unsavedWork.labels(), []);
  assert.deepEqual(await journals(name), []);
});

for (const how of ['flush', 'discard']) {
  test(`a page that goes on can ${how} a batch that it stored`, async t => {
    const name = `journal-${how}`;
    const { local, host } = await setup(t, workspace(name));
    const store = await local.open('notes');
    local.writer('notes', once([{ key: 'draft', value: 'one' }]));
    await wait();
    t.mock.method(console, 'error', () => {});
    const writes = failWrites(t, (_, key) => typeof key[2] === 'string');
    window.dispatchEvent(new window.Event('pagehide'));
    await until(() => notices().length);
    writes.mock.restore();
    if (how === 'flush') {
      await main.flushWriters();
    } else {
      notices()[0].querySelector('.ext-toast-action').click();
      window.document.querySelector('dialog .ext-footer button').click();
    }
    await wait();
    assert.deepEqual(host.unsavedWork.labels(), []);
    assert.equal(notices().length, 0);
    const saved = how === 'flush' ? [['draft', 'one']] : [];
    assert.deepEqual(await pairs(store), saved);
    await laterOpen(t, name);
    assert.deepEqual(await journals(name), []);
    assert.deepEqual(await pairs(store), saved);
  });
}

test('a rejected commit is not saved from its journal', async t => {
  const name = 'journal-rejected';
  const { local } = await setup(t, workspace(name));
  const store = await local.open('notes');
  const writer = local.writer('notes', () => undefined);
  await wait();
  const writes = failWrites(t, (_, key) => key[2] === 'draft');
  const rejected = writer.commit([{ key: 'draft', value: 1 }]);
  const next = writer.commit([{ key: 'next', value: 1 }]);
  window.dispatchEvent(new window.Event('pagehide'));
  await assert.rejects(rejected, { code: 'quota' });
  writes.mock.restore();
  await next;
  await wait();
  await local.open('notes');
  assert.deepEqual(await pairs(store), [['next', 1]]);
});

test('closing a writer rejects if an earlier commit fails', async t => {
  const { local, host } = await setup(t, workspace('close-earlier'));
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  const writes = failWrites(t, (_, key) => key[2] === 'a');
  const writer = local.writer('notes', () => undefined);
  const commit = writer.commit([{ key: 'a', value: 1 }]);
  commit.catch(() => {});
  await assert.rejects(writer.close(), { code: 'quota' });
  await assert.rejects(commit, { code: 'quota' });
  assert.equal(host.unsavedWork.labels().length, 1);
  writes.mock.restore();
  await main.flushWriters();
  assert.deepEqual(host.unsavedWork.labels(), []);
  // The final batch replaces a commit that fails.
  const other = local.writer('notes', once([{ key: 'c', value: 2 }]));
  failWrites(t, value => value.value === 'fails');
  const replaced = other.commit([{ key: 'c', value: 'fails' }]);
  replaced.catch(() => {});
  await other.close();
  await assert.rejects(replaced, { code: 'quota' });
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

test('a draft that only a journal has follows its workspace', async t => {
  const old = await setup(t, workspace('draft-old'), { module: await page() });
  old.local.writer('drafts', once([{ key: 'draft', value: 'precious' }]));
  await wait();
  await endPage(t);
  const reopened = await setup(t, workspace('draft-old'));
  const drafts = [{ name: 'drafts', version: 1 }];
  assert.deepEqual(await reopened.local.collections(), drafts);
  // An attempt whose original was not deleted can be repeated.
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(
      await main.copyPluginData('draft-old', 'draft-new', 'alice'),
      true
    );
  }
  await main.deletePluginData('draft-old');
  const cloud = await setup(t, workspace('draft-new', 'cloud'), {
    account: 'alice',
  });
  assert.deepEqual(await cloud.local.collections(), drafts);
  const store = await cloud.local.open('drafts');
  assert.deepEqual(await pairs(store), [['draft', 'precious']]);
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

/** Run something once, as soon as a matching record is written. */
function duringWrite(t, matches, run) {
  const { put } = IDBObjectStore.prototype;
  const mock = t.mock.method(
    IDBObjectStore.prototype,
    'put',
    function (...args) {
      if (matches(...args)) {
        mock.mock.restore();
        run();
      }
      return put.apply(this, args);
    }
  );
}

const panelButton = (selector = '.ext-accept') => {
  if (!window.document.querySelector('dialog')) {
    notices()[0].querySelector('.ext-toast-action').click();
  }
  return window.document.querySelector(`dialog ${selector}`);
};

for (const how of ['close', 'workspace']) {
  for (const newer of ['saved', 'deleted', 'made and deleted', 'elsewhere']) {
    test(`a batch that failed on ${how} spares a key that was ${newer} since`, async t => {
      const name = `stale-${how}-${newer}`;
      const { local, host } = await setup(t, workspace(name));
      const store = await local.open('notes');
      if (newer !== 'made and deleted') {
        await store.commit([{ key: 'draft', value: 'start' }]);
      }
      t.mock.method(console, 'error', () => {});
      const writes = failWrites(t);
      const writer = local.writer(
        'notes',
        once([{ key: 'draft', value: 'old' }])
      );
      if (how === 'close') {
        await assert.rejects(writer.close(), { code: 'quota' });
      } else {
        host.binding.set();
      }
      await until(() => host.unsavedWork.labels().length);
      writes.mock.restore();
      host.binding.set(workspace(name));
      const { local: current } =
        newer === 'elsewhere'
          ? await setup(t, workspace(name), { module: await page() })
          : { local };
      const next = current.writer('notes', () => undefined);
      if (newer === 'elsewhere') {
        // Events are lost while a page is suspended.
        t.mock.method(BroadcastChannel.prototype, 'postMessage', () => {});
      }
      if (newer !== 'deleted') {
        await next.commit([{ key: 'draft', value: 'NEW' }]);
      }
      if (newer.endsWith('deleted')) {
        await next.commit([{ key: 'draft', delete: true }]);
      }
      const expected = newer.endsWith('deleted') ? [] : [['draft', 'NEW']];
      const read = async () => pairs(await local.open('notes'));
      await main.flushWriters();
      assert.deepEqual(await read(), expected);
      // Only the user can say which one counts.
      assert.equal(host.unsavedWork.labels().length, 1);
      panelButton().click();
      const status = panelButton('[role=status]');
      await until(() => status.textContent);
      assert.match(status.textContent, /conflict/);
      assert.deepEqual(await read(), expected);
      panelButton('.ext-footer button').click();
      await until(() => !host.unsavedWork.labels().length);
      await main.flushWriters();
      await laterOpen(t, name);
      assert.deepEqual(await read(), expected);
      assert.deepEqual(await journals(name), []);
    });
  }
}

test('a change that conflicts does not hold up later ones', async t => {
  const { local, host } = await setup(t, workspace('poison'));
  const store = await local.open('notes');
  t.mock.method(console, 'error', () => {});
  await store.commit([{ key: 'a', value: 'theirs' }]);
  const writer = local.writer(
    'notes',
    once(
      [{ key: 'a', expected: null, value: 'mine' }],
      [{ key: 'b', value: 1 }],
      [{ key: 'c', value: 1 }]
    )
  );
  await main.flushWriters();
  assert.equal(host.unsavedWork.labels().length, 1);
  await main.flushWriters();
  assert.deepEqual(await pairs(store), [
    ['a', 'theirs'],
    ['b', 1],
  ]);
  // The writer still says that not everything is saved.
  await assert.rejects(writer.close(), { code: 'conflict' });
  assert.deepEqual(await store.keys(), ['a', 'b', 'c']);
  assert.equal(host.unsavedWork.labels().length, 1);
});

test('a batch that failed before survives the end of the page', async t => {
  const name = 'failed-ends';
  const old = await setup(t, workspace(name), { module: await page() });
  await old.local.open('notes');
  t.mock.method(console, 'error', () => {});
  const batch = [{ key: 'draft', value: 'one' }];
  const writer = old.local.writer('notes', once(batch));
  await wait();
  const writes = failWrites(t);
  await assert.rejects(writer.close(), { code: 'quota' });
  writes.mock.restore();
  await endPage(t);
  const { local } = await setup(t, workspace(name));
  assert.deepEqual(await pairs(await local.open('notes')), [['draft', 'one']]);
});

for (const change of [{ value: 'NEW' }, { delete: true }]) {
  const [kind] = Object.keys(change);
  test(`a journal comes before a later ${kind} of an open handle`, async t => {
    const name = `journal-before-${kind}`;
    const ending = await setup(t, workspace(name), { module: await page() });
    const { local, host } = await setup(t, workspace(name));
    const store = await local.open('notes', { history: 2 });
    ending.local.writer('notes', once([{ key: 'draft', value: 'old' }]));
    await wait();
    await endPage(t);
    assert.ok((await journals(name)).length);
    await store.commit([{ key: 'draft', ...change }]);
    const expected = change.value ? [['draft', 'NEW']] : [];
    assert.deepEqual(await pairs(store), expected);
    const next = await setup(t, workspace(name), { module: await page() });
    const reopened = await next.local.open('notes');
    assert.deepEqual(await pairs(reopened), expected);
    assert.deepEqual(
      (await reopened.history('draft')).map(({ value }) => value),
      change.value ? ['old'] : []
    );
    assert.deepEqual(await journals(name), []);
    assert.deepEqual(host.unsavedWork.labels(), []);
  });
}

test('a journal that has to wait does not replace newer data', async t => {
  const name = 'journal-waits';
  const ending = await setup(t, workspace(name), { module: await page() });
  const options = { version: 2, migrate: (_, value) => value };
  const first = await ending.local.open('notes');
  await first.commit([{ key: 'draft', value: 'start' }]);
  ending.local.writer(
    'notes',
    once([
      { key: 'draft', value: 'old' },
      { key: 'other', value: 'old' },
    ]),
    options
  );
  await until(async () => (await ending.local.collections())[0].version === 2);
  await wait();
  await endPage(t);
  // The user rolls back to a release that cannot read the journal.
  const older = await setup(t, workspace(name), { module: await page() });
  const store = await older.local.open('notes');
  await store.commit([{ key: 'draft', value: 'newer' }]);
  const { local, host } = await setup(t, workspace(name));
  const again = await local.open('notes', options);
  assert.deepEqual(await pairs(again), [['draft', 'newer']]);
  assert.equal(host.unsavedWork.labels().length, 1);
});

test('a conflicting journal stays until the user decides', async t => {
  const name = 'journal-undecided';
  const { local } = await setup(t, workspace(name));
  const store = await local.open('notes');
  const ending = await setup(t, workspace(name), { module: await page() });
  const batch = [{ key: 'draft', expected: null, value: 'mine' }];
  ending.local.writer('notes', once(batch));
  await wait();
  // Both write at once, so the journal arrives first and does not fit.
  await main.transact(main.database('local', id), 'readwrite', async all => {
    all.put({ revision: 'r', value: 'theirs', history: [] }, [
      name,
      'notes',
      'draft',
    ]);
  });
  await endPage(t);
  for (let start = 0; start < 2; start++) {
    const next = await setup(t, workspace(name), { module: await page() });
    await next.local.open('notes');
    await next.local.open('notes');
    assert.equal(next.host.unsavedWork.labels().length, 1);
    assert.equal(notices().length, 1);
    assert.ok((await journals(name)).length);
    dismiss();
  }
  // What the user could still choose is no longer current.
  const last = await setup(t, workspace(name));
  await last.local.open('notes');
  panelButton('.ext-footer button').click();
  await until(() => !last.host.unsavedWork.labels().length);
  await store.commit([{ key: 'other', value: 1 }]);
  const after = await setup(t, workspace(name), { module: await page() });
  await after.local.open('notes');
  assert.deepEqual(after.host.unsavedWork.labels(), []);
  assert.equal((await store.get('draft')).value, 'theirs');
  await laterOpen(t, name);
  assert.deepEqual(await pairs(store), [
    ['draft', 'theirs'],
    ['other', 1],
  ]);
});

/**
 * Databases stop opening. The result ends that for new requests, and returns a
 * function that lets the others go on.
 */
function suspendOpens(t) {
  const { open } = IDBFactory.prototype;
  const waiting = [];
  const mock = t.mock.method(IDBFactory.prototype, 'open', function (...args) {
    const request = {};
    waiting.push(() => {
      const real = open.apply(this, args);
      real.onsuccess = () => {
        request.result = real.result;
        request.onsuccess();
      };
    });
    return request;
  });
  return () => {
    mock.mock.restore();
    return () => waiting.forEach(run => run());
  };
}

for (const outcome of ['replayed', 'refused']) {
  test(`a resumed page learns that its batch was ${outcome}`, async t => {
    const name = `resumed-${outcome}`;
    const { local } = await setup(t, workspace(name));
    const store = await local.open('notes');
    const slow = await setup(t, workspace(name), { module: await page() });
    const writer = slow.local.writer('notes', () => undefined);
    await wait();
    // The page is suspended as soon as it stored its batch.
    const resume = suspendOpens(t);
    const expected = outcome === 'refused' ? 'gone' : undefined;
    const commit = writer.commit([{ key: 'draft', expected, value: 'A' }]);
    commit.catch(() => {});
    window.dispatchEvent(new window.Event('pagehide'));
    await wait();
    const goOn = resume();
    await store.commit([{ key: 'draft', value: 'from B' }]);
    goOn();
    if (outcome === 'refused') {
      await assert.rejects(commit, { code: 'conflict' });
    } else {
      const [revision] = await commit;
      assert.notEqual(revision, (await store.get('draft')).revision);
      await assert.rejects(
        writer.commit([{ key: 'draft', expected: revision, value: 'A2' }]),
        { code: 'conflict' }
      );
    }
    assert.deepEqual(await pairs(store), [['draft', 'from B']]);
  });
}

test('saved data stays readable while a full disk delays a journal', async t => {
  const name = 'journal-full';
  const old = await setup(t, workspace(name), { module: await page() });
  const before = await old.local.open('notes');
  await before.commit([{ key: 'saved', value: 1 }]);
  old.local.writer('notes', once([{ key: 'draft', value: 'one' }]));
  await wait();
  await endPage(t);
  const { local } = await setup(t, workspace(name));
  const writes = failWrites(t);
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await pairs(await local.open('notes')), [['saved', 1]]);
  writes.mock.restore();
  assert.deepEqual(await pairs(await local.open('notes')), [
    ['draft', 'one'],
    ['saved', 1],
  ]);
});

test('a callback that threw does not hide a later failure', async t => {
  const { local, host } = await setup(t, workspace('thrown'));
  await local.open('notes');
  t.mock.method(console, 'error', () => {});
  let turn = 0;
  local.writer('notes', () => {
    if (!turn++) {
      throw new Error('Bug');
    }
    return turn === 2 ? [{ key: 'draft', value: 1 }] : undefined;
  });
  await main.flushWriters();
  assert.equal(notices().length, 1);
  assert.deepEqual(host.unsavedWork.labels(), []);
  const writes = failWrites(t);
  await main.flushWriters();
  assert.equal(notices().length, 1);
  assert.equal(host.unsavedWork.labels().length, 1);
  writes.mock.restore();
  panelButton().click();
  await until(() => !host.unsavedWork.labels().length);
  assert.deepEqual(await pairs(await local.open('notes')), [['draft', 1]]);
});

for (const where of ['this window', 'another window', 'a hidden page']) {
  test(`${where} can commit while its workspace moves`, async t => {
    const [from, to] = ['old', 'new'].map(end => `${where}-${end}`);
    const mover = await setup(t, workspace(from));
    const store = await mover.local.open('drafts');
    await store.commit([{ key: 'one', value: 1 }]);
    const { local } =
      where === 'another window'
        ? await setup(t, workspace(from), { module: await page() })
        : mover;
    const writer = local.writer('drafts', () => undefined);
    await writer.commit([{ key: 'early', value: 1 }]);
    await wait();
    let late;
    duringWrite(
      t,
      (_, key) => key[0] === to,
      () => {
        late = writer.commit([{ key: 'late', value: 'precious' }]);
        if (where === 'a hidden page') {
          window.dispatchEvent(new window.Event('pagehide'));
        }
      }
    );
    assert.equal(await main.copyPluginData(from, to, 'alice'), true);
    const [revision] = await late;
    await writer.commit([{ key: 'after', value: 1 }]);
    await main.deletePluginData(from);
    const cloud = await setup(t, workspace(to, 'cloud'), { account: 'alice' });
    const moved = await cloud.local.open('drafts');
    assert.deepEqual(await moved.get('late'), { revision, value: 'precious' });
    assert.deepEqual(await moved.keys(), ['after', 'early', 'late', 'one']);
    const { value } = await main.transact(
      main.database('local', id),
      'readonly',
      records => main.read(records.getAllKeys())
    );
    assert.deepEqual(
      value.filter(([ws]) => ws === from),
      []
    );
  });
}

test('a page that ends while its workspace moves keeps its last batch', async t => {
  const other = await setup(t, workspace('end-old'), { module: await page() });
  await other.local.open('drafts');
  other.local.writer('drafts', once([{ key: 'draft', value: 'last' }]));
  await wait();
  // It has not heard of the move, and only its journal can be stored.
  let ended;
  duringWrite(
    t,
    (_, key) => key[0] === 'end-new',
    () => (ended = endPage(t))
  );
  assert.equal(await main.copyPluginData('end-old', 'end-new', 'alice'), true);
  await ended;
  await main.deletePluginData('end-old');
  const cloud = await setup(t, workspace('end-new', 'cloud'), {
    account: 'alice',
  });
  const store = await cloud.local.open('drafts');
  assert.deepEqual(await pairs(store), [['draft', 'last']]);
});

test('a journal left behind by a move does not replace newer data', async t => {
  const { local } = await setup(t, workspace('behind-old'));
  await local.open('drafts');
  const writer = local.writer('drafts', () => undefined);
  await writer.commit([{ key: 'draft', value: 'start' }]);
  await wait();
  let late;
  let goOn;
  duringWrite(
    t,
    (_, key) => key[0] === 'behind-new',
    () => {
      const resume = suspendOpens(t);
      late = writer.commit([{ key: 'draft', value: 'old' }]);
      window.dispatchEvent(new window.Event('pagehide'));
      goOn = resume();
    }
  );
  await main.copyPluginData('behind-old', 'behind-new', 'alice');
  await wait();
  goOn();
  await late;
  await writer.commit([{ key: 'draft', value: 'newer' }]);
  await writer.commit([{ key: 'other', value: 1 }]);
  await main.deletePluginData('behind-old');
  const cloud = await setup(t, workspace('behind-new', 'cloud'), {
    account: 'alice',
    module: await page(),
  });
  assert.deepEqual(await pairs(await cloud.local.open('drafts')), [
    ['draft', 'newer'],
    ['other', 1],
  ]);
});

test('a window that missed the move follows it', async t => {
  const { local } = await setup(t, workspace('missed-old'), {
    module: await page(),
  });
  const store = await local.open('drafts');
  t.mock.method(BroadcastChannel.prototype, 'postMessage', () => {});
  assert.equal(
    await main.copyPluginData('missed-old', 'missed-new', 'alice'),
    true
  );
  await main.deletePluginData('missed-old');
  await store.commit([{ key: 'draft', value: 'late' }]);
  const cloud = await setup(t, workspace('missed-new', 'cloud'), {
    account: 'alice',
  });
  const moved = await cloud.local.open('drafts');
  assert.deepEqual(await pairs(moved), [['draft', 'late']]);
});

test('what a page stored where its workspace was is not forgotten', async t => {
  const [ending, open] = [
    await setup(t, workspace('late-old'), { module: await page() }),
    await setup(t, workspace('late-old'), { module: await page() }),
  ];
  const store = await open.local.open('drafts');
  ending.local.writer('drafts', once([{ key: 'draft', value: 'last' }]));
  await wait();
  // Neither window hears of the move, and one of them ends after it.
  t.mock.method(BroadcastChannel.prototype, 'postMessage', () => {});
  await main.copyPluginData('late-old', 'late-new', 'alice');
  await main.deletePluginData('late-old');
  await endPage(t);
  await store.commit([{ key: 'other', value: 1 }]);
  assert.deepEqual(await pairs(store), [
    ['draft', 'last'],
    ['other', 1],
  ]);
  assert.deepEqual(await journals('late-old'), []);
});

test('a copy that fails for one plugin moves nothing', async t => {
  const { local } = await setup(t, workspace('part-old'));
  const store = await local.open('drafts');
  await store.commit([{ key: 'one', value: 1 }]);
  const disabled = main.database('local', 'org.example.disabled');
  await main.transact(disabled, 'readwrite', async records => {
    records.put(1, ['part-old', 'notes']);
    records.put({ revision: 'r', value: 'kept', history: [] }, [
      'part-old',
      'notes',
      'kept',
    ]);
  });
  t.mock.method(console, 'error', () => {});
  let during;
  const writes = failWrites(t, (_, [ws, , key]) => {
    if (ws === 'part-new') {
      during ??= store.commit([{ key: 'during', value: 1 }]);
    }
    return ws === 'part-new' && key === 'kept';
  });
  assert.equal(
    await main.copyPluginData('part-old', 'part-new', 'alice'),
    false
  );
  writes.mock.restore();
  await during;
  assert.deepEqual(await store.keys(), ['during', 'one']);
  const cloud = await setup(t, workspace('part-new', 'cloud'), {
    account: 'alice',
  });
  assert.deepEqual(await cloud.local.collections(), []);
});

test('a workspace that is converted again takes what came since', async t => {
  const { local } = await setup(t, workspace('twice-old'));
  const store = await local.open('drafts');
  await store.commit([{ key: 'one', value: 1 }]);
  await main.copyPluginData('twice-old', 'twice-new', 'alice');
  // The original could not be deleted, and the user goes on there.
  await store.commit([{ key: 'one', value: 2 }]);
  await main.copyPluginData('twice-old', 'twice-again', 'alice');
  await store.commit([{ key: 'two', value: 1 }]);
  const cloud = await setup(t, workspace('twice-again', 'cloud'), {
    account: 'alice',
  });
  assert.deepEqual(await pairs(await cloud.local.open('drafts')), [
    ['one', 2],
    ['two', 1],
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
    BUILD_CONFIG: {},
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
