import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith, Subject } from 'rxjs';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const denied = { code: 'permission_denied' };
const invalid = { code: 'invalid' };
const stale = { code: 'stale' };
const unavailable = { code: 'unavailable' };

async function setup(t, cloud = false, platform = 'mobile') {
  const page = await collaboration(t, {
    cloud,
    personal: true,
    hostClass: app.Host,
    hostOptions: { platform },
    manifest: {
      sdkVersion: '1.1.0',
      platforms: [platform],
      capabilities: [
        'notes.read',
        'editor.observe',
        'workspace.write',
        'workbench.navigate',
      ],
    },
  });
  const { ctx, ws, workspace, server, host, topic } = page;
  const { binding } = host;
  const id = await ctx.docs.create(ws, {
    title: 'Private document',
    blocks: [
      { flavour: 'affine:paragraph', text: 'Sensitive text' },
      { flavour: 'affine:paragraph', text: 'Second line' },
      {
        flavour: 'affine:table',
        props: {
          cells: [
            ['', ''],
            ['', ''],
          ],
        },
      },
    ],
  });
  const other = await ctx.docs.create(ws, { title: 'Another note' });
  const visible = new Set([id, other]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    hasMore: false,
    ids: only.filter(id => visible.has(id)).toSorted(),
  });
  server.realtime.subscribe = name =>
    topic(name).pipe(startWith({ type: 'ready' }));
  const document = workspace.docCollection.docs.get(id);
  const store = document.getStore({ id }).load();
  const body = document.spaceDoc;
  const blocks = body.getMap('blocks');
  t.after(binding.attach(body, store.history.undoManager));
  const doc = await ctx.docs.get(ws, id);
  t.after(() => doc.dispose());
  const [first, second] = doc
    .blocks()
    .filter(item => item.flavour === 'affine:paragraph')
    .map(item => item.id);
  binding.set(workspace, id);
  const target = (key = first, offset = 0, length = 9) => ({
    workspace: ws.id,
    doc: id,
    id: key,
    kind: offset < 0 ? 'block' : 'text',
    offset,
    length,
    selected:
      offset < 0
        ? ''
        : blocks
            .get(key)
            .get('prop:text')
            .toString()
            .slice(offset, offset + length),
    flavour: 'affine:paragraph',
    writable: !binding.readOnly,
    revision: app.blockRevision(blocks, key),
  });
  let selection = [target()];
  const select = (...targets) => {
    selection = targets;
    host.actions.selectionChanged.emit();
  };
  host.actions.read = () => selection;
  const received = [];
  const register = (surface, custom = {}) =>
    ctx.mobile.registerAction(ws, {
      id: surface,
      title: 'Mobile · همراه',
      surface,
      run(place, signal) {
        received.push({ place, signal });
      },
      ...custom,
    });
  const items = (surface, docId = id) =>
    app.mobileActions(host, surface, ws.id, docId);
  const grant = (name, value) =>
    host.grants.set(host.entries.get(plugin), [name], value);
  return {
    ...page,
    id,
    other,
    first,
    second,
    table: doc.blocks().find(block => block.flavour === 'affine:table').id,
    visible,
    binding,
    blocks,
    target,
    select,
    received,
    register,
    items,
    grant,
  };
}

test('desktop hosts report unavailable without retaining any mobile registrations', async t => {
  for (const platform of ['web', 'desktop']) {
    const s = await setup(t, false, platform);
    assert.throws(() => s.register('selection'), unavailable);
    assert.deepEqual(s.items('selection'), []);
  }
});

test('native platforms and mobile web register localized actions for the current workspace only', async t => {
  for (const platform of ['mobile', 'android', 'ios']) {
    const s = await setup(t, false, platform);
    const sub = s.register('navigation');
    assert.equal(s.items('navigation')[0].title, 'Mobile · همراه');
    assert.equal(s.items('navigation')[0].owner, plugin);
    assert.deepEqual(app.mobileActions(s.host, 'navigation', 'other'), []);
    assert.deepEqual(s.received, []);
    const first = s.items('navigation')[0];
    await first.run();
    assert.deepEqual(s.received[0].place, {
      workspaceId: s.ws.id,
      surface: 'navigation',
    });
    assert.ok(s.received[0].signal.aborted);
    sub.dispose();
    assert.equal(first.valid(), false);
    await assert.rejects(first.run(), stale);
  }
});

