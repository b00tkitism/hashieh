import assert from 'node:assert/strict';
import { test } from 'node:test';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';

const read = 'notes.read',
  write = 'workspace.write',
  observe = 'editor.observe',
  copy = 'canvas.export';
const grantNames = [read, write, observe, copy];
const denied = { code: 'permission_denied' },
  missing = { code: 'missing_capability' },
  stale = { code: 'stale' },
  invalid = { code: 'invalid' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await wait(10);
  }
  assert.fail('Expected a canvas event');
}

async function setup(t, cloud = false, capabilities = grantNames) {
  const space = await collaboration(t, {
    hostClass: app.Host,
    cloud,
    personal: true,
    manifest: { capabilities: [...new Set([...capabilities, write])] },
  });
  const { ctx, ws, workspace, server, host } = space;
  const id = await ctx.docs.create(ws, {
    title: 'Private board',
    mode: 'edgeless',
  });
  const binding = host.binding;
  binding.set(workspace, id);
  const entry = host.entries.get(plugin);
  const body = workspace.docCollection.docs.get(id).spaceDoc;
  const visible = new Set([id]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(k => visible.has(k)).toSorted(),
    hasMore: false,
  });
  const reviews = [],
    calls = [];
  const approval = { answer: () => false };
  const context = {
    host,
    entry,
    check: name => host.grants.check(entry, name),
    confirm: async change => {
      reviews.push(change);
      return approval.answer(change);
    },
  };
  const set = (name, enabled) => host.grants.set(entry, [name], enabled);
  const models = new Map([
    ['a', { kind: 'shape' }],
    ['b', { kind: 'frame' }],
    ['c', { kind: 'frame' }],
  ]);
  const blocks = new Map();
  const scope = new app.Lifetime();
  const selectionCallbacks = new Set();
  const store = {
    id,
    spaceDoc: body,
    readonly$: app.appSignal(false),
    getModelById: key => blocks.get(key),
  };
  const editor = { store, querySelector: () => null };
  const selection = {
    editing: false,
    selectedIds: ['a'],
    slots: {
      updated: {
        subscribe(fn) {
          selectionCallbacks.add(fn);
          return { unsubscribe: () => selectionCallbacks.delete(fn) };
        },
      },
    },
  };
  const tools = {
    currentToolName$: app.appSignal('default'),
    currentToolOption$: app.appSignal({ toolType: { toolName: 'default' } }),
  };
  const spaceKey = app.appSignal(false);
  const gfx = {
    keyboard: { spaceKey$: spaceKey },
    doc: store,
    tool: tools,
    selection,
    getElementById: key => models.get(key),
  };
  const tool = (name, options = {}) => {
    tools.currentToolName$.value = name;
    tools.currentToolOption$.value = { toolType: { toolName: name }, options };
  };
  const select = (...ids) => {
    selection.selectedIds = ids;
    for (const fn of selectionCallbacks) fn();
  };
  const scene = {
    editor,
    gfx,
    scope,
    guard: () => scope.assertActive(),
    readonly: () => store.readonly$.value,
    query: () => [...models.keys()].map(id => ({ id })),
    elements: () => [...models.keys()],
    element: key => models.get(key),
  };
  const api = app.canvasActions(scene, context);
  const register = (changes = {}) =>
    api.registerAction({
      id: 'cut',
      placement: 'selection',
      title: 'انتخاب شکل‌ها',
      run: target => {
        calls.push(target);
      },
      ...changes,
    });
  const menu = (where = 'selection', owner = editor) =>
    host.actions.board.menu(owner, where);
  const click = (where = 'selection') => {
    const current = menu(where);
    assert.equal(current.items.length, 1);
    return current.run(current.items[0].id);
  };
  t.after(app.trackPresentation(editor, gfx));
  t.after(() => scope.dispose());
  return {
    ...space,
    spaceKey,
    api,
    context,
    calls,
    register,
    menu,
    click,
    editor,
    scope,
    select,
    selection,
    selectionCallbacks,
    tool,
    models,
    blocks,
    store,
    visible,
    approval,
    reviews,
    id,
    body,
    set,
    binding,
  };
}

test('canvas actions use the editor that rendered the menu and never a replacement', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('canvas-actions'));
  const registered = s.register({ kinds: ['shape'] });
  assert.equal(s.menu('selection', {}).items.length, 0);
  assert.throws(() => s.register(), { code: 'conflict' });
  const old = s.menu();
  const key = old.items[0].id;
  s.select('b');
  assert.equal(s.menu().items.length, 0);
  await assert.rejects(old.run(key), stale);
  s.select('a');
  s.models.set('a', { kind: 'shape' });
  await assert.rejects(old.run(key), stale);
  const next = s.menu();
  registered.dispose();
  s.register();
  await assert.rejects(next.run(key), stale);
  await assert.rejects(s.menu().run('missing'), stale);
  await s.click();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(s.calls[0].ids, ['a']);
  assert.equal(s.calls[0].workspaceId, s.ws.id);
  assert.equal(s.calls[0].docId, s.id);
  assert(!('file' in s.calls[0]));
  s.scope.dispose();
  assert(s.calls[0].signal.aborted);
  assert.deepEqual(s.menu().items, []);
});

