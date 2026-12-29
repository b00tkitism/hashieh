import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

// The editor reads browser classes as globals while it loads.
const window = new Window();
for (const key of Object.getOwnPropertyNames(window)) {
  // The host may have loaded Lit, which leaves an empty registry for servers.
  if (!(key in globalThis) || key === 'customElements') {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: window[key],
    });
  }
}
const load = mode =>
  loadModule(
    './internals-editor.ts',
    {},
    {},
    {
      target: 'es2022',
      define: {
        BUILD_CONFIG: '{}',
        'process.env.NODE_ENV': JSON.stringify(mode),
      },
    }
  );
const app = await load('development');
const { modules } = app;
const { moduleVersions } = await loadModule('../src/module-versions.ts');
app.effects();

const flavour = id + ':card';
const attribute = id + '.mention';
const raw = 'testRaw';
const manifest = {
  tier: 'internals',
  engines: { affine: '~0.27.5' },
  capabilities: ['workspace.write'],
  contributes: {
    blockFlavours: [flavour],
    inlineAttributes: [attribute, raw],
  },
};
const mount = () => ({ dispose() {} });

test('one internals plugin uses stable blocks, a keymap and a canvas tool together', async t => {
  const host = createHost({ modules });
  const { KeymapExtension, BlockStdScope } = modules['@blocksuite/affine/std'];
  const { BaseTool, GfxControllerIdentifier, ToolController } =
    modules['@blocksuite/affine/std/gfx'];
  class Stamp extends BaseTool {
    static toolName = id + '.stamp';
  }
  const keymaps = [];
  let retained;
  await host.load([
    fixture(id, manifest, {
      configure(api) {
        retained = api;
        api.registerBlock({
          flavour,
          version: 1,
          defaults: { count: 0 },
          mount,
        });
        api.registerInline({ name: attribute, mark: 'mark' });
        api.editor.registerView(['edgeless'], () => [
          KeymapExtension(std => {
            keymaps.push(std);
            return { 'Mod-Shift-9': () => true };
          }),
          Stamp,
        ]);
      },
      activate: ctx => ctx,
    }),
  ]);
  assert.equal(host.entries.get(id).reason, undefined);
  await host.start();
  assert.throws(() => retained.registerBlock({}), /during configure/);

  const extensions = kind => ({
    setup: di => host.extensions.applyExtensions(di, kind, 'edgeless'),
  });
  const collection = new app.TestWorkspace({ id: 'notes' });
  collection.meta.initialize();
  const document = collection.createDoc('note');
  const store = document.getStore({
    extensions: [
      app.RootBlockSchemaExtension,
      app.SurfaceBlockSchemaExtension,
      app.NoteBlockSchemaExtension,
      app.ParagraphBlockSchemaExtension,
      extensions('stores'),
    ],
  });
  document.load();
  const page = store.addBlock('affine:page');
  store.addBlock('affine:surface', {}, page);
  const note = store.addBlock('affine:note', {}, page);
  const paragraph = store.addBlock('affine:paragraph', {}, note);
  const std = new BlockStdScope({
    store,
    extensions: [ToolController, extensions('views')],
  });
  std.render();
  std.mount();
  t.after(() => {
    host.binding.set();
    std.unmount();
    store.dispose();
    collection.dispose();
  });
  assert.equal(host.entries.get(id).reason, undefined);

  const { tool } = std.get(GfxControllerIdentifier);
  tool.setTool(Stamp);
  assert(tool.currentTool$.peek() instanceof Stamp);
  assert.deepEqual(keymaps, [std]);

  const { binding } = host;
  binding.attach(store.spaceDoc, store.history.undoManager);
  binding.editor = () => ({
    store,
    Text: modules['@blocksuite/affine/store'].Text,
  });
  binding.docPermission = async () => () => true;
  binding.set(
    {
      id: 'notes',
      rootYDoc: collection.doc,
      docCollection: {
        docs: new Map([['note', { loaded: true, spaceDoc: store.spaceDoc }]]),
        slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
      },
      engine: { doc: { waitForDocLoaded: async () => {} } },
    },
    'note'
  );
  const ctx = await host.activate(id);
  // The hooks of the stable tier are under the same name.
  assert.equal(typeof ctx.editor.registerView, 'function');
  assert.equal(typeof ctx.editor.onKeyDown, 'function');
  const doc = await ctx.docs.current();
  let card;
  doc.transact(() => {
    card = doc.insertCustomBlock(
      { flavour, text: 'Card', props: { count: 1 } },
      paragraph
    );
  });
  doc.transact(() =>
    doc.updateCustomBlock(card, { flavour, text: 'Card', props: { count: 2 } })
  );
  assert.deepEqual(doc.customBlock(card).props, { count: 2 });
  assert.equal(store.getBlock(card).model.props.count, 2);
  doc.transact(() =>
    doc.insertInline(paragraph, 0, 'Mina', { [attribute]: 'mina' })
  );
  assert.deepEqual(doc.textRuns(paragraph)[0].attributes, {
    [attribute]: 'mina',
  });

  await host.disable(host.entries.get(id));
  assert.equal(host.extensions.views.size, 0);
  assert.equal(host.extensions.stores.size, 0);
  assert.equal(host.extensions.schemas.size, 0);
  assert.throws(() => doc.customBlock(card), { code: 'disposed' });
  // Editors that open later have none of it, and the note keeps the block.
  const later = new BlockStdScope({
    store,
    extensions: [ToolController, extensions('views')],
  });
  later.render();
  later.mount();
  assert.throws(() => later.get(GfxControllerIdentifier).tool.get(Stamp));
  assert.deepEqual(keymaps, [std]);
  later.unmount();
  assert.equal(
    store.spaceDoc.getMap('blocks').get(card).get('sys:flavour'),
    flavour
  );
});

