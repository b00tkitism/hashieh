import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { Window } from 'happy-dom';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write';
const inspect = 'test.inspect',
  change = 'test.change';
const badge = 'نمونه <script>';
const action = (id, editor = {}) => ({
  id,
  title: id,
  editor: { surfaces: ['more'], selection: 'block', ...editor },
});

async function setup(
  t,
  cloud = false,
  capabilities = [read, write],
  commands = []
) {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    manifest: { capabilities, contributes: { commands } },
  });
  const { ctx, host, ws, server, workspace } = page;
  const { binding, actions } = host;
  const doc = await ctx.docs.create(ws, {
    title: 'Block extras',
    blocks: [{ flavour: 'affine:paragraph', text: 'Original' }],
  });
  const note = workspace.docCollection.docs.get(doc);
  note.getStore({ id: doc }).load();
  const { id, flavour } = (await ctx.docs.readBlocks(ws, doc)).find(
    row => row.flavour === 'affine:paragraph'
  );
  binding.set(workspace, doc);
  const calls = [];
  const add = (command, run = at => calls.push(at)) =>
    ctx.commands.add({ ...command, run });
  const reader = add(action(inspect));
  const writer = add(action(change, { write: true }));
  const visible = new Set([doc]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(key => visible.has(key)).toSorted(),
    hasMore: false,
  });
  const target = () => ({
    workspace: ws.id,
    doc,
    id,
    flavour,
    revision: app.blockRevision(page.text(doc), id),
    kind: 'block',
    offset: -1,
    length: 0,
    selected: '',
    writable: !binding.readOnly,
  });
  const groups = actions.extras.groups;
  const item = {
    blockId: id,
    before: 'Before',
    after: 'After',
    badge,
    actions: [inspect, change],
  };
  const register = (rows = [item], key = doc) =>
    ctx.ui.registerBlockExtras(ws, key, rows);
  const set = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  const current = () => [...groups][0];
  return {
    ...page,
    binding,
    doc,
    id,
    calls,
    add,
    reader,
    writer,
    visible,
    target,
    groups,
    item,
    register,
    current,
    set,
  };
}

test('extras are bounded plain values for distinct blocks and owned editor commands', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('native-block-extras'));
  s.add({ id: 'test.app', title: 'Application command' });
  s.add(action('test.caret', { selection: 'caret' }));
  s.add(action('test.text', { selection: 'text' }));
  for (const bad of [
    {},
    { badge: '' },
    { badge: 'a\n' },
    { badge: 'a\u202eb' },
    { badge: 'a'.repeat(61) },
    { before: 'b'.repeat(257) },
    { badge, blockId: '../other' },
    { badge, onclick() {} },
    { html: '<b>' },
    { actions: [] },
    { actions: [inspect, inspect] },
    { actions: ['other.plugin'] },
    { actions: ['test.app'] },
    { actions: ['test.caret'] },
    { actions: ['test.text'] },
  ])
    await assert.rejects(s.register([{ blockId: s.id, ...bad }]), {
      code: 'invalid',
    });
  await assert.rejects(s.register([]), { code: 'invalid' });
  await assert.rejects(s.register(Array.from({ length: 129 }, () => s.item)), {
    code: 'invalid',
  });
  await assert.rejects(s.register([s.item, s.item]), { code: 'conflict' });
  await assert.rejects(s.register([s.item], 'not-readable'), {
    code: 'permission_denied',
  });
  const sub = await s.register();
  const [copy] = s.current().blocks;
  s.item.actions.pop();
  s.item.before = 'Changed';
  assert.equal(copy.before, 'Before');
  assert.equal(copy.badge, badge);
  assert.deepEqual(copy.actions, [inspect, change]);
  await assert.rejects(s.register(), { code: 'conflict' });
  sub.dispose();
  sub.dispose();
  assert.equal(s.groups.size, 0);
});

test('registration checks note read and command write grants independently', async t => {
  const none = await setup(t, false, [write]);
  await assert.rejects(none.register(), { code: 'missing_capability' });
  const s = await setup(t);
  s.set(write, false);
  await assert.rejects(s.register(), { code: 'permission_denied' });
  const sub = await s.register([{ blockId: s.id, badge, actions: [inspect] }]);
  assert(s.current().visible());
  s.set(read, false);
  assert.equal(s.groups.size, 0);
  sub.dispose();
});