test('frame entries only accept frames, locked and read-only items cannot receive writes', async t => {
  const s = await setup(t);
  s.register({ placement: 'frame' });
  s.register({ id: 'write', write: true });
  assert(!s.menu('frame').items.length);
  s.select('b', 'a');
  assert(!s.menu('frame').items.length);
  s.select('b', 'c');
  s.models.get('c').locked = true;
  assert(!s.menu().items.length);
  assert.equal(s.menu('frame').items.length, 1);
  s.models.get('c').locked = false;
  s.store.readonly$.value = true;
  assert(!s.menu().items.length);
  await s.click('frame');
  s.selection.editing = true;
  assert(!s.menu('frame').items.length);
  s.selection.editing = false;
  s.select();
  assert(!s.menu('frame').items.length);
  assert.equal(s.calls.length, 1);
});

for (const name of grantNames)
  test(
    'canvas actions require ' + name + ' for the appropriate operations',
    async t => {
      const s = await setup(
        t,
        false,
        grantNames.filter(item => item !== name)
      );
      const writing = name === write;
      if (writing) s.set(write, false);
      if (name === observe || name === read) {
        await assert.rejects(s.api.toolState(), missing);
        assert.throws(() => s.api.watchTools(() => {}), missing);
        assert.throws(() => s.register(), missing);
      } else {
        assert.equal((await s.api.toolState()).tool, 'select');
        s.register().dispose();
      }
      if (!writing) await assert.rejects(s.api.render({ ids: ['a'] }), missing);
      assert.throws(
        () =>
          s.register(
            writing ? { write: true } : { placement: 'export', format: 'png' }
          ),
        writing ? denied : missing
      );
      assert(!s.reviews.length);
    }
  );

test('export checks the requested subset, board and format and a decline cannot be replayed', async t => {
  const s = await setup(t, true);
  s.register({ placement: 'export', format: 'png' });
  const permission = [];
  s.binding.permission = async (_, right, id, mode) => {
    permission.push([right, id, mode]);
    return true;
  };
  await s.click('export');
  await s.click('export');
  assert.equal(s.reviews.length, 2);
  assert.deepEqual(s.reviews[0].doc, { id: s.id, title: 'Private board' });
  assert.deepEqual(s.reviews[0].ids, ['a']);
  assert.equal(s.reviews[0].format, 'png');
  assert.equal(s.reviews[0].kind, 'canvas-export');
  assert.equal(s.reviews[0].plugin.id, plugin);
  assert.equal(s.calls.length, 0);
  assert.deepEqual(permission[0], ['Doc_Copy', s.id, 'fresh']);
  await assert.rejects(
    s.api.render({ ids: ['c'], bounds: [0, 0, 80, 40], format: 'pdf' }),
    { name: 'AbortError' }
  );
  assert.deepEqual(s.reviews[2].bounds, [0, 0, 80, 40]);
  assert.equal(s.reviews[2].action, undefined);
  await assert.rejects(s.api.render(), { name: 'AbortError' });
  assert.equal(s.reviews[3].ids, undefined);
  s.binding.permission = async () => false;
  await assert.rejects(s.api.render(), denied);
  await assert.rejects(s.click('export'), denied);
  assert.equal(s.reviews.length, 4);
});

test('a concurrent edit or changed selection during approval invalidates every export path', async t => {
  const s = await setup(t);
  s.register({ placement: 'export', format: 'png' });
  s.approval.answer = () => {
    s.select('b');
    return true;
  };
  await assert.rejects(s.click('export'), stale);
  s.approval.answer = () => {
    s.body.getMap('changed').set('n', s.reviews.length);
    return true;
  };
  await assert.rejects(s.click('export'), stale);
  await assert.rejects(s.api.render({ ids: ['a'] }), stale);
  assert.equal(s.calls.length, 0);
});

test('a frame containing a nested embed cannot carry it into a file', async t => {
  const s = await setup(t);
  s.register({ placement: 'export', format: 'svg' });
  s.models.get('b').childIds = ['c'];
  s.blocks.set('c', { flavour: 'affine:note', children: [{ id: 'inner' }] });
  s.blocks.set('inner', { flavour: 'affine:embed-synced-doc', children: [] });
  s.select('b');
  for (const copy of [
    () => s.click('export'),
    () => s.api.render({ ids: ['b'] }),
    () => s.api.render({ bounds: [0, 0, 60, 60] }),
  ])
    await assert.rejects(copy(), { code: 'unavailable' });
  assert.equal(s.reviews.length, 0);
});

