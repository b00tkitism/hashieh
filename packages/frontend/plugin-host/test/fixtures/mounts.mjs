// Runs in the browser: the real extension host, slots and page editor, with
// one plugin loaded the way the catalog loads it.
import './mounts-styles.mjs';

import { AffineSchemas } from '@blocksuite/affine/schemas';
import { DocModeProvider } from '@blocksuite/affine/shared/services';
import { Schema, Text } from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import * as Y from 'yjs';

import { TestAffineEditorContainer } from '../../../../../blocksuite/integration-test/src/editors';
import { effects } from '../../../../../blocksuite/integration-test/src/effects';
import { getTestStoreManager } from '../../../../../blocksuite/integration-test/src/store';
import { getTestViewManager } from '../../../../../blocksuite/integration-test/src/view';
import { Host } from '../../src/host';
import { modules } from '../../src/shared';
import { PluginSlot } from '../../src/slots';
import { connect } from './mounts-runtime.mjs';

const id = 'org.example.mounts';
globalThis.__AFFINE_EXT__ = { modules };
window.log = {};

async function start(code, blocks) {
  const saved = new Map();
  const host = new Host({
    version: '0.27.5',
    platform: 'web',
    modules,
    storage: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: key => saved.delete(key),
    },
  });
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
        name: id,
        main: 'dist/renderer.js',
        tier: 'stable',
        platforms: ['web'],
        sdkVersion: '1.0.0',
        activation: ['onStartup'],
        contributes: blocks
          ? {
              blockFlavours: ['react', 'lit', 'plain', 'fragile'].map(
                name => `${id}:${name}`
              ),
              inlineAttributes: [`${id}.chip`, `${id}.note`],
            }
          : {
              slots: ['react', 'lit', 'plain'].map(name => ({
                id: `mounts.${name}`,
                slot: 'doc.sidebar',
                title: name,
              })),
            },
      },
      load: () => {
        const url = URL.createObjectURL(
          new Blob([code], { type: 'text/javascript' })
        );
        return import(url).finally(() => URL.revokeObjectURL(url));
      },
    },
  ]);
  await host.start();
  const entry = host.entries.get(id);
  if (entry.status === 'failed') {
    throw new Error(entry.reason);
  }
  await host.activate(id);
  window.host = host;
  window.entry = entry;
}

window.openSlots = async code => {
  await start(code, false);
  connect(window.host);
  const el = document.createElement('div');
  document.body.append(el);
  const root = createRoot(el);
  window.show = props =>
    root.render(createElement(PluginSlot, { id: 'doc.sidebar', ...props }));
  window.hide = () => root.unmount();
  window.show({ docId: 'one' });
};

window.openEditor = async (code, mode = 'page') => {
  await start(code, true);
  effects();
  const { extensions } = window.host;
  const hook = kind => ({
    setup: di => extensions.applyExtensions(di, kind, mode),
  });
  const schema = new Schema();
  schema.register(AffineSchemas);
  const workspace = new TestWorkspace({ id: 'mounts', schema });
  workspace.storeExtensions = [
    ...getTestStoreManager().get('store'),
    hook('stores'),
  ];
  workspace.meta.initialize();
  const store = workspace.createDoc('note').getStore();
  const blocks = {};
  store.load(() => {
    const page = store.addBlock('affine:page', { title: new Text() });
    store.addBlock('affine:surface', {}, page);
    const note = store.addBlock('affine:note', {}, page);
    for (const name of ['react', 'lit', 'plain', 'fragile']) {
      const text = `${name} fallback`;
      const parent = store.addBlock(
        'affine:paragraph',
        { text: new Text(text) },
        note
      );
      blocks[name] = store.addBlock(
        `${id}:${name}`,
        { text: new Text(text), title: 'hello', count: 0 },
        parent
      );
    }
    blocks.text = store.addBlock(
      'affine:paragraph',
      { text: new Text('see  ok') },
      note
    );
    store.getModelById(blocks.text).text.insert('[[a]]', 4, {
      [`${id}.chip`]: 'a',
      [`${id}.note`]: 'first',
    });
    for (const [name, text] of [
      ['first', 'alpha beta'],
      ['second', 'gamma delta'],
    ]) {
      blocks[name] = store.addBlock(
        'affine:paragraph',
        { text: new Text(text) },
        note
      );
    }
  });
  store.resetHistory();
  window.save = (block, props) => store.updateBlock(block, props);
  const peer = new Y.Doc();
  const { spaceDoc } = store;
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
  // Another client that edits its own copy, and sends the update.
  window.remote = edit => {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
    const before = Y.encodeStateVector(peer);
    peer.transact(() => edit(peer.getMap('blocks')));
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(peer, before), 'peer');
  };
  const editor = new TestAffineEditorContainer();
  editor.doc = store;
  editor[`${mode}Specs`] = [...getTestViewManager().get(mode), hook('views')];
  editor.mode = mode;
  const app = document.createElement('div');
  app.style.cssText = 'width:900px;height:700px;overflow:auto';
  app.append(editor);
  document.body.append(app);
  await editor.updateComplete;
  if (mode === 'edgeless') {
    // As in the app. Otherwise the toolbar takes the canvas for a page and
    // removes the focus and the selection.
    editor.std.get(DocModeProvider).getEditorMode = () => mode;
  }
  Object.assign(window, { store, blocks, editor });
};
window.ready = true;
