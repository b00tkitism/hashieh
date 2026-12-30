import { Window } from 'happy-dom';

import { createHost, dependencyId, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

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
// Rotated elements are measured with this one, which it lacks.
globalThis.DOMQuad ??= class {
  constructor(...points) {
    this.points = points;
  }
  getBounds() {
    const [xs, ys] = ['x', 'y'].map(key => this.points.map(p => p[key]));
    const [x, y] = [Math.min(...xs), Math.min(...ys)];
    return new DOMRect(x, y, Math.max(...xs) - x, Math.max(...ys) - y);
  }
};
// It has no fonts either. Every character is half as wide as it is high.
window.HTMLCanvasElement.prototype.getContext = () => ({
  font: '',
  measureText(text) {
    const [size] = this.font.match(/\d+(?=px)/) ?? [16];
    return { width: (text.length * size) / 2 };
  },
});
window.HTMLElement.prototype.getBoundingClientRect = function () {
  return {
    x: 0,
    y: 0,
    width: 0,
    height:
      parseFloat(
        (this.style.fontSize || this.parentElement?.style.fontSize) ?? ''
      ) || 24,
  };
};
const native = await loadModule('./native-canvas.ts');
native.effects();
export const { Bound, ConnectorMode, ShapeType } = native;

// A note with a canvas, held by the real store, models and frame manager.
// Only the views are absent: nothing here draws or handles a pointer.
export function nativeNote(update) {
  const collection = new native.TestWorkspace({ id: 'notes' });
  collection.meta.initialize();
  const document = collection.createDoc('note');
  const store = document.getStore({
    extensions: [
      native.RootBlockSchemaExtension,
      native.SurfaceBlockSchemaExtension,
      native.FrameBlockSchemaExtension,
      native.ImageBlockSchemaExtension,
      native.NoteBlockSchemaExtension,
      native.ParagraphBlockSchemaExtension,
      native.EdgelessTextBlockSchemaExtension,
      native.DatabaseBlockSchemaExtension,
      native.TableBlockSchemaExtension,
      native.connectorWatcherExtension,
    ],
  });
  document.load();
  if (update) {
    Y.applyUpdate(store.spaceDoc, update);
  } else {
    const page = store.addBlock('affine:page');
    store.addBlock('affine:surface', {}, page);
    const note = store.addBlock(
      'affine:note',
      { xywh: '[0,-2000,400,200]' },
      page
    );
    store.addBlock('affine:paragraph', {}, note);
  }
  // AFFiNE makes a new editor on the same store when the user changes the mode.
  const mount = () => {
    const std = new native.BlockStdScope({
      store,
      extensions: [
        native.EditPropsStore,
        native.EdgelessCRUDExtension,
        native.EdgelessFrameManager,
      ],
    });
    std.render();
    std.mount();
    return { std, gfx: std.get(native.GfxControllerIdentifier) };
  };
  const { std, gfx } = mount();
  const history = store.history.undoManager;
  history.clear();
  return {
    collection,
    store,
    std,
    gfx,
    mount,
    history,
    surface: gfx.surface,
    frames: std.get(native.EdgelessFrameManagerIdentifier),
    crud: std.get(native.EdgelessCRUDExtension),
    // The shared data alone, without any model or cached index. An element
    // that was never locked has no lock field, which means the same as false.
    data: () =>
      JSON.parse(
        JSON.stringify(store.spaceDoc.getMap('blocks'), (key, value) =>
          key.endsWith('lockedBySelf') && !value ? undefined : value
        )
      ),
    dispose() {
      std.unmount();
      store.dispose();
      collection.dispose();
    },
  };
}

// The same note, opened by two activated plugins through the real host.
export async function nativeCanvas(t, update, hostOptions) {
  const note = nativeNote(update);
  const { store, gfx, history } = note;
  const host = createHost(hostOptions);
  const { binding } = host;
  const detach = binding.attach(store.spaceDoc, history);
  const root = { gfx, isConnected: true };
  const editor = { store, isConnected: true, querySelector: () => root };
  const view = { mode: 'edgeless', host: editor };
  binding.view = () => view;
  binding.editor = () => ({
    store,
    Text: native.Text,
    canvas: native.canvasTools,
  });
  binding.docPermission = async () => () => true;
  const workspace = {
    id: 'notes',
    rootYDoc: note.collection.doc,
    docCollection: {
      docs: new Map([['note', { loaded: true, spaceDoc: store.spaceDoc }]]),
      slots: {
        docListUpdated: { subscribe: () => ({ unsubscribe() {} }) },
      },
    },
    engine: { doc: { waitForDocLoaded: async () => {} } },
  };
  binding.set(workspace, 'note');
  await host.load(
    [id, dependencyId].map(key =>
      fixture(
        key,
        { capabilities: ['workspace.write'] },
        { activate: ctx => ctx }
      )
    )
  );
  await host.start();
  const ctx = await host.activate(id);
  const doc = await ctx.docs.current();
  const canvas = await ctx.canvas.open();
  t.after(() => {
    binding.set();
    detach();
    note.dispose();
  });
  return { ...note, host, binding, editor, ctx, doc, canvas };
}

// Native listeners finish their work in microtasks after a change.
export const settled = () => new Promise(resolve => setImmediate(resolve));

// Exchange everything two notes have not seen yet, in both directions.
export function sync(left, right) {
  const [a, b] = [left.store.spaceDoc, right.store.spaceDoc];
  const updates = [
    Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)),
    Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)),
  ];
  Y.applyUpdate(b, updates[0]);
  Y.applyUpdate(a, updates[1]);
}
