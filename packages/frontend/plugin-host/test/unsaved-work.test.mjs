import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

// Every message is its own key.
const I18n = new Proxy({}, { get: (_, key) => () => key });

async function setup(t, plugin = {}) {
  const window = new Window();
  t.after(() => window.close());
  const location = { reload: t.mock.fn() };
  const confirm = t.mock.fn(() => false);
  const module = await loadModule(
    './local-records.ts',
    {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      location,
      confirm,
    },
    { '@affine/i18n': { I18n } }
  );
  const host = createHost({ storage: memory() }, module.Host);
  await host.load([
    fixture(
      id,
      { name: 'Board', capabilities: ['storage'] },
      { activate: ctx => ctx, ...plugin }
    ),
  ]);
  await host.start();
  const ctx = await host.activate(id);
  const asks = () => {
    const event = new window.Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  return { asks, confirm, ctx, host, location, module, window };
}

test('the page asks before it closes while any plugin work is unsaved', async t => {
  const { asks, ctx, host } = await setup(t);
  assert.equal(asks(), false);
  const first = ctx.ui.unsavedWork('Drawing "Plan"');
  const second = ctx.ui.unsavedWork('Drawing "Plan"');
  assert.equal(asks(), true);
  first.dispose();
  first.dispose();
  assert.equal(asks(), true);
  second.dispose();
  assert.equal(asks(), false);
  ctx.ui.unsavedWork('Another');
  assert.deepEqual(host.unsavedWork.labels(), ['Board: Another']);
  // Nobody can finish the work of a plugin that stopped.
  await host.enable(id, false);
  assert.equal(asks(), false);
  assert.throws(() => ctx.ui.unsavedWork('Late'), { code: 'disposed' });
});

test('labels are required and limited', async t => {
  const { ctx, host } = await setup(t);
  for (const label of ['', ' ', undefined, 1]) {
    assert.throws(() => ctx.ui.unsavedWork(label), { code: 'invalid' });
  }
  ctx.ui.unsavedWork('x'.repeat(500));
  assert.equal(host.unsavedWork.labels()[0].length, 'Board: '.length + 200);
});

test('Settings asks before it stops a plugin with unsaved work', async t => {
  const { confirm, ctx, host, window } = await setup(t);
  const { default: React, act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    window,
    document: window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  t.after(() => Object.assign(globalThis, previous));
  const { PluginRow } = await loadModule(
    '../src/plugin-row.tsx',
    { React, window, document: window.document, confirm },
    {
      react: React,
      '@affine/i18n': { I18n, useI18n: () => I18n },
      './runtime': { host, usePluginRevision: () => 0 },
    }
  );
  const element = window.document.createElement('div');
  window.document.body.append(element);
  const root = createRoot(element);
  let operation;
  await act(async () =>
    root.render(
      createElement(PluginRow, {
        entry: host.entries.get(id),
        runtime: host,
        busy: false,
        open: false,
        toggle() {},
        perform: run => (operation = run()),
      })
    )
  );
  const press = () =>
    act(async () => element.querySelector('.ext-switch').click());
  ctx.ui.unsavedWork('Drawing');
  await press();
  assert.equal(operation, undefined);
  assert.match(confirm.mock.calls[0].arguments[0], /Board: Drawing/);
  confirm.mock.mockImplementation(() => true);
  await press();
  await operation;
  assert.equal(host.entries.get(id).status, 'disabled');
  assert.equal(confirm.mock.callCount(), 2);
  await act(async () => root.unmount());
});

test('host reloads ask once and only when work would be lost', async t => {
  const idle = await setup(t);
  assert.equal(await idle.host.unsavedWork.reload(), true);
  assert.equal(idle.confirm.mock.callCount(), 0);
  assert.equal(idle.location.reload.mock.callCount(), 1);
  const { asks, confirm, ctx, host, location } = await setup(t);
  const hold = ctx.ui.unsavedWork('Drawing');
  assert.equal(host.unsavedWork.confirmDiscard(['org.example.other']), true);
  assert.equal(await host.unsavedWork.reload(), false);
  assert.match(confirm.mock.calls[0].arguments[0], /Board: Drawing/);
  assert.equal(location.reload.mock.callCount(), 0);
  assert.equal(asks(), true);
  confirm.mock.mockImplementation(() => true);
  location.reload.mock.mockImplementation(() => assert.equal(asks(), false));
  assert.equal(await host.unsavedWork.reload(), true);
  hold.dispose();
});

test('a reload waits for the last batch of every writer, for a limited time', async t => {
  const { ctx, host, location, module } = await setup(t);
  host.binding.set({
    id: 'reload',
    flavour: 'local',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  const { local } = ctx.storage;
  let batch = [{ key: 'draft', value: 'last' }];
  local.writer('notes', () => {
    const changes = batch;
    batch = undefined;
    return changes;
  });
  let stored = false;
  const { transaction } = IDBDatabase.prototype;
  t.mock.method(IDBDatabase.prototype, 'transaction', function (...args) {
    const started = transaction.apply(this, args);
    if (args[1] === 'readwrite') {
      started.addEventListener('complete', () => (stored = true));
    }
    return started;
  });
  location.reload.mock.mockImplementation(async () => {
    // A write that is still running would be lost.
    assert.ok(stored);
    const store = await local.open('notes');
    return store.get('draft');
  });
  await host.unsavedWork.reload();
  // What the page would find after this reload.
  const [{ result: saved }] = location.reload.mock.calls;
  assert.equal((await saved).value, 'last');
  // Storage that never answers must not keep the user here.
  t.mock.method(IDBFactory.prototype, 'open', () => ({}));
  batch = [{ key: 'draft', value: 'stuck' }];
  const started = Date.now();
  await module.flushWriters();
  assert.ok(Date.now() - started < 10_000);
});

test('the desktop app learns what to ask and whether to flush', async t => {
  const { ctx, host } = await setup(t);
  // Until its plugins have settled, the page also has to hear of its end.
  await new Promise(resolve => setTimeout(resolve, 20));
  const sent = [];
  const stop = host.unsavedWork.connectDesktop(work => sent.push(work));
  const hold = ctx.ui.unsavedWork('Drawing');
  hold.dispose();
  stop();
  ctx.ui.unsavedWork('Later');
  assert.deepEqual(sent, [
    { plugins: [], flush: false },
    { plugins: ['Board: Drawing'], flush: false },
    { plugins: [], flush: false },
  ]);
});