test('unsafe labels, duplicate action IDs, extra fields and excessive registrations fail before rendering', async t => {
  const s = await setup(t);
  for (const extra of [
    { id: 'bad key' },
    { title: ' ' },
    { title: 'a\nb' },
    { title: 'a'.repeat(101) },
    { title: 'a\u202eb' },
    { style: 'bold' },
    { run: undefined },
    { write: true },
  ])
    assert.throws(() => s.register('share', extra), invalid);
  assert.throws(() => s.register('unknown'), invalid);
  s.register('share');
  assert.throws(() => s.register('navigation', { id: 'share' }), invalid);
  for (const id of ['one', 'two', 'three']) s.register('share', { id });
  assert.throws(() => s.register('share', { id: 'four' }), { code: 'limit' });
  assert.equal(s.items('share').length, 4);
});

test('a selection action receives only detached block coordinates and revision, with no text or file data', async t => {
  const s = await setup(t, true);
  s.register('selection');
  const first = s.target();
  const second = s.target(s.second, -1, 0);
  s.select(first, second);
  const item = s.items('selection')[0];
  await item.run();
  const { place } = s.received[0];
  assert.deepEqual(place, {
    surface: 'selection',
    workspaceId: s.ws.id,
    docId: s.id,
    places: [
      {
        kind: 'text',
        id: s.first,
        offset: 0,
        length: 9,
        revision: first.revision,
      },
      {
        kind: 'block',
        id: s.second,
        offset: -1,
        length: 0,
        revision: second.revision,
      },
    ],
  });
  assert.ok(!JSON.stringify(place).includes(first.selected));
  place.places[0].id = 'changed';
  assert.equal(s.host.actions.read()[0].id, s.first);
  assert.equal(s.topic('doc.grants.changed').observed, false);
});

test('empty ranges, missing blocks, excessive selections and stale native identities never invoke handlers', async t => {
  const s = await setup(t);
  s.register('selection');
  const item = s.items('selection')[0];
  for (const selection of [
    [],
    [s.target(s.first, 2, 0)],
    [{ ...s.target(), doc: s.other }],
    [{ ...s.target(), id: 'missing' }],
    Array.from({ length: 33 }, () => s.target()),
  ]) {
    s.select(...selection);
    assert.deepEqual(s.items('selection'), []);
    await assert.rejects(item.run(), stale);
  }
  s.select(s.target());
  const old = s.host.actions.hasMore;
  s.host.actions.hasMore = () => true;
  assert.deepEqual(s.items('selection'), []);
  await assert.rejects(item.run(), stale);
  s.host.actions.hasMore = old;
  const live = s.items('selection')[0];
  s.blocks.get(s.first).get('prop:text').insert(0, 'updated');
  await assert.rejects(live.run(), stale);
  assert.deepEqual(s.received, []);
});

test('share actions recheck the active note and catalog and offer no publication authority', async t => {
  const s = await setup(t, true);
  s.register('share');
  const item = s.items('share')[0];
  assert.deepEqual(s.items('share', s.other), []);
  s.visible.delete(s.id);
  await assert.rejects(item.run(), denied);
  s.visible.add(s.id);
  await item.run();
  assert.deepEqual(s.received[0].place, {
    surface: 'share',
    workspaceId: s.ws.id,
    docId: s.id,
  });
  s.binding.set(s.workspace, s.other);
  await assert.rejects(item.run(), stale);
  assert.equal(s.received.length, 1);
});

test('workspace-only controls never query notes and creation requires a fresh Workspace_CreateDoc answer', async t => {
  const s = await setup(t, true);
  s.grant('notes.read', false);
  s.register('navigation');
  s.register('quick-create');
  s.binding.set(s.workspace);
  const checks = [];
  let permit = false;
  s.binding.permission = async (ws, name, id, mode) => {
    checks.push({ workspace: ws.id, name, id, mode });
    return permit;
  };
  const before = s.calls.length;
  await s.items('navigation')[0].run();
  const item = s.items('quick-create')[0];
  await assert.rejects(item.run(), denied);
  permit = true;
  await item.run();
  assert.deepEqual(
    checks,
    Array.from({ length: 2 }, () => ({
      workspace: s.ws.id,
      name: 'Workspace_CreateDoc',
      id: undefined,
      mode: 'fresh',
    }))
  );
  assert.equal(s.received.length, 2);
  assert.deepEqual(s.received[1].place, {
    surface: 'quick-create',
    workspaceId: s.ws.id,
  });
  assert.ok(
    !s.calls
      .slice(before)
      .some(call => call.name === 'workspace.documents.page')
  );
  s.grant('workbench.navigate', false);
  assert.deepEqual(s.items('navigation'), []);
  assert.equal(s.items('quick-create').length, 1);
});

