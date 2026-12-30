// Runs in the browser: the real host, editor bridge, command registry, native
// toolbar, slash menu and mobile sheet, with editors for several notes.
import './mounts-styles.mjs';

import { getOrCreateI18n, I18nextProvider } from '@affine/i18n';
import { DatabaseBlockDataSource } from '@blocksuite/affine/blocks/database';
import { AffineSchemas } from '@blocksuite/affine/schemas';
import { DocModeExtension } from '@blocksuite/affine/shared/services';
import * as std from '@blocksuite/affine/std';
import { Schema, Text } from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';

import { TestAffineEditorContainer } from '../../../../../blocksuite/integration-test/src/editors';
import { effects } from '../../../../../blocksuite/integration-test/src/effects';
import { getTestStoreManager } from '../../../../../blocksuite/integration-test/src/store';
import { getTestViewManager } from '../../../../../blocksuite/integration-test/src/view';
import { LiveData, useLiveData } from '../../../../common/infra/src/livedata';
import * as registry from '../../../core/src/commands/registry';
import { watchUse } from '../../../core/src/modules/workbench/view/watch-use';
import { ActiveViews } from '../../src/active-views';
import { EditorBridge } from '../../src/editor';
import { PluginViewBridge } from '../../src/editor-lifecycle';
import { Host } from '../../src/host';
import { bindKeys } from '../../src/keybindings';
import { markerStyle } from '../../src/marker-style';
import { MobilePluginSheet } from '../../src/mobile-sheet';
import { commandPalette } from '../../src/palette';
import { connect } from './command-targets-runtime.mjs';

const id = 'org.example.targets';
const surfaces = ['toolbar', 'slash', 'mobile'];
const commands = [
  ['text', 'Alt+Shift+KeyC', { surfaces, write: true, selection: 'text' }],
  ['write', '$mod+Shift+G', { surfaces, write: true }],
  ['more', undefined, { surfaces: ['more'] }],
  ['mark', undefined, { surfaces: ['slash'], write: true }],
  [
    'hidden',
    '$mod+Shift+KeyH',
    { surfaces: ['slash'], flavours: ['affine:paragraph'] },
  ],
  ['menu', 'Alt+Shift+M', { surfaces: ['slash'] }],
  ['app', '$mod+Shift+KeyJ', undefined],
  ['single', 'F8', { surfaces: ['slash'], write: true }],
  ['anywhere', '$mod+Shift+KeyU', { surfaces: ['slash'], write: true }, 'app'],
].map(([name, keybinding, editor, keybindingScope]) => ({
  id: `targets.${name}`,
  title: `Run ${name}`,
  ...(keybinding && { keybinding }),
  ...(editor && { editor }),
  ...(keybindingScope && { keybindingScope }),
}));

window.calls = [];
window.registry = registry.AffineCommandRegistry;
window.bindKeys = bindKeys;
window.addAppCommand = registry.registerAffineCommand;
const saved = new Map();
const host = new Host({
  version: '0.27.5',
  confirmChange: async change => change.kind === 'canvas-export',
  platform: 'web',
  modules: {},
  storage: {
    getItem: key => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
    removeItem: key => saved.delete(key),
  },
  ...commandPalette(
    () => registry,
    () => bridge
  ),
});
const bridge = new EditorBridge(host);
connect(host, bridge);
window.host = host;
window.bridge = bridge;
host.binding.organisation = () => ({
  local: true,
  people: { me: () => undefined },
  access: { watchAccount: () => () => {} },
});
const views = new ActiveViews(host.binding, () => bridge.switched());

effects();
const schema = new Schema();
schema.register(AffineSchemas);
const collection = new TestWorkspace({ id: 'notes', schema });
collection.storeExtensions = getTestStoreManager().get('store');
collection.meta.initialize();
const workspace = {
  id: 'notes',
  rootYDoc: collection.doc,
  docCollection: {
    docs: collection.docs,
    meta: { getDocMeta: () => ({}) },
    slots: collection.slots,
  },
  engine: { doc: { waitForDocLoaded: async () => {} } },
};
const page = getTestViewManager().get('page');
const edgeless = getTestViewManager().get('edgeless');
const plugin = scope => ({
  setup: di =>
    new PluginViewBridge().setup({
      scope,
      register: extensions =>
        [extensions].flat().forEach(extension => extension.setup(di)),
    }),
});

// As the app has it. The toolbar asks for it.
const edgelessMode = DocModeExtension({
  getEditorMode: () => 'edgeless',
  setEditorMode() {},
  getPrimaryMode: () => 'page',
  setPrimaryMode() {},
  togglePrimaryMode: () => 'page',
  onPrimaryModeChange: () => ({ unsubscribe() {} }),
});

