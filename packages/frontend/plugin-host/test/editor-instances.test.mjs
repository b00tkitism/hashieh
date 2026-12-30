import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  observe = 'editor.observe',
  write = 'workspace.write';
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  limit = { code: 'limit' };
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail('Expected editor update');
}
async function setup(t, cloud = false) {
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities: [read, write, observe] },
  });
  const { host, ws, workspace, server, ctx } = space;
  const docId = await ctx.docs.create(ws, {
    title: 'Private note',
    blocks: [{ flavour: 'affine:paragraph', text: 'Hi' }],
  });
  const body = workspace.docCollection.docs.get(docId).spaceDoc;
  const visible = new Set([docId]);
  let requests = 0;
  server.catalog = ({ only }, audience) => {
    requests++;
    return {
      ...audience,
      ids: only.filter(k => visible.has(k)).toSorted(),
      hasMore: false,
    };
  };
  const entry = host.entries.get(plugin);
  const grant = (name, v) => host.grants.set(entry, [name], v);
  const updates = [];
  const attach = (id = 'one', extra = {}, source = body) => {
    const row = {
      instanceId: id,
      paneId: id,
      docId,
      mode: 'page',
      role: 'editor',
      ready: false,
      readonly: false,
      active: false,
      focused: false,
      split: false,
      ...extra,
    };
    const detach = host.instances.attach({
      body: source,
      snapshot: () => ({ ...row }),
    });
    t.after(detach);
    return { row, detach };
  };
  const watch = (signal, fn = update => updates.push(update)) =>
    ctx.editor.watchInstances(ws, fn, { signal });
  const list = signal => ctx.editor.instances(ws, { signal });
  const latest = () => updates.at(-1);
  const types = () => latest()?.changes?.map(c => c.type);
  return {
    ...space,
    entry,
    docId,
    body,
    attach,
    watch,
    list,
    updates,
    latest,
    types,
    grant,
    visible,
    requests: () => requests,
  };
}

test('instances require both grants, no write access, detached results, validation and bounded registrations', async t => {
  const { ctx, ws, grant, list, watch, attach, docId } = await setup(t);
  attach();
  grant(write, false);
  const pages = await list();
  assert.equal(pages[0].docId, docId);
  pages[0].docId = 'not the note';
  assert.equal((await list())[0].docId, docId);
  assert.throws(() => ctx.editor.watchInstances(ws, {}), invalid);
  await assert.rejects(ctx.editor.instances(ws, { signal: {} }), invalid);
  await assert.rejects(ctx.editor.instances(ws, { foo: 1 }), invalid);
  await assert.rejects(list(AbortSignal.abort()), { name: 'AbortError' });
  const subs = Array.from({ length: 8 }, () => watch());
  assert.throws(() => watch(), limit);
  for (const sub of subs) {
    sub.dispose();
    sub.dispose();
  }
  for (const name of [read, observe]) {
    grant(name, false);
    await assert.rejects(list(), denied);
    assert.throws(() => watch(), denied);
    grant(name, true);
    watch().dispose();
  }
});

test('same-note panes, focus, layout, mode, preview and disposal stay separate', async t => {
  const { attach, watch, updates, types, latest, docId, host } = await setup(t);
  const one = attach();
  watch();
  await until(() => updates.length === 1);
  assert.deepEqual(types(), ['created']);
  latest().editors[0].ready = true;
  const changed = host.instances.changed.emit;
  Object.assign(one.row, {
    ready: true,
    active: true,
    focused: true,
    split: true,
  });
  for (let i = 0; i < 70; i++) changed();
  await until(() => updates.length === 2);
  assert.deepEqual(types(), ['ready', 'focus', 'activation', 'layout']);
  const two = attach('two', { split: true, ready: true, readonly: true });
  const preview = attach('third', {
    role: 'preview',
    ready: true,
    readonly: true,
  });
  await until(() => updates.length === 3);
  assert.deepEqual(
    latest().editors.map(r => r.instanceId),
    ['one', 'two', 'third']
  );
  assert(latest().editors.every(r => r.docId === docId));
  assert.deepEqual(types(), ['created', 'ready', 'created', 'ready']);
  Object.assign(one.row, { focused: false, active: false });
  Object.assign(two.row, { focused: true, active: true, readonly: false });
  changed();
  await until(() => updates.length === 4);
  assert.deepEqual(types(), [
    'blur',
    'activation',
    'focus',
    'activation',
    'readonly',
  ]);
  one.detach();
  preview.detach();
  attach('replacement', { mode: 'edgeless', paneId: 'one', ready: true });
  await until(() => updates.length === 5);
  assert.deepEqual(types(), [
    'disposed',
    'disposed',
    'created',
    'ready',
    'mode',
  ]);
  assert.deepEqual(latest().changes.at(-1), {
    instanceId: 'replacement',
    type: 'mode',
  });
  assert.equal(latest().editors[1].mode, 'edgeless');
  assert.equal(latest().editors[1].paneId, 'one');
  two.detach();
  await until(() => updates.length === 6);
  assert.deepEqual(latest().changes, [{ type: 'disposed', instanceId: 'two' }]);
});