test('an allowed reply superseded while awaiting Doc_Copy or Doc_Update cannot release the selection', async t => {
  const s = await setup(t, true);
  s.register({ placement: 'export', format: 'svg' });
  s.register({ id: 'write', write: true });
  const asked = [];
  s.binding.permission = async (_, right, id, mode) => {
    asked.push([right, id, mode]);
    s.binding.accessChanged.emit();
    return true;
  };
  await assert.rejects(s.click('export'), { code: 'unavailable' });
  await assert.rejects(s.click(), { code: 'unavailable' });
  assert.deepEqual(asked, [
    ['Doc_Copy', s.id, 'fresh'],
    ['Doc_Update', s.id, 'fresh'],
  ]);
  assert.equal(s.reviews.length, 0);
  assert.equal(s.calls.length, 0);
});

test('a late read when membership or note access changed cannot expose state or run an action', async t => {
  const s = await setup(t, true);
  s.register();
  s.visible.clear();
  await assert.rejects(s.click(), denied);
  await assert.rejects(s.api.toolState(), denied);
  s.visible.add(s.id);
  s.server.catalog = ({ only }, audience) => {
    s.binding.invalidate(s.id, 'access');
    return { ...audience, ids: only, hasMore: false };
  };
  await assert.rejects(s.click(), { code: 'unavailable' });
  s.server.access.permissions.Workspace_Sync = false;
  await assert.rejects(s.api.toolState(), denied);
  assert(!s.calls.length);
});

test('disposing while a callback stalls ends it and releases native listeners', async t => {
  const s = await setup(t);
  let pending;
  const attached = new Set();
  const on = s.body.on.bind(s.body);
  const off = s.body.off.bind(s.body);
  s.body.on = (name, fn) => {
    if (name === 'update') attached.add(fn);
    return on(name, fn);
  };
  s.body.off = (name, fn) => {
    attached.delete(fn);
    return off(name, fn);
  };
  const sub = s.register({
    run: ({ signal }) => {
      pending = signal;
      return new Promise(() => {});
    },
  });
  const menu = s.menu();
  const waiting = s.click();
  await until(() => pending);
  assert.equal(attached.size, 0);
  await assert.rejects(menu.run(menu.items[0].id), { code: 'busy' });
  sub.dispose();
  assert(pending.aborted);
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(attached.size, 0);
});

test('tool changes include selection, editing and read-only state without exposing private tool settings', async t => {
  const s = await setup(t);
  const changes = [];
  const sub = s.api.watchTools(event => changes.push(event));
  await until(() => changes.length);
  assert.deepEqual(changes[0], {
    status: 'ready',
    changes: ['initial'],
    state: {
      tool: 'select',
      readonly: false,
      editing: false,
      selection: ['a'],
      presentation: null,
    },
  });
  changes[0].state.selection.length = 0;
  s.selection.editing = true;
  s.select('b', 'c');
  s.store.readonly$.value = true;
  s.tool('brush', { color: 'secret' });
  await until(() => changes.length === 2);
  assert.deepEqual(changes[1].changes.toSorted(), [
    'editing',
    'readonly',
    'selection',
    'tool',
  ]);
  assert.deepEqual(changes[1].state.selection, ['b', 'c']);
  assert.equal(changes[1].state.tool, 'brush');
  assert(!JSON.stringify(changes).includes('secret'));
  s.tool('affine-plugin-tool', { key: 'someone.else/secret' });
  assert.equal((await s.api.toolState()).ownTool, undefined);
  s.tool('affine-plugin-tool', { key: plugin + '/pen' });
  assert.equal((await s.api.toolState()).ownTool, 'pen');
  s.tool('private-tool-name');
  assert.equal((await s.api.toolState()).tool, 'other');
  sub.dispose();
  assert.equal(s.selectionCallbacks.size, 0);
  assert.equal(s.scope.subscriptions.length, 0);
});

