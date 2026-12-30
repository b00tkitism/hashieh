import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { BehaviorSubject } from 'rxjs';

import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { setupWorkbench } from './workbench-navigation-fixture.mjs';

const read = 'notes.read';
const navigate = 'workbench.navigate';
const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const missing = { code: 'not_found' };
const busy = { code: 'busy' };
const key = 'پیش‌نمایش';
const value = { stage: 'باز', title: '<a href="/all">Item</a>' };
const card = {
  title: 'پیش‌نمایش',
  body: value.title,
  details: [{ label: 'مرحله', value: value.stage }],
};
const topics = [
  'doc.grants.changed',
  'doc.share-state.changed',
  'workspace.members.changed',
  'workspace.access.changed',
];

async function setup(t, cloud = false) {
  const s = await setupWorkbench(t, cloud);
  const { binding, ctx, ws, workspace } = s;
  const docId = await ctx.docs.create(ws, {
    title: 'Target',
    blocks: [
      { flavour: 'affine:paragraph', props: { type: 'h2' }, text: 'Section' },
      { flavour: 'affine:paragraph', text: 'Target block' },
    ],
  });
  binding.set(workspace, docId);
  const body = workspace.docCollection.docs.get(docId).spaceDoc;
  const blocks = body.getMap('blocks');
  const find = (name, text) =>
    [...blocks.values()]
      .find(
        block =>
          block.get('sys:flavour') === name &&
          (!text || String(block.get('prop:text')) === text)
      )
      .get('sys:id');
  const blockId = find('affine:paragraph', 'Target block');
  const section = find('affine:paragraph', 'Section');
  const root = find('affine:page');
  const records = body.getMap('ext:' + plugin + ':' + blockId);
  records.set(key, structuredClone(value));
  const modal = document.createElement('div');
  document.body.append(modal);
  t.after(() => modal.remove());
  const state = {
    visible: false,
    blocked: false,
    wrong: false,
    opened: 0,
    released: 0,
    expanded: 0,
    scrolled: 0,
  };
  const views = new Map();
  for (const id of [root, section, blockId]) {
    const node = document.createElement('div');
    node.getBoundingClientRect = () => ({ height: 24 });
    node.scrollIntoView = () => state.scrolled++;
    node.expandForNavigation = () => state.expanded++;
    views.set(id, node);
  }
  const editor = document.createElement('div');
  editor.store = {
    spaceDoc: body,
    id: docId,
    root: { id: root },
    readonly: true,
  };
  editor.view = { getBlock: id => views.get(id) };
  editor.append(...views.values());
  binding.view = () => ({ host: editor, mode: 'page' });
  const peek = {
    active$: new BehaviorSubject(null),
    show$: new BehaviorSubject(null),
    async open(info) {
      state.opened++;
      peek.active$.next({ info });
      peek.show$.next({ value: true });
      state.visible = true;
      modal.replaceChildren();
      if (info.type === 'doc') {
        modal.dataset.pluginDocPreview = state.wrong
          ? 'another'
          : info.previewRequestId;
        modal.append(editor);
      } else {
        const container = document.createElement('div');
        modal.append(container);
        app.modules.lit.render(info.template, container);
        const article = container.querySelector('article');
        article.getBoundingClientRect = () => ({ height: 320 });
      }
      state.mounted?.();
    },
    close() {
      state.released++;
      state.visible = false;
      modal.replaceChildren();
      peek.show$.next({ value: false });
      peek.active$.next(null);
    },
  };
  binding.preview = () =>
    app.createPreviewAdapter(
      peek,
      binding,
      () => !state.blocked,
      () => state.uncover?.()
    );
  const note = { kind: 'note', docId };
  const block = { kind: 'block', docId, blockId };
  const record = { kind: 'record', docId, blockId, key };
  const register = (fn = () => card, input = key) =>
    ctx.previews.registerRecord(input, fn);
  const open = (target = note, input) => ctx.previews.open(ws, target, input);
  const clean = () => {
    assert.equal(s.ui.listeners.size, 0);
    assert(!peek.active$.observed);
    assert(!peek.show$.observed);
    for (const name of topics) assert(!s.topic(name).observed, name);
  };
  t.after(() => s.entry.lifetime.dispose());
  return {
    ...s,
    open,
    register,
    note,
    block,
    record,
    body,
    blocks,
    records,
    section,
    root,
    peek,
    editor,
    modal,
    views,
    state,
    clean,
  };
}