test('cross-workspace and trashed notes never enter snapshots, even if a host is still mounted', async t => {
  const { ctx, ws, attach, watch, updates, latest, docId, list } =
    await setup(t);
  attach('foreign', {}, {});
  attach('known');
  assert.deepEqual(
    (await list()).map(r => r.instanceId),
    ['known']
  );
  watch();
  await until(() => updates.length === 1);
  await ctx.docs.trash(ws, docId);
  await until(() => updates.length === 2);
  assert.deepEqual(latest(), {
    status: 'ready',
    editors: [],
    changes: [{ instanceId: 'known', type: 'disposed' }],
  });
  await ctx.docs.restore(ws, docId);
  await until(() => updates.length === 3);
  assert.equal(latest().editors[0].docId, docId);
});

test('read permission, unavailable catalog and recovery clear sensitive rows and do not send repeated repaints', async t => {
  const {
    attach,
    host,
    watch,
    server,
    docId,
    visible,
    updates,
    latest,
    requests,
  } = await setup(t, true);
  grantReadOnly(server);
  attach('peek', { role: 'peek', readonly: true });
  watch();
  await until(() => updates.length === 1);
  assert.equal(latest().editors[0].docId, docId);
  host.binding.viewChanged.emit();
  await delay(80);
  const baseline = requests();
  for (let i = 0; i < 99; i++) host.binding.viewChanged.emit();
  await delay(80);
  assert.equal(requests(), baseline);
  assert.equal(updates.length, 1);
  visible.clear();
  host.binding.accessChanged.emit();
  await until(() => updates.length === 2);
  assert.deepEqual(latest(), {
    status: 'ready',
    editors: [],
    changes: [{ instanceId: 'peek', type: 'disposed' }],
  });
  visible.add(docId);
  const catalog = server.catalog;
  server.catalog = (input, audience) => ({
    ...catalog(input, audience),
    hasMore: true,
  });
  host.binding.accessChanged.emit();
  await until(() => updates.length === 3);
  assert.equal(latest().status, 'unavailable');
  assert.equal(JSON.stringify(latest()).includes(docId), false);
  server.catalog = catalog;
  host.binding.accessChanged.emit();
  await until(() => updates.length === 4);
  assert.equal(latest().editors[0].role, 'peek');
  server.catalog = (input, audience) => ({
    ...catalog(input, audience),
    accountId: 'other',
  });
  host.binding.accessChanged.emit();
  await until(() => updates.length === 5);
  assert.deepEqual(latest(), {
    status: 'unavailable',
    code: 'permission_denied',
  });
  server.catalog = catalog;
  host.binding.accessChanged.emit();
  await delay(65);
  assert.equal(updates.length, 5);
});
function grantReadOnly(server) {
  server.access.role = 'Collaborator';
  server.access.permissions.Workspace_Properties_Update = false;
}

test('an editor removed during a cloud access check is never delivered', async t => {
  const { server, list, attach } = await setup(t, true);
  const one = attach();
  server.before = name => {
    if (name === 'workspace.documents.page') {
      one.detach();
      attach('second');
    }
  };
  assert.deepEqual(await list(), []);
  server.before = undefined;
  assert.equal((await list())[0].instanceId, 'second');
});

for (const change of [
  'permission',
  'signal',
  'account',
  'activation',
  'workspace',
  'dispose',
]) {
  test('pending editor watcher stops on ' + change, async t => {
    const { entry, host, server, attach, grant, updates, watch } = await setup(
      t,
      true
    );
    const hold = Promise.withResolvers();
    let pending = false;
    server.before = name => {
      if (name === 'workspace.documents.page') {
        pending = true;
        return hold.promise;
      }
    };
    attach();
    const controller = new AbortController();
    const sub = watch(controller.signal);
    await until(() => pending);
    switch (change) {
      case 'permission':
        grant(observe, false);
        grant(observe, true);
        break;
      case 'account':
        server.account$.next({ id: 'bob' });
        server.account$.next({ id: 'alice' });
        break;
      case 'signal':
        controller.abort();
        break;
      case 'activation':
        entry.lifetime.dispose();
        break;
      case 'workspace':
        host.binding.set(undefined);
        break;
      case 'dispose':
        sub.dispose();
        break;
    }
    hold.resolve();
    host.instances.changed.emit();
    await delay(75);
    assert.deepEqual(updates, []);
  });
}

test('bounds apply to visible rows after access, never a partial snapshot', async t => {
  const { list, visible, attach, docId } = await setup(t, true);
  for (let i = 0; i < 129; i++) attach('editor' + i);
  visible.clear();
  assert.deepEqual(await list(), []);
  visible.add(docId);
  await assert.rejects(list(), limit);
});