test('presentation events track the mounted editor, temporary pan and a real end', async t => {
  const s = await setup(t);
  const changes = [];
  s.api.watchTools(event => changes.push(event));
  await until(() => changes.length);
  s.tool('frameNavigator');
  app.presentedFrame(s.editor, 'c');
  app.presentedFrame({}, 'b');
  await until(() => changes.length === 2);
  assert.deepEqual(changes[1].changes, ['tool', 'present', 'frame']);
  assert.deepEqual(changes[1].state.presentation, { frameId: 'c' });
  s.spaceKey.value = true;
  s.tool('pan', { panning: false });
  await until(() => changes.at(-1)?.state?.tool === 'pan');
  assert.deepEqual((await s.api.toolState()).presentation, { frameId: 'c' });
  assert.deepEqual(changes.at(-1).state.presentation, { frameId: 'c' });
  s.spaceKey.value = false;
  s.tool('frameNavigator');
  await until(() => changes.at(-1)?.state?.tool === 'present');
  s.tool('pan', { panning: true });
  assert.deepEqual((await s.api.toolState()).presentation, { frameId: 'c' });
  s.tool('frameNavigator');
  app.presentedFrame(s.editor, 'b');
  await until(() => changes.at(-1)?.state?.presentation?.frameId === 'b');
  assert(changes.at(-1).changes.includes('frame'));
  s.tool('default');
  // A middle mouse pan can start before the observer has sent the end.
  s.tool('pan', { panning: true });
  assert.equal((await s.api.toolState()).presentation, null);
  await until(() => changes.at(-1)?.changes?.includes('end'));
  assert.equal(
    changes.filter(row => row.changes.includes('present')).length,
    1
  );
});

for (const why of ['account', 'signal', 'grant', 'workspace', 'close'])
  test('pending tool state stops after ' + why, async t => {
    const s = await setup(t, true);
    const hold = Promise.withResolvers();
    const events = [];
    let checking = false;
    s.server.before = name => {
      if (name === 'workspace.documents.page') {
        checking = true;
        return hold.promise;
      }
    };
    const stop = new AbortController();
    const sub = s.api.watchTools(event => events.push(event), {
      signal: stop.signal,
    });
    await until(() => checking);
    switch (why) {
      case 'account':
        s.server.account$.next({ id: 'bob' });
        s.server.account$.next({ id: 'alice' });
        break;
      case 'signal':
        stop.abort();
        break;
      case 'grant':
        s.set(observe, false);
        assert.equal(s.selectionCallbacks.size, 0);
        s.set(observe, true);
        break;
      case 'workspace':
        s.binding.set();
        s.binding.set(s.workspace, s.id);
        break;
      case 'close':
        s.scope.dispose();
        break;
    }
    hold.resolve();
    await until(() => !s.selectionCallbacks.size);
    s.select('b');
    await wait(50);
    assert.deepEqual(events, []);
    sub.dispose();
    assert.equal(s.scope.subscriptions.length, 0);
  });

test('tool delivery reports an unavailable state without selections and can recover after a transient fault', async t => {
  const s = await setup(t, true);
  const events = [];
  s.server.before = () => {
    throw new Error('simulated outage');
  };
  const sub = s.api.watchTools(event => events.push(event));
  await until(() => events.length);
  assert.equal(events[0].status, 'unavailable');
  assert(!('state' in events[0]));
  s.server.before = undefined;
  s.binding.accessChanged.emit();
  await until(() => events.at(-1).status === 'ready');
  assert.deepEqual(events.at(-1).changes, ['initial']);
  s.visible.clear();
  s.binding.accessChanged.emit();
  await until(() => events.at(-1).code === 'permission_denied');
  assert(!('state' in events.at(-1)));
  assert.equal(s.selectionCallbacks.size, 0);
  sub.dispose();
});

test('overlarge selections, actions with extra fields and control characters fail closed', async t => {
  const s = await setup(t);
  for (const options of [
    { id: 'x/y' },
    { title: '\u202eexit' },
    { title: '\u0000' },
    { placement: 'export' },
    { placement: 'export', format: 'png', write: true },
    { placement: 'frame', kinds: ['made-up'] },
    { run: null },
    { format: 'svg' },
  ])
    assert.throws(() => s.register(options), invalid);
  s.register();
  s.select(...Array.from({ length: 129 }, (_, index) => String(index)));
  await assert.rejects(s.api.toolState(), { code: 'limit' });
  assert.equal(s.menu().items.length, 0);
  for (let i = 0; i < 8; i++) s.api.watchTools(() => {});
  assert.throws(() => s.api.watchTools(() => {}), { code: 'limit' });
  s.scope.dispose();
  assert.equal(s.selectionCallbacks.size, 0);
});

test('releasing export permission during review invalidates the menu and the unconsumed decision', async t => {
  const s = await setup(t, true);
  s.register({ placement: 'export', format: 'pdf' });
  const old = s.menu('export');
  const hold = Promise.withResolvers();
  s.approval.answer = () => hold.promise;
  const click = s.click('export');
  await until(() => s.reviews.length);
  s.set(copy, false);
  assert.equal(s.menu('export').items.length, 0);
  s.set(copy, true);
  hold.resolve(true);
  await assert.rejects(click);
  assert.equal(s.reviews[0].signal.aborted, true);
  assert.equal(s.menu('export').items.length, 0);
  await assert.rejects(old.run(old.items[0].id), stale);
  assert.equal(s.calls.length, 0);
});