test('internals plugins keep the namespace checks of the stable adapters', async () => {
  const host = createHost({ modules });
  const define = (key, changes) =>
    fixture(
      key,
      { ...manifest, contributes: {}, ...changes },
      {
        configure: api => api.registerInline({ name: attribute, mark: 'mark' }),
      }
    );
  await host.load([
    define(id),
    define(dependencyId, { contributes: { inlineAttributes: ['bold'] } }),
  ]);
  assert.match(host.entries.get(id).reason, /Undeclared .*inline attribute/);
  assert.equal(host.entries.has(dependencyId), false);
  assert.match(host.errors.join(), /Invalid inline attribute bold/);
});

test('every shared module runs the version that plugins see', async () => {
  const require = createRequire(import.meta.url);
  const versions = moduleVersions('0.27.5');
  assert.deepEqual(Object.keys(versions).sort(), Object.keys(modules).sort());
  for (const [name, version] of Object.entries(versions)) {
    const path = name.split('/').slice(0, name.startsWith('@') ? 2 : 1);
    const file = /^@(?:blocksuite|toeverything)$/.test(path[0])
      ? '../../core/package.json'
      : require
          .resolve(path.join('/'))
          .replace(
            new RegExp(`(/node_modules/${path.join('/')}/).*$`),
            '$1package.json'
          );
    assert.equal(version, require(file).version, name);
  }
  assert.equal(modules.react.version, versions.react);
  const host = createHost();
  await host.load([fixture(id, {}, { activate: ctx => ctx })]);
  await host.start();
  const { env } = await host.activate(id);
  assert.deepEqual(env.modules, versions);
  assert(Object.isFrozen(env.modules));
  assert(env.supports('modules'));
});

test('development JSX works with the production React of the app', async () => {
  const production = await load('production');
  const { react, 'react/jsx-dev-runtime': dev } = production.modules;
  const element = dev.jsxDEV('b', { children: 'text' }, 'key', false);
  assert(react.isValidElement(element));
  assert.equal(element.key, 'key');
  assert.equal(dev.Fragment, react.Fragment);
});
