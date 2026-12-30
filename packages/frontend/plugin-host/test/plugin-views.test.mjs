import 'fake-indexeddb/auto';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { canvasFixture } from './canvas-fixture.mjs';
import { createHost, fixture } from './host-fixture.mjs';

const id = 'org.example.words';
const mount = () => ({ dispose() {} });
const commands = [
  { id: 'words.one', title: 'One', menus: ['docs.context'] },
  {
    id: 'words.write',
    title: 'Write',
    menus: ['docs.context'],
    docs: { write: true, multiple: true },
  },
  { id: 'words.plain', title: 'Plain' },
  { id: 'words.head', title: 'Head', menus: ['doc.header'] },
  { id: 'words.both', title: 'Both', menus: ['app.export', 'doc.header'] },
];
const contributes = {
  commands,
  slots: [
    { id: 'words.panel', slot: 'doc.sidebar', title: 'Panel' },
    { id: 'words.nav', slot: 'app.sidebar', title: 'Nav' },
  ],
  views: [
    { id: 'words.board', title: 'Board' },
    { id: 'words.chat', title: 'Chat', location: 'sidebar' },
  ],
};

async function setup(t, activate = () => {}) {
  const state = await canvasFixture();
  t.after(state.dispose);
  const host = createHost();
  const { workspace } = state;
  host.binding.set(workspace, 'note');
  t.after(() => host.binding.set());
  let ctx;
  await host.load([
    fixture(
      id,
      { contributes, capabilities: ['workspace.write'] },
      {
        activate(context) {
          ctx = context;
          return activate(context);
        },
      }
    ),
  ]);
  await host.start();
  const went = [];
  host.views.navigate = (path, at) => went.push([path, at]);
  host.views.showTab = tab => void went.push(tab);
  return {
    host,
    workspace,
    went,
    problem: (view = 'words.board') => host.views.find(id, view).problem,
    start: async () => {
      await host.activate(id);
      return ctx;
    },
  };
}

test('a refused sidebar view keeps its parameters', async t => {
  const { host, start } = await setup(t);
  const { views } = (await start()).ui;
  views.open('words.chat', { params: { room: 'a' } });
  host.views.showTab = () => {
    throw Object.assign(new Error('Covered'), { code: 'unavailable' });
  };
  assert.throws(() => views.open('words.chat', { params: { room: 'b' } }), {
    code: 'unavailable',
  });
  const { tab } = host.views.listPanels().find(({ id }) => id === 'words.chat');
  assert.deepEqual(host.views.panel(tab).params, { room: 'a' });
});

test('showing a view starts its plugin, without an activation event', async t => {
  const { host, problem } = await setup(t, ctx => {
    ctx.ui.views.register('words.board', mount);
  });
  assert.equal(problem(), 'loading');
  await host.fire(`onView:${id}/words.none`);
  assert.equal(host.entries.get(id).status, 'configured');
  await host.fire(`onView:${id}/words.board`);
  assert.equal(host.entries.get(id).status, 'active');
  assert.equal(problem(), undefined);
  // Declared, but never registered.
  assert.equal(problem('words.chat'), 'unknown');
  assert.equal(problem('words.none'), 'unknown');
  assert.equal(host.views.find('org.example.none', 'x').problem, 'missing');
  await host.enable(id, false);
  assert.equal(problem(), 'disabled');
  assert.deepEqual(host.views.listPanels(), []);
  assert.deepEqual(host.views.listMain(), []);
});

test('views are listed apart, by plugin and place', async t => {
  const { host } = await setup(t);
  assert.deepEqual(
    host.views.listPanels().map(({ tab, title }) => [tab, title]),
    [
      [`plugin-slot:${id}/words.panel`, 'Panel'],
      [`plugin-view:${id}/words.chat`, 'Chat'],
    ]
  );
  assert.deepEqual(
    host.views.listMain().map(({ view }) => view.id),
    ['words.board']
  );
});

test('open checks its arguments and keeps a sidebar view as it was', async t => {
  const { host, went, start, workspace } = await setup(t);
  const { views } = (await start()).ui;
  const tab = `plugin-view:${id}/words.chat`;
  views.open('words.board', { params: { a: 'ä &=' }, at: 'beside' });
  views.open('words.chat', { params: { room: '1' } });
  views.open('words.chat');
  assert.deepEqual(host.views.panel(tab).params, { room: '1' });
  views.open('words.chat', { params: {} });
  assert.deepEqual(host.views.panel(tab).params, {});
  assert.deepEqual(went, [
    [`/plugin/${id}/words.board?p.a=%C3%A4+%26%3D`, 'beside'],
    tab,
    tab,
    tab,
  ]);
  const fails = (code, ...args) =>
    assert.throws(() => views.open(...args), { code });
  fails('invalid', 'words.none');
  fails('invalid', 'words.board', { at: 'nowhere' });
  for (const params of [null, [], 'a', { a: 1 }]) {
    fails('invalid', 'words.board', { params });
  }
  fails('limit', 'words.board', { params: { a: 'ä'.repeat(1000) } });
  assert.throws(() => views.register('words.none', mount), { code: 'invalid' });
  const registered = views.register('words.board', mount);
  assert.throws(() => views.register('words.board', mount), {
    code: 'invalid',
  });
  registered.dispose();
  views.register('words.board', mount);

  host.binding.set(workspace);
  fails('unavailable', 'words.chat');
  views.open('words.board');
  await host.enable(id, false);
  assert.throws(() => views.open('words.board'));
});

