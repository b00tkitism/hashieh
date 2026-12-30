import assert from 'node:assert/strict';
import { test } from 'node:test';

import { app, openWorkspace } from './documents-fixture.mjs';

const code = value => ({ code: value });

test('links name a note, block, element and mode', async t => {
  const { ctx, ws, scope } = await openWorkspace(t);
  const server = scope.get(app.WorkspaceServerService);
  const targets = [
    { doc: 'note' },
    { doc: 'note', block: 'b1' },
    { doc: 'note', element: 'e1', mode: 'edgeless' },
    { doc: 'note', block: 'b1', mode: 'page' },
    { doc: 'a/b ?' },
  ];
  // Web, desktop, Android and iOS, and a server of one's own.
  const origins = [
    'https://app.affine.pro',
    'assets://.',
    'https://localhost',
    'capacitor://localhost',
    'http://notes.example.test:3010',
  ];
  for (const baseUrl of origins) {
    Object.defineProperty(server, 'server', {
      configurable: true,
      value: { baseUrl },
    });
    for (const { doc, block, element, mode } of targets) {
      const url = ctx.docs.link(ws, { doc, block, element, mode });
      assert.ok(url.startsWith(`${baseUrl}/`), url);
      for (const address of [url, url.slice(baseUrl.length)]) {
        assert.deepEqual(ctx.docs.parseLink(address), {
          workspace: ws.id,
          doc,
          blocks: block ? [block] : [],
          elements: element ? [element] : [],
          ...(mode && { mode }),
        });
      }
    }
  }
  const parse = ctx.docs.parseLink;
  assert.deepEqual(
    parse('https://app.affine.pro/workspace/other/n?blockIds=a,b'),
    {
      workspace: 'other',
      doc: 'n',
      blocks: ['a', 'b'],
      elements: [],
    }
  );
  for (const url of [
    'https://example.org/workspace/w/note',
    '//example.org/workspace/w/note',
    'https://app.affine.pro/',
    'https://app.affine.pro/workspace/w',
    'https://app.affine.pro/workspace/w/all',
    'https://app.affine.pro/workspace/w/chat',
    'https://app.affine.pro/workspace/w/%E0%A4%A',
    'javascript:alert(1)',
    'plain text',
    '',
  ]) {
    assert.equal(parse(url), undefined, url);
  }
  for (const target of [
    {},
    { doc: '' },
    { doc: 'n', block: 'a,b' },
    { doc: 'n', mode: 'x' },
  ]) {
    assert.throws(() => ctx.docs.link(ws, target), code('invalid'));
  }
});

test('notes open where the plugin asks', async t => {
  const { ctx, ws, host } = await openWorkspace(t);
  const id = await ctx.docs.create(ws);
  const opened = [];
  host.binding.openDoc = (...args) => opened.push(args);
  const target = { blockId: 'b', at: 'beside', mode: 'edgeless' };
  ctx.docs.open(ws, id);
  ctx.docs.open(ws, id, 'b');
  ctx.docs.open(ws, id, target);
  const plain = opened.map(([key, place]) => [
    key,
    JSON.parse(JSON.stringify(place)),
  ]);
  assert.deepEqual(plain, [
    [id, {}],
    [id, { blockId: 'b' }],
    [id, target],
  ]);
  for (const wrong of [{ at: 'tail' }, { mode: 'x' }, { blockId: 1 }]) {
    assert.throws(() => ctx.docs.open(ws, id, wrong), code('invalid'));
  }
});

test('a split view, a tab or the phone shows the note', async t => {
  const { ctx, ws, host, scope } = await openWorkspace(t);
  const id = await ctx.docs.create(ws);
  await app.bindNavigation(
    host,
    () => undefined,
    () => undefined
  );
  const { workbench } = scope.get(app.WorkbenchService);
  const { isElectron, isMobileEdition } = globalThis.testBuild;
  t.after(() =>
    Object.assign(globalThis.testBuild, { isElectron, isMobileEdition })
  );
  const opened = [];
  const { open } = workbench;
  workbench.open = function (to, options) {
    opened.push([to, options.at]);
    if (options.at !== 'new-tab') {
      open.call(this, to, options);
    }
  };
  const path = `/${id}?mode=edgeless&blockIds=b`;
  const show = (platform, at) => {
    Object.assign(globalThis.testBuild, {
      isElectron: platform === 'desktop',
      isMobileEdition: platform === 'mobile',
    });
    opened.length = 0;
    ctx.docs.open(ws, id, { blockId: 'b', mode: 'edgeless', at });
    assert.equal(opened[0][0], path);
    return opened[0][1];
  };
  const views = () => workbench.views$.value.length;
  assert.equal(show('web'), 'active');
  assert.equal(show('web', 'beside'), 'new-tab');
  assert.equal(show('mobile', 'beside'), 'active');
  assert.equal(show('mobile', 'new-tab'), 'active');
  assert.equal(show('desktop', 'new-tab'), 'new-tab');
  assert.equal(views(), 1);
  const [first] = workbench.views$.value;
  assert.equal(show('desktop', 'beside'), 'beside');
  assert.equal(views(), 2);
  assert.equal(workbench.views$.value[0], first);
  assert.equal(workbench.activeViewIndex$.value, 1);
  assert.equal(show('desktop'), 'active');
  assert.equal(views(), 2);

  // A published page has neither.
  const shown = [];
  host.views.openNote = (...args) => shown.push(args);
  ctx.docs.open(ws, id, { blockId: 'b', mode: 'page' });
  assert.deepEqual(shown, [[id, 'b', 'page']]);
  const tabs = [];
  const { open: openWindow } = globalThis;
  t.after(() => (globalThis.open = openWindow));
  window.open = url => tabs.push(url);
  ctx.docs.open(ws, id, { at: 'new-tab' });
  assert.deepEqual(tabs, [ctx.docs.link(ws, { doc: id })]);
});