test('source, whole block, flavour, multiple, presentation, readonly and replacement guards', async t => {
  const s = await setup(t);
  const many = 'test.many';
  s.add(action(many, { multiple: true, flavours: ['affine:paragraph'] }));
  const seen = [];
  let answer = { title: 'مشاهده', active: true };
  s.ctx.commands.present(inspect, (at, source) => {
    seen.push({ at, source });
    return answer;
  });
  await s.register([{ ...s.item, actions: [inspect, change, many] }]);
  const group = s.current(),
    at = s.target();
  assert.deepEqual(group.button(inspect, at), answer);
  assert.deepEqual(seen, [{ at, source: 'block' }]);
  assert.equal(await group.run(inspect, at, () => true, answer.title), true);
  assert.equal(await group.run(many, at, () => true, many), true);
  assert.deepEqual(s.calls, [at, [at]]);
  assert.equal(await group.run(inspect, at, () => true, 'Old label'), false);
  for (const bad of [
    { doc: 'another' },
    { id: 'another' },
    { workspace: 'other' },
    { offset: 0 },
    { kind: 'text' },
    { selected: 'private' },
    { flavour: 'affine:image' },
  ])
    assert.equal(group.button(inspect, { ...at, ...bad }), undefined);
  for (answer of [
    false,
    { disabled: true },
    { items: [{ id: 'a', title: 'Pick' }] },
    { title: 'a\u202eb' },
  ])
    assert.equal(group.button(inspect, at), undefined);
  answer = undefined;
  s.binding.set(s.workspace, s.doc, true);
  assert.equal(group.button(change, s.target()), undefined);
  assert.equal(await group.run(change, at, () => true, change), false);
  assert.equal(await group.run(inspect, s.target(), () => true, inspect), true);
  assert.equal(s.calls.at(-1).writable, false);
  s.reader.dispose();
  s.add(action(inspect));
  assert.equal(group.button(inspect, s.target()), undefined);
  assert.equal(
    await group.run(inspect, s.target(), () => true, inspect),
    false
  );
});

test('cloud checks membership, private note access and a fresh write reply for each click', async t => {
  const s = await setup(t, true);
  const denied = { code: 'permission_denied' };
  const rights = s.server.access.permissions;
  rights.Workspace_Sync = false;
  await assert.rejects(s.register(), denied);
  rights.Workspace_Sync = true;
  s.visible.delete(s.doc);
  await assert.rejects(s.register(), denied);
  s.visible.add(s.doc);
  s.server.actor = 'other';
  await assert.rejects(s.register());
  s.server.actor = 'alice';
  const checks = [];
  s.binding.permission = async (_, right, id, mode) => {
    checks.push({ right, id, mode });
    return checks.length < 3;
  };
  await s.register();
  const group = s.current();
  const run = () => group.run(change, s.target(), () => true, change);
  assert.equal(await run(), true);
  assert.equal(await run(), false);
  assert.equal(group.button(change, s.target()), undefined);
  assert.deepEqual(
    checks,
    Array.from({ length: 3 }, () => ({
      right: 'Doc_Update',
      id: s.doc,
      mode: 'fresh',
    }))
  );
  assert.equal(s.calls.length, 1);
  s.visible.delete(s.doc);
  assert.equal(
    await group.run(inspect, s.target(), () => true, inspect),
    false
  );
  assert(group.signal.aborted);
  assert.equal(s.calls.length, 1);
});

test('a late role check cannot redirect a command after edit, pane switch, replacement, access change or disposal', async t => {
  for (const reason of [
    'edited',
    'pane',
    'command',
    'grant',
    'account',
    'workspace',
    'dispose',
  ]) {
    const s = await setup(t, true);
    const sub = await s.register();
    const group = s.current(),
      at = s.target();
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    let live = true;
    s.binding.permission = async () => {
      arrived.resolve();
      return release.promise;
    };
    const pending = group.run(change, at, () => live, change);
    await arrived.promise;
    if (reason === 'edited')
      s.text(s.doc).get(s.id).get('prop:text').insert(0, 'x');
    if (reason === 'pane') live = false;
    if (reason === 'command') {
      s.writer.dispose();
      s.add(action(change, { write: true }));
    }
    if (reason === 'grant') s.set(write, false);
    if (reason === 'account') s.server.account$.next({ id: 'bob' });
    if (reason === 'workspace') s.binding.set();
    if (reason === 'dispose') sub.dispose();
    release.resolve(true);
    assert.equal(await pending, false, reason);
    assert.deepEqual(s.calls, [], reason);
  }
});

test('cloud subscriptions hide immediately on invalidation and stop on lost access and disconnect', async t => {
  const s = await setup(t, true);
  const grants = s.topic('doc.grants.changed');
  await s.register();
  const group = s.current();
  assert(group.visible());
  s.visible.delete(s.doc);
  grants.next({});
  assert.equal(group.visible(), false);
  await setImmediate();
  assert.equal(s.groups.size, 0);
  assert(!grants.observed);
  s.visible.add(s.doc);
  await s.register();
  grants.complete();
  assert.equal(s.groups.size, 0);
});