test('native note and page block previews mount the requested editor and dismiss exactly once', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('native-previews'));
  const first = await s.open();
  assert(first.id);
  assert.deepEqual(s.peek.active$.value.info.docRef, { docId: s.note.docId });
  assert.equal(s.peek.active$.value.info.previewRequestId, first.id);
  await assert.rejects(s.open(s.block), busy);
  s.peek.close();
  assert.deepEqual(await first.closed, { reason: 'dismissed' });
  s.clean();
  const heading = s.blocks.get(s.section);
  heading.set('prop:collapsed', true);
  const second = await s.open(s.block);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(s.peek.active$.value.info.docRef, {
    docId: s.note.docId,
    mode: 'page',
    blockIds: [s.block.blockId],
  });
  assert.equal(s.state.scrolled, 1);
  assert.equal(s.state.expanded, 1);
  assert.equal(heading.get('prop:collapsed'), true);
  first.close();
  assert(s.state.visible);
  second.close();
  second.close();
  assert.deepEqual(await second.closed, { reason: 'cancelled' });
  assert.equal(s.state.released, 2);
  assert.deepEqual(s.ui.calls, []);
  s.clean();
});

test('an incorrectly writable peek is closed before any reveal or handle delivery', async t => {
  const s = await setup(t);
  s.editor.store.readonly = false;
  await assert.rejects(s.open(s.block), { code: 'unavailable' });
  assert.equal(s.state.scrolled, 0);
  assert(!s.state.visible);
  assert.equal(s.state.released, 1);
  s.clean();
});

test('record providers see only their own detached object and render inert text in a native card', async t => {
  const s = await setup(t);
  let request;
  const registration = s.register((input, signal) => {
    assert.deepEqual(input, value);
    request = signal;
    input.title = 'changed by provider';
    return card;
  });
  const unrelated = s.body.getMap('ext:some.other:' + s.record.blockId);
  unrelated.set(key, { title: 'Other extension' });
  const handle = await s.open(s.record);
  assert.deepEqual(s.records.get(key), value);
  assert.equal(s.modal.querySelector('h2').textContent.trim(), card.title);
  assert.equal(s.modal.querySelector('p').textContent, card.body);
  assert.equal(s.modal.querySelector('a'), null);
  assert.equal(s.modal.querySelector('dd').textContent.trim(), value.stage);
  assert.doesNotMatch(s.modal.textContent, /Other extension/);
  assert.equal(request.aborted, false);
  unrelated.delete(key);
  s.records.set('different', 'Unrelated');
  assert(s.state.visible);
  s.records.set(key, structuredClone(value));
  assert.deepEqual(await handle.closed, { reason: 'changed' });
  assert(request.aborted);
  s.clean();
  const next = await s.open(s.record);
  registration.dispose();
  assert.deepEqual(await next.closed, { reason: 'expired' });
  assert(!s.state.visible);
  await assert.rejects(s.open(s.record), missing);
  s.clean();
});

test('strict bounds, keys, namespace isolation and grant checks reject before mounting', async t => {
  const s = await setup(t);
  for (const name of ['', '/', 'x\n', 'a'.repeat(129), '\u202eabc'])
    assert.throws(() => s.register(() => card, name), invalid);
  assert.throws(() => s.register('not a provider'), invalid);
  const registered = s.register();
  assert.throws(() => s.register(), invalid);
  registered.dispose();
  const others = Array.from({ length: 16 }, (_, i) =>
    s.register(() => card, 'k' + i)
  );
  assert.throws(() => s.register(), { code: 'limit' });
  for (const other of others) other.dispose();
  for (const input of [
    null,
    {},
    'doc',
    { ...s.note, blockId: s.block.blockId },
    { ...s.block, blockId: 'a/b' },
    { ...s.record, owner: 'foreign' },
    { ...s.record, key: 'unauthorized key' },
    { ...s.note, mode: 'raw' },
  ])
    await assert.rejects(s.open(input), invalid);
  await assert.rejects(s.open(s.note, { signal: {} }), invalid);
  await assert.rejects(s.open(s.note, { html: 'custom' }), invalid);
  await assert.rejects(s.open(s.record), missing);
  await assert.rejects(s.open({ ...s.block, blockId: 'missing' }), missing);
  for (const input of [
    { title: ' ' },
    { title: 'a'.repeat(141) },
    { title: '\u202eunsafe' },
    { ...card, body: 'x'.repeat(4097) },
    {
      ...card,
      details: Array.from({ length: 17 }, () => ({ label: 'a', value: 'b' })),
    },
    { ...card, icon: 'no' },
    { ...card, details: [{ label: 'a', value: '\u0000' }] },
  ]) {
    const registration = s.register(() => input);
    await assert.rejects(s.open(s.record), invalid);
    registration.dispose();
  }
  let calls = 0;
  s.register(() => {
    calls++;
    return card;
  });
  s.records.delete(key);
  s.body
    .getMap('ext:some.other:' + s.record.blockId)
    .set(key, structuredClone(value));
  await assert.rejects(s.open(s.record), missing);
  s.records.set(key, 'x'.repeat(65537));
  await assert.rejects(s.open(s.record), { code: 'limit' });
  s.grant(navigate, false);
  await assert.rejects(s.open(s.note), denied);
  s.grant(read, false);
  assert.throws(() => s.register(), denied);
  assert.equal(calls, 0);
  assert.equal(s.state.opened, 0);
  s.clean();
});