test('parameters of a sidebar view do not reach the next workspace', async t => {
  const { host, start } = await setup(t);
  (await start()).ui.views.open('words.chat', { params: { room: '1' } });
  const tab = `plugin-view:${id}/words.chat`;
  assert(host.views.panel(tab));
  host.binding.set();
  assert.equal(host.views.panel(tab), undefined);
});

test('each pane of a split view keeps its own parameters and title', async t => {
  const { host, start } = await setup(t);
  const { views } = (await start()).ui;
  const tab = `plugin-view:${id}/words.chat`;
  const [left, right] = [{}, {}];
  const open = (pane, params) => {
    host.views.showTab = () => pane;
    views.open('words.chat', { params });
  };
  open(left, { room: 'a' });
  host.views.setPanel(tab, { title: 'Room a' }, left);
  open(right, { room: 'b' });
  assert.deepEqual(host.views.panel(tab, left).params, { room: 'a' });
  assert.deepEqual(host.views.panel(tab, right).params, { room: 'b' });
  const title = pane =>
    host.views.listPanels(pane).find(panel => panel.tab === tab).title;
  assert.equal(title(left), 'Room a');
  assert.equal(title(right), 'Chat');
  // Its view has closed.
  host.views.setPanel(tab, { title: '' }, right);
  assert.equal(title(left), 'Room a');
  host.binding.set();
  assert.equal(host.views.panel(tab, left), undefined);
});

test('a menu that stands for several places has each command once', async t => {
  const { host, start } = await setup(t);
  const list = (...menus) =>
    host.docMenus.list(menus, ['note']).map(({ title }) => title);
  assert.deepEqual(list('doc.header'), ['Head', 'Both']);
  assert.deepEqual(list('doc.menu', 'app.export', 'doc.header'), [
    'Both',
    'Head',
  ]);
  // It is hidden in one of the places only.
  const { commands } = await start();
  commands.presentMenu('words.both', ({ menu }) =>
    menu === 'app.export' ? false : 'Shown'
  );
  assert.deepEqual(list('app.export', 'doc.header'), ['Head', 'Shown']);
});

test('a published page counts as shared, and views stay closed there', async t => {
  const { host, start, workspace } = await setup(t);
  const ctx = await start();
  assert.equal(ctx.env.shared, false);
  assert.equal(ctx.env.supports('views'), true);
  host.binding.set({ ...workspace, openOptions: { isSharedMode: true } });
  assert.equal(ctx.env.shared, true);
  assert.throws(() => ctx.ui.views.open('words.board'), {
    code: 'unavailable',
  });
});

test('menus follow the number of notes, their rights and the plugin', async t => {
  const calls = [];
  const { host, workspace, start } = await setup(t, ctx => {
    for (const { id } of commands) {
      ctx.commands.register(id, target => calls.push([id, target]));
    }
  });
  const list = (docIds = ['note']) =>
    host.docMenus
      .list('docs.context', docIds)
      .map(({ title, disabled }) => (disabled ? `(${title})` : title));
  assert.deepEqual(list(), ['One', 'Write']);
  assert.deepEqual(list([]), []);
  assert.deepEqual(list(['gone']), []);
  assert.deepEqual(host.docMenus.list('doc.menu', ['note']), []);

  // Picking an entry starts the plugin.
  host.docMenus.list('docs.context', ['note'])[0].run();
  while (!calls.length) {
    await new Promise(resolve => setTimeout(resolve, 1));
  }
  assert.deepEqual(calls, [
    [
      'words.one',
      { menu: 'docs.context', workspace: workspace.id, docIds: ['note'] },
    ],
  ]);

  const ctx = await start();
  const labels = ctx.commands.presentMenu('words.one', ({ docIds }) =>
    docIds.length === 1 ? 'Just one' : undefined
  );
  assert.deepEqual(list(), ['Just one', 'Write']);
  labels.dispose();
  const hidden = ctx.commands.presentMenu('words.one', () => false);
  assert.deepEqual(list(), ['Write']);
  hidden.dispose();
  for (const broken of [
    async () => 'later',
    () => {
      throw new Error('broken');
    },
  ]) {
    const presenter = ctx.commands.presentMenu('words.one', broken);
    assert.deepEqual(list(), ['Write']);
    presenter.dispose();
  }
  assert.equal(host.entries.get(id).status, 'active');
  assert.throws(() => ctx.commands.presentMenu('words.plain', () => 'x'), {
    code: 'invalid',
  });

  host.binding.access = {
    known: () => ({ read: 'allowed', write: 'denied' }),
    refresh() {},
    watch: () => () => {},
  };
  assert.deepEqual(list(), ['One', '(Write)']);
  await host.enable(id, false);
  assert.deepEqual(list(), []);
});