test('a pending registration holds its slot and cannot survive a stopped plugin', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.server.before = async name => {
    if (name === 'workspace.access.get') {
      started.resolve();
      await release.promise;
    }
  };
  const pending = s.register();
  await started.promise;
  await assert.rejects(s.register(), { code: 'conflict' });
  s.host.entries.get(plugin).lifetime.dispose();
  release.resolve();
  await assert.rejects(pending);
  assert.equal(s.groups.size, 0);
  assert(!s.topic('doc.grants.changed').observed);
});
test('a manifest handler cannot be replaced under a pending click, even by the same function', async t => {
  const id = 'test.saved';
  const s = await setup(t, true, [read, write], [action(id, { write: true })]);
  const run = at => s.calls.push(at);
  const old = s.ctx.commands.register(id, run);
  await s.register([{ blockId: s.id, actions: [id] }]);
  const group = s.current();
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.binding.permission = async () => {
    started.resolve();
    return release.promise;
  };
  const pending = group.run(id, s.target(), () => true, id);
  await started.promise;
  old.dispose();
  s.ctx.commands.register(id, run);
  release.resolve(true);
  assert.equal(await pending, false);
  assert.equal(group.button(id, s.target()), undefined);
  assert.deepEqual(s.calls, []);
});

test('synchronous access disconnect during setup still releases all subscriptions', async t => {
  const s = await setup(t, true);
  const selected = s.binding.activeChanged;
  const subscribe = selected.subscribe;
  let listening = 0;
  selected.subscribe = listener => {
    const off = subscribe(listener);
    listening++;
    return () => {
      listening--;
      off();
    };
  };
  s.topic('doc.grants.changed').complete();
  await assert.rejects(s.register());
  assert.equal(s.groups.size, 0);
  assert.equal(listening, 0);
  assert(!s.topic('doc.share-state.changed').observed);
  assert(!s.topic('workspace.access.changed').observed);
});

test('two panes own separate controls and an embedded copy cannot take the outer block’s controls', async t => {
  const s = await setup(t);
  const win = new Window();
  t.after(() => win.close());
  const doc = win.document;
  const ui = new app.BlockExtraViews();
  const panes = [];
  let active;
  const create = parent => {
    const editor = doc.createElement('editor-host');
    const page = doc.createElement('affine-page-root');
    const block = doc.createElement('affine-paragraph');
    const outer = doc.createElement('div');
    outer.className = 'affine-block-component';
    outer.textContent = 'Original';
    block.viewType = 'display';
    block.host = editor;
    block.dataset.blockId = s.id;
    editor.view = { getBlock: id => (id === s.id ? block : null) };
    editor.store = { id: s.doc };
    block.append(outer);
    page.append(block);
    editor.append(page);
    parent.append(editor);
    const pane = { editor, target: s.target, current: () => active === editor };
    const draw = () => ui.draw(pane, s.groups);
    const after = () => block.querySelector('[data-native-block-extra=after]');
    const controls = () => after()?.shadowRoot.querySelectorAll('button');
    panes.push(pane);
    return { editor, block, outer, draw, controls, after };
  };
  const sub = await s.register();
  const a = create(doc.body),
    b = create(doc.body),
    nested = create(a.editor);
  a.editor.prepend(nested.editor);
  active = a.editor;
  a.draw();
  b.draw();
  assert.equal(nested.after(), null);
  assert.equal(a.block.textContent, 'Original');
  assert.equal(a.controls().length, 2);
  assert.equal(b.controls().length, 2);
  assert.notEqual(a.controls()[0], b.controls()[0]);
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  s.binding.permission = async () => {
    started.resolve();
    return release.promise;
  };
  const old = a.controls()[1];
  old.click();
  await started.promise;
  ui.clear(a.editor);
  active = b.editor;
  release.resolve(true);
  await setImmediate();
  assert.deepEqual(s.calls, []);
  assert(!old.isConnected);
  assert.equal(b.controls().length, 2);
  const oldRenderer = b.outer;
  const replacement = oldRenderer.cloneNode(true);
  oldRenderer.replaceWith(replacement);
  const staleButton = b.controls()[0];
  b.draw();
  assert(!staleButton.isConnected);
  b.controls()[0].click();
  await setImmediate();
  assert.deepEqual(s.calls, [s.target()]);
  sub.dispose();
  assert.equal(b.after(), null);
  assert.equal(b.block.textContent, 'Original');
  for (const pane of panes) ui.clear(pane.editor);
});