test('a dialog, an unrelated preview, a stale controller and an old caller cannot take over the viewer', async t => {
  const s = await setup(t);
  s.state.blocked = true;
  await assert.rejects(s.open(), { code: 'unavailable' });
  s.state.blocked = false;
  const another = { info: { type: 'doc', docRef: { docId: 'different' } } };
  s.peek.active$.next(another);
  s.peek.show$.next({ value: true });
  await assert.rejects(s.open(), busy);
  assert.equal(s.peek.active$.value, another);
  assert.equal(s.state.released, 0);
  s.peek.close();
  const caller = new AbortController();
  const request = await s.open(s.note, { signal: caller.signal });
  s.peek.active$.next(another);
  assert.deepEqual(await request.closed, { reason: 'replaced' });
  caller.abort();
  request.close();
  assert.equal(s.peek.active$.value, another);
  assert(s.peek.show$.value.value);
  assert.equal(s.state.released, 1);
  s.clean();
});

test('cloud permission checks are fresh, specific to the target, and read-only users may open a preview', async t => {
  const s = await setup(t, true);
  s.server.access.role = 'Collaborator';
  s.binding.set(s.workspace, s.note.docId, true);
  const permissions = [];
  let allowed = true;
  s.binding.permission = async (workspace, right, docId, mode) => {
    permissions.push([workspace.id, right, docId, mode]);
    return allowed;
  };
  const handle = await s.open(s.block);
  assert(permissions.length >= 2);
  for (const permission of permissions) {
    assert.deepEqual(permission, [s.ws.id, 'Doc_Read', s.note.docId, 'fresh']);
  }
  for (const name of topics) assert(s.topic(name).observed, name);
  s.topic('workspace.access.changed').next({
    changed: true,
    reason: 'quota-state-changed',
  });
  assert(s.state.visible);
  s.topic('workspace.members.changed').next({});
  assert.deepEqual(await handle.closed, { reason: 'expired' });
  assert(!s.state.visible);
  s.clean();
  let called = false;
  s.register(() => {
    called = true;
    return card;
  });
  allowed = false;
  await assert.rejects(s.open(s.record), denied);
  allowed = true;
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(s.open(s.record), denied);
  s.server.access.permissions.Workspace_Sync = true;
  s.server.catalog = (_, audience) => ({
    ...audience,
    ids: [],
    hasMore: false,
  });
  await assert.rejects(s.open(s.record), denied);
  assert(!called);
  assert.equal(s.state.opened, 1);
  s.clean();
});

const until = (arrived, pending) =>
  Promise.race([
    arrived.promise,
    pending.then(() => assert.fail('Permission or mount skipped')),
  ]);

test('all four cloud subscriptions must be ready, a disconnect during mount closes the matching surface', async t => {
  const s = await setup(t, true);
  s.server.realtime.subscribe = name => s.topic(name);
  s.calls.length = 0;
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  s.binding.permission = async () => {
    if (s.state.visible) {
      arrived.resolve();
      await release.promise;
    }
    return true;
  };
  const pending = s.open();
  await setImmediate();
  for (const name of topics) assert(s.topic(name).observed, name);
  for (const name of topics.slice(0, 3)) {
    s.topic(name).next({ type: 'ready' });
    s.topic(name).next({ type: 'ready' });
  }
  await setImmediate();
  assert.equal(s.calls.length, 0);
  assert.equal(s.state.opened, 0);
  s.topic(topics[3]).next({ type: 'ready' });
  await until(arrived, pending);
  assert(s.state.visible);
  s.topic('doc.share-state.changed').complete();
  release.resolve();
  await assert.rejects(pending, { code: 'offline' });
  assert(!s.state.visible);
  assert.equal(s.state.released, 1);
  s.clean();
});