test('native mount types, readiness, exact focus, window blur and cleanup after late renders', async t => {
  const { docId, host, body, list } = await setup(t);
  const panel = document.createElement('div');
  panel.dataset.affineEditorSplit = '';
  const container = { dataset: {}, closest: () => panel };
  let focused = true;
  const ownerDocument = {
    activeElement: null,
    hasFocus: () => focused,
    defaultView: new EventTarget(),
  };
  function mount(scope) {
    const ready = Promise.withResolvers();
    const editor = Object.assign(new EventTarget(), {
      isConnected: true,
      ownerDocument,
      std: {
        container: {},
        view: { getBlock: id => (id === 'root' ? {} : undefined) },
      },
      store: {
        id: docId,
        root: { id: 'root' },
        spaceDoc: body,
        readonly: false,
      },
      updateComplete: ready.promise,
      closest: () => container,
    });
    if (scope) host.instances.configure(editor.std.container, scope);
    const close = host.instances.mount(editor);
    return { editor, close, ready: () => ready.resolve(true) };
  }
  assert.equal(mount().close, undefined);
  const one = mount('page');
  const two = mount('preview-edgeless');
  const three = mount('mobile-page');
  const first = (await list())[0];
  assert.equal(first.ready, false);
  assert.equal(first.split, true);
  host.binding.view = () => ({ host: one.editor });
  ownerDocument.activeElement = { closest: () => one.editor };
  one.ready();
  two.ready();
  three.close();
  three.ready();
  const [active, preview, ...others] = await list();
  assert.equal(active.ready, true);
  assert.equal(active.active, true);
  assert.equal(active.focused, true);
  assert.equal(preview.focused, false);
  assert.equal(preview.role, 'preview');
  assert.equal(preview.mode, 'edgeless');
  assert.equal(preview.split, false);
  assert.equal(preview.readonly, true);
  assert.deepEqual(others, []);
  focused = false;
  assert.equal((await list())[0].focused, false);
  one.close();
  two.close();
  container.dataset.affineEditorPeek = '';
  const peek = mount('edgeless');
  const [last] = await list();
  assert.equal(last.role, 'peek');
  assert.equal(last.split, false);
  assert.notEqual(last.instanceId, first.instanceId);
  peek.editor.isConnected = false;
  assert.deepEqual(await list(), []);
  peek.close();
});

test('discard an old access decision before publishing to a reader or watcher', async t => {
  const { watch, attach, host, visible, server, docId, updates, list } =
    await setup(t, true);
  attach();
  const catalog = server.catalog;
  const revokeDuringCatalog = () => {
    visible.add(docId);
    server.catalog = (input, audience) => {
      const reply = catalog(input, audience);
      server.catalog = catalog;
      visible.clear();
      host.binding.accessChanged.emit();
      return reply;
    };
  };
  revokeDuringCatalog();
  assert.deepEqual(await list(), []);
  revokeDuringCatalog();
  watch();
  await until(() => updates.length > 0);
  assert.deepEqual(updates, [{ status: 'ready', editors: [], changes: [] }]);
  server.catalog = (input, audience) => {
    host.binding.accessChanged.emit();
    return catalog(input, audience);
  };
  await assert.rejects(list(), { code: 'unavailable' });
  server.catalog = catalog;
});

test('one mode transition survives a pending cloud catalog read without a transient empty pane', async t => {
  const { attach, watch, server, host, updates, latest, types } = await setup(
    t,
    true
  );
  const old = attach('one', { ready: true });
  watch();
  await until(() => updates.length === 1);
  const hold = Promise.withResolvers();
  let pending = false;
  server.before = name => {
    if (name === 'workspace.documents.page') {
      pending = true;
      return hold.promise;
    }
  };
  host.binding.activeChanged.emit();
  await until(() => pending);
  old.detach();
  attach('two', { mode: 'edgeless', paneId: 'one', ready: true });
  hold.resolve();
  await until(() => updates.length > 1);
  assert.deepEqual(types(), ['disposed', 'created', 'ready', 'mode']);
  assert.equal(latest().editors[0].instanceId, 'two');
});

test('read-only redraws are not lost when an activation already scheduled a check', async t => {
  const { attach, watch, host, updates, latest } = await setup(t);
  const { row } = attach();
  watch();
  await until(() => updates.length === 1);
  host.binding.viewChanged.emit();
  await delay(45);
  host.binding.activeChanged.emit();
  row.readonly = true;
  host.binding.viewChanged.emit();
  await until(() => updates.length === 2);
  assert.equal(latest().editors[0].readonly, true);
  row.readonly = false;
  host.binding.viewChanged.emit();
  await until(() => updates.length === 3);
  assert.equal(latest().editors[0].readonly, false);
});
