import { EventEmitter } from 'node:events';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

function subject() {
  const events = new EventEmitter();
  return {
    count: () => events.listenerCount('next'),
    emit: () => events.emit('next'),
    subscribe(fn) {
      events.on('next', fn);
      return { unsubscribe: () => events.off('next', fn) };
    },
  };
}

// Stands in for the editor in tests of the canvas lifecycle. Use
// native-fixture.mjs for anything that depends on real canvas models.
export async function canvasFixture() {
  const host = createHost();
  const { binding } = host;
  const spaceDoc = new Y.Doc();
  const blocks = spaceDoc.getMap('blocks');
  const list = subject();
  const workspace = {
    id: 'notes',
    rootYDoc: new Y.Doc(),
    docCollection: {
      docs: new Map([['note', { loaded: true, spaceDoc }]]),
      slots: { docListUpdated: list },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  const history = new Y.UndoManager(blocks);
  const detach = binding.attach(spaceDoc, history);
  // Like the native store, know a block only once its transaction has ended.
  const models = new Set();
  blocks.observe(() => {
    models.clear();
    [...blocks.keys()].forEach(key => models.add(key));
  });
  const surface = {
    id: 'surface',
    elements: { getValue: () => spaceDoc.getMap('elements') },
    getGroup: () => null,
    getConnectors: () => [],
    get children() {
      return [...models].map(id => ({
        id,
        flavour: blocks.get(id)?.get('sys:flavour'),
      }));
    },
  };
  const store = {
    id: 'note',
    workspace,
    spaceDoc,
    readonly: false,
    blobSync: { set: async blob => blob.text() },
    getParent: () => surface,
    getBlock: key =>
      models.has(key)
        ? { model: { flavour: blocks.get(key)?.get('sys:flavour') } }
        : undefined,
    updateBlock(key, props) {
      if (!models.has(key)) {
        throw new Error(`updating block: ${key} not found`);
      }
      for (const [name, value] of Object.entries(props)) {
        blocks.get(key).set('prop:' + name, value);
      }
    },
    addBlock(flavour, props, parent) {
      if (parent !== surface.id) {
        throw new Error('Wrong parent');
      }
      const key = crypto.randomUUID();
      blocks.set(
        key,
        new Y.Map([
          ['sys:flavour', flavour],
          ...Object.entries(props).map(([name, value]) => [
            'prop:' + name,
            value,
          ]),
        ])
      );
      return key;
    },
    deleteBlock: key => blocks.delete(key),
  };
  const gfx = {
    doc: store,
    surface,
    layer: { generateIndex: () => 'z1' },
    gfxElements: [
      { id: 'rectangle', elementBound: { x: 1, y: 2, w: 5, h: 10 } },
    ],
    getElementById: key => (models.has(key) ? { isLocked: () => false } : null),
    viewport: {
      viewportUpdated: subject(),
      center: { x: 100, y: 100 },
      zoom: 1,
      width: 800,
      height: 600,
      setViewport(zoom, [x, y]) {
        this.zoom = zoom;
        this.center = { x, y };
        this.viewportUpdated.emit();
      },
    },
    selection: {
      selectedIds: [],
      slots: { updated: subject() },
      set({ elements }) {
        this.selectedIds = elements;
        this.slots.updated.emit();
      },
    },
  };
  const root = { gfx, isConnected: true };
  const editor = {
    store,
    inert: false,
    isConnected: true,
    querySelector: () => root,
  };
  const view = {
    mode: 'page',
    host: editor,
    switchMode() {
      this.mode = 'edgeless';
    },
  };
  binding.view = () => view;
  binding.editor = () => ({ store });
  binding.set(workspace, 'note');
  await host.load(
    [id, dependencyId].map(key =>
      fixture(
        key,
        { capabilities: ['workspace.write', 'storage'] },
        { activate: ctx => ctx }
      )
    )
  );
  await host.start();
  const ctx = await host.activate(id);
  const doc = await ctx.docs.current();
  return {
    host,
    ctx,
    doc,
    view,
    editor,
    gfx,
    root,
    store,
    blocks,
    binding,
    workspace,
    list,
    history,
    dispose() {
      binding.set();
      detach();
      history.destroy();
      spaceDoc.destroy();
      workspace.rootYDoc.destroy();
    },
  };
}