test('a late Doc_Read reply cannot authorize a provider or a lost source', async t => {
  for (const reason of [
    'permission',
    'workspace',
    'account',
    'role',
    'history',
    'grant',
    'abort',
    'stop',
    'access',
  ]) {
    const s = await setup(t, true);
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const caller = new AbortController();
    s.binding.permission = async () => {
      arrived.resolve();
      await release.promise;
      return true;
    };
    let called = false;
    s.register(() => {
      called = true;
      return card;
    });
    const pending = s.open(s.record, { signal: caller.signal });
    await until(arrived, pending);
    if (reason === 'permission') s.topic('doc.grants.changed').next({});
    if (reason === 'workspace') s.binding.set();
    if (reason === 'account') s.server.account$.next({ id: 'another' });
    if (reason === 'role') s.topic('workspace.access.changed').next({});
    if (reason === 'history') {
      const current = s.ui.pane.history.location;
      s.ui.change({ pathname: '/elsewhere' });
      s.ui.change(current);
    }
    if (reason === 'grant') s.grant(navigate, false);
    if (reason === 'abort') caller.abort();
    if (reason === 'stop') s.entry.lifetime.dispose();
    if (reason === 'access')
      s.binding.changes.emit({
        kind: 'access',
        docId: s.note.docId,
        source: 'remote',
        added: [],
        changed: [],
        removed: [],
      });
    release.resolve();
    await assert.rejects(pending);
    assert(!called, reason);
    assert.equal(s.state.opened, 0, reason);
    s.clean();
  }
});

test('provider output cannot outlive a removed registration, a changed record or an interrupted user choice', async t => {
  for (const reason of ['replace', 'changed', 'abort', 'access', 'blocked']) {
    const s = await setup(t);
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    const caller = new AbortController();
    let provider;
    const sub = s.register(async (_, signal) => {
      provider = signal;
      arrived.resolve();
      await release.promise;
      return card;
    });
    const pending = s.open(s.record, { signal: caller.signal });
    await until(arrived, pending);
    if (reason === 'replace') {
      sub.dispose();
      s.register(() => assert.fail('Used replacement'));
    }
    if (reason === 'changed') s.records.set(key, structuredClone(value));
    if (reason === 'abort') caller.abort();
    if (reason === 'access') s.grant(read, false);
    if (reason === 'blocked') s.state.blocked = true;
    release.resolve();
    await assert.rejects(pending);
    assert(provider.aborted, reason);
    assert.equal(s.state.opened, 0);
    s.clean();
  }
});

test('an aborted wait for the wrong mounted editor cannot scroll or leave a stale preview open', async t => {
  const s = await setup(t);
  s.state.wrong = true;
  const mounted = Promise.withResolvers();
  s.state.mounted = mounted.resolve;
  const controller = new AbortController();
  const pending = s.open(s.block, { signal: controller.signal });
  await until(mounted, pending);
  const cause = new Error('Cancel');
  controller.abort(cause);
  await assert.rejects(pending, error => error === cause);
  assert.equal(s.state.scrolled, 0);
  assert(!s.state.visible);
  s.clean();
  s.state.uncover = () => s.grant(navigate, false);
  await assert.rejects(s.open());
  assert.equal(s.state.opened, 1);
  s.clean();
});

test('the visible viewer closes on account, grant, workspace, target, registration and lifetime changes', async t => {
  for (const reason of [
    'account',
    'grant',
    'workspace',
    'target',
    'stop',
    'offline',
    'permission',
    'abort',
  ]) {
    const s = await setup(t, true);
    const caller = new AbortController();
    const request = await s.open(s.block, { signal: caller.signal });
    assert(s.state.visible);
    if (reason === 'account') s.server.account$.next({ id: 'different' });
    if (reason === 'grant') s.grant(read, false);
    if (reason === 'workspace') s.binding.set();
    if (reason === 'target') s.blocks.delete(s.block.blockId);
    if (reason === 'stop') s.entry.lifetime.dispose();
    if (reason === 'offline') s.topic('workspace.access.changed').complete();
    if (reason === 'permission') s.topic('doc.share-state.changed').next({});
    if (reason === 'abort') caller.abort();
    assert(!s.state.visible, reason);
    assert.deepEqual(await request.closed, {
      reason:
        reason === 'target'
          ? 'changed'
          : reason === 'abort'
            ? 'cancelled'
            : 'expired',
    });
    assert.equal(s.state.released, 1, reason);
    s.clean();
  }
});