const peers = {};
window.stores = {};
window.blocks = {};
window.addNote = (name, texts = ['first line', 'second line']) => {
  const store = collection.createDoc(name).getStore();
  store.load(() => {
    const root = store.addBlock('affine:page', { title: new Text(name) });
    store.addBlock('affine:surface', {}, root);
    const note = store.addBlock('affine:note', {}, root);
    blocks[name] = texts.map(text =>
      store.addBlock('affine:paragraph', { text: new Text(text) }, note)
    );
    blocks[name].note = note;
  });
  store.resetHistory();
  stores[name] = store;
  peers[name] = new Y.Doc();
};
window.addImage = name => {
  const store = stores[name];
  return store.addBlock(
    'affine:image',
    { sourceId: 'missing', width: 80, height: 60 },
    blocks[name].note
  );
};
/** An image that the editor can show. */
window.addLoadedImage = async name => {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60"/></svg>';
  const store = stores[name];
  return store.addBlock(
    'affine:image',
    {
      sourceId: await store.blobSync.set(
        new Blob([svg], { type: 'image/svg+xml' })
      ),
      width: 80,
      height: 60,
    },
    blocks[name].note
  );
};
window.addTable = name =>
  stores[name].addBlock(
    'affine:table',
    {
      rows: { r: { rowId: 'r', order: 'a0' } },
      columns: {
        c: { columnId: 'c', order: 'a0' },
        d: { columnId: 'd', order: 'a1' },
      },
      cells: {
        'r:c': { text: new Text('one cell') },
        'r:d': { text: new Text('other cell') },
      },
    },
    blocks[name].note
  );
window.addDatabase = name => {
  const store = stores[name];
  const id = store.addBlock('affine:database', {}, blocks[name].note);
  const source = new DatabaseBlockDataSource(store.getModelById(id));
  source.viewManager.viewAdd('table');
  const row = source.rowAdd('end');
  store.updateBlock(store.getModelById(row), { text: new Text('a row') });
  return id;
};
window.textOf = name =>
  blocks[name].map(id => stores[name].getModelById(id)?.text.toString());
// Another client that edits its own copy, and sends the update.
window.remote = (name, index, edit) => {
  const { spaceDoc } = stores[name];
  const peer = peers[name];
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  const before = Y.encodeStateVector(peer);
  peer.transact(() => edit(peer.getMap('blocks').get(blocks[name][index])));
  Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer, before), 'peer');
};
window.openEditor = async (name, pane, mode = 'page') => {
  const editor = new TestAffineEditorContainer();
  editor.doc = stores[name];
  editor.pageSpecs = [...page, plugin('page')];
  editor.edgelessSpecs = [...edgeless, edgelessMode, plugin('edgeless')];
  editor.mode = mode;
  const app = document.createElement('div');
  app.className = 'pane';
  app.dataset.pane = pane;
  app.style.cssText = 'width:560px;height:560px;overflow:auto;flex:none';
  app.append(editor);
  (document.querySelector(`#${pane}`) ?? document.querySelector('#app')).append(
    app
  );
  await editor.updateComplete;
  return editor;
};
window.views = {};
/** What PluginDocument does for a page, or as an overlay for a peek view. */
window.activate = (name, readonly = false, overlay = false) => {
  window.views[overlay ? 'peek' : 'page'] = views.show({
    provider: name,
    workspace,
    id: name,
    readonly,
    overlay,
  });
};
const activePane = new LiveData();
/** What the detail page does: only the active pane has a PluginDocument. */
function PaneDocument({ pane, name }) {
  const active = useLiveData(activePane) === pane;
  useEffect(() => {
    if (active) {
      const view = views.show({
        provider: pane,
        workspace,
        id: name,
        readonly: false,
        overlay: false,
      });
      return () => view.dispose();
    }
  }, [active, pane, name]);
  return null;
}
/** Split view: using a pane makes it the active one. */
window.splitView = notes => {
  for (const [pane, name] of Object.entries(notes)) {
    const use = () => activePane.next(pane);
    watchUse(document.querySelector(`.pane[data-pane="${pane}"]`), use);
    createRoot(document.createElement('div')).render(
      createElement(PaneDocument, { pane, name })
    );
  }
  activePane.next(Object.keys(notes)[0]);
};
window.showSheet = () => {
  const el = document.createElement('div');
  document.body.append(el);
  const sheet = createElement(MobilePluginSheet);
  createRoot(el).render(
    createElement(I18nextProvider, { i18n: getOrCreateI18n() }, sheet)
  );
};
window.start = async ({ lazy, activating, added = [] } = {}) => {
  const declared = [...commands, ...added];
  await host.load([
    {
      installed: true,
      enabled: true,
      approval: 'sha256:fixture',
      assets: new Map(),
      base: 'https://example.test/plugins/',
      manifest: {
        id,
        version: '1.0.0',
        name: 'Targets',
        main: 'dist/renderer.js',
        tier: 'stable',
        platforms: ['web'],
        sdkVersion: '1.1.0',
        capabilities: [
          'workspace.write',
          'notes.read',
          'editor.observe',
          'canvas.export',
        ],
        activation: lazy ? [] : ['onStartup'],
        contributes: { commands: declared },
      },
      load: async () => ({
        activate: async ctx => {
          await activating;
          window.ctx = ctx;
          for (const { id } of declared) {
            ctx.commands.register(id, async (at, ...rest) => {
              window.calls.push([id.split('.')[1], at ?? null, ...rest]);
              await window.onCall?.(at);
            });
          }
          window.onActivate?.();
        },
      }),
    },
  ]);
  if (host.errors.length) {
    throw new Error(host.errors.join());
  }
  await host.start();
  const entry = host.entries.get(id);
  if (!lazy && entry.status !== 'active') {
    throw new Error(`${entry.status}: ${entry.reason}`);
  }
};
window.modulesStd = std;
window.modulesStore = { Text };
const style = document.createElement('style');
style.textContent = markerStyle;
document.head.append(style);
document.body.insertAdjacentHTML(
  'beforeend',
  '<div id="app" style="display:flex;gap:8px;padding:60px 40px"></div>'
);
window.ready = true;