test('selection write actions require the editor and server to allow update, including on mobile read-only pages', async t => {
  const s = await setup(t, true);
  s.register('selection');
  s.register('selection', { id: 'write', write: true });
  s.binding.set(s.workspace, s.id, true);
  s.select(s.target());
  const [read, write] = s.items('selection');
  assert.ok(write.disabled);
  await assert.rejects(write.run(), denied);
  await read.run();
  s.binding.set(s.workspace, s.id);
  s.select(s.target());
  let checked;
  s.binding.permission = async (_ws, action, id, mode) => {
    checked = [action, id, mode];
    return false;
  };
  await assert.rejects(s.items('selection')[1].run(), denied);
  assert.deepEqual(checked, ['Doc_Update', s.id, 'fresh']);
  assert.equal(s.received.length, 1);
  s.grant('workspace.write', false);
  assert.equal(s.items('selection').length, 1);
  s.grant('editor.observe', false);
  assert.equal(s.items('selection').length, 0);
});

test('selection changes and page switches during authorization cancel the original intent even after switching back', async t => {
  const s = await setup(t, true);
  s.register('selection');
  for (const what of ['selection', 'page']) {
    const request = Promise.withResolvers();
    const release = Promise.withResolvers();
    s.server.before = name => {
      if (name === 'workspace.documents.page') {
        request.resolve();
        return release.promise;
      }
    };
    const pending = s.items('selection')[0].run();
    await request.promise;
    if (what === 'selection') {
      s.select(s.target(s.second, 0, 3));
      s.select(s.target());
    } else {
      s.binding.set(s.workspace, s.other);
      s.binding.set(s.workspace, s.id);
    }
    release.resolve();
    await assert.rejects(pending);
  }
  assert.equal(s.received.length, 0);
});

test('a held check cannot turn an empty cell into a whole table at the same position', async t => {
  const s = await setup(t, true);
  s.register('selection');
  const cell = {
    ...s.target(s.table, -1, 0),
    kind: 'cell',
    flavour: 'affine:table',
  };
  s.select(cell);
  assert.equal(s.ctx.selection.isCurrent([cell]), true);
  const request = Promise.withResolvers();
  const release = Promise.withResolvers();
  s.server.before = name => {
    if (name === 'workspace.documents.page') {
      request.resolve();
      return release.promise;
    }
  };
  const item = s.items('selection')[0];
  const pending = item.run();
  await request.promise;
  s.select({ ...cell, kind: 'block' });
  assert.equal(s.ctx.selection.isCurrent([cell]), false);
  assert.equal(item.valid(), false);
  release.resolve();
  await assert.rejects(pending);
  assert.equal(s.received.length, 0);
});

test('superseded account and workspace registrations expire, and grant loss aborts running actions', async t => {
  const s = await setup(t, true);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  s.register('selection', {
    run: (_, signal) => {
      started.resolve(signal);
      return finish.promise;
    },
  });
  s.register('navigation');
  const item = s.items('selection')[0];
  const pending = item.run();
  const live = await started.promise;
  await assert.rejects(item.run(), { code: 'busy' });
  s.grant('editor.observe', false);
  assert.ok(live.aborted);
  await assert.rejects(pending);
  finish.resolve();
  s.server.account$.next({ id: 'bob' });
  s.server.account$.next({ id: 'alice' });
  assert.deepEqual(s.items('navigation'), []);
  s.register('navigation');
  s.binding.set(undefined);
  s.binding.set(s.workspace);
  assert.deepEqual(s.items('navigation'), []);
});

test('unknown membership and malformed audience responses block even workspace-only actions', async t => {
  const s = await setup(t, true);
  s.register('navigation');
  const item = s.items('navigation')[0];
  s.server.access.role = 'Unknown';
  await assert.rejects(item.run(), denied);
  s.server.access.role = 'Owner';
  s.server.responseScope = () => ({ workspaceId: 'other' });
  await assert.rejects(item.run(), denied);
  assert.equal(s.received.length, 0);
});
test('a disconnect cancels a held share check and reconnect never replays the invocation', async t => {
  const s = await setup(t, true);
  let link = new Subject();
  s.server.realtime.subscribe = name =>
    (name === 'workspace.access.changed' ? link : s.topic(name)).pipe(
      startWith({ type: 'ready' })
    );
  s.register('share');
  const request = Promise.withResolvers();
  const release = Promise.withResolvers();
  s.server.before = name => {
    if (name === 'workspace.documents.page') {
      request.resolve();
      return release.promise;
    }
  };
  const pending = s.items('share')[0].run();
  await request.promise;
  link.complete();
  release.resolve();
  await assert.rejects(pending);
  link = new Subject();
  assert.equal(s.received.length, 0);
  assert.equal(link.observed, false);
  await s.items('share')[0].run();
  assert.equal(s.received.length, 1);
  assert.equal(link.observed, false);
});
