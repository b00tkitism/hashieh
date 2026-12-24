import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import type { Text } from '../reactive/index.js';
import { TestWorkspace } from '../test/test-workspace.js';
import {
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
  RootBlockSchemaExtension,
} from './test-schema.js';

// Yjs takes a new client ID when it meets its own, and logs that.
vi.spyOn(console, 'log').mockImplementation(() => {});

const extensions = [
  RootBlockSchemaExtension,
  NoteBlockSchemaExtension,
  ParagraphBlockSchemaExtension,
];
const names = ['a', 'b', 'c', 'd'];

/** A device with a note of four lines, new or from another device. */
function open(clientID: number, from?: Y.Doc) {
  let count = 0;
  const idGenerator = () => `${clientID}-${count++}`;
  const workspace = new TestWorkspace({ id: 'test', idGenerator });
  workspace.meta.initialize();
  const document = workspace.createDoc('home');
  const { spaceDoc } = document;
  spaceDoc.clientID = clientID;
  const store = document.getStore({ extensions });
  if (from) {
    Y.applyUpdate(spaceDoc, Y.encodeStateAsUpdate(from));
  }
  store.load();
  if (!from) {
    const page = store.addBlock('affine:page');
    const note = store.addBlock('affine:note', {}, page);
    names.forEach(name => addLine(name));
    function addLine(name: string) {
      const id = store.addBlock('affine:paragraph', {}, note);
      textOf(id)?.insert(name, 0);
    }
  }
  store.resetHistory();
  function textOf(id: string) {
    const props = store.getModelById(id)?.props as { text?: Text } | undefined;
    return props?.text;
  }
  const [note] = store.getBlocksByFlavour('affine:note');
  return {
    document,
    spaceDoc,
    store,
    note: note.id,
    textOf,
    ids: () => store.getModelById(note.id)?.children.map(({ id }) => id) ?? [],
    lines() {
      return this.ids().map(id => textOf(id)?.toString());
    },
    data: () => spaceDoc.getMap('blocks').toJSON(),
    /** One step for Undo. */
    step(fn: () => void) {
      store.captureSync();
      store.transact(fn);
      store.captureSync();
    },
  };
}

type Device = ReturnType<typeof open>;

function sync(...devices: Device[]) {
  const updates = devices.map(({ spaceDoc }) =>
    Y.encodeStateAsUpdate(spaceDoc)
  );
  devices.forEach(({ spaceDoc }) =>
    updates.forEach(update => Y.applyUpdate(spaceDoc, update))
  );
}

test("Yjs has the app's patch, which keeps Undo from failing halfway", () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<Y.Map<Y.Array<string>>>('blocks');
  const undo = new Y.UndoManager(blocks, { captureTimeout: 0 });
  const list = () => blocks.get('p')?.get('list');
  const block = new Y.Map<Y.Array<string>>();
  block.set('list', Y.Array.from(['x', 'y']));
  blocks.set('p', block);
  list()?.delete(0);
  blocks.delete('p');
  undo.undo();
  list()?.push(['z']);
  undo.undo();
  list()?.delete(0);
  doc.transact(() => blocks.delete('p'), 'someone else');
  expect(
    () => undo.undo(),
    'Yjs runs without .yarn/patches/yjs-npm-13.6.21-c9f1f3397c.patch. An Undo can then lose or double blocks. Run yarn install, or move the patch to the new version of Yjs'
  ).not.toThrow();
});

test('Undo does not restore what an earlier step deleted, with two stores of a note', () => {
  const page = open(1);
  // The app makes one for the preview of a dragged block, for example.
  page.document.getStore({ id: 'preview', extensions }).load();
  const [id] = page.ids();
  page.step(() => {
    page.textOf(id)?.delete(0, 1);
    page.textOf(id)?.insert('new', 0);
  });
  page.step(() => page.store.deleteBlock(id));
  page.store.undo();
  expect(page.lines()).toEqual(['new', 'b', 'c', 'd']);
  page.store.undo();
  expect(page.lines()).toEqual(names);
});

/**
 * Two people edit and undo at random, and something writes without a step for
 * Undo. Without `gc`, Yjs frees nothing, so that Undo finds every copy.
 */
function play(seed: number, gc: boolean) {
  const random = (max: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  };
  const left = open(1);
  const right = open(2, left.spaceDoc);
  const devices = [left, right];
  devices.forEach(({ spaceDoc }) => (spaceDoc.gc = gc));

  /** The lines in the shared data, which a step is still changing. */
  const lines = ({ spaceDoc, note }: Device) => {
    const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
    const children = blocks.get(note)?.get('sys:children') as Y.Array<string>;
    return children.toArray().filter(id => blocks.has(id));
  };
  const edit = (device: Device) => {
    const { store, note, textOf } = device;
    const all = lines(device);
    const id = all[random(all.length || 1)];
    const other = all[random(all.length || 1)];
    const text = id && textOf(id);
    const kind = random(8);
    if (!text || kind === 0) {
      store.addBlock('affine:paragraph', {}, note, random(all.length + 1));
    } else if (kind === 1) {
      store.deleteBlock(id);
    } else if (kind === 2 && id !== other) {
      store.moveBlocks([id], note, other);
    } else if (text.yText.length > 0 && kind > 4) {
      text.delete(random(text.yText.length), 1);
    } else {
      text.insert('+-', random(text.yText.length + 1));
    }
  };
  const states: unknown[] = [];
  const steps: number[] = [];
  const undo = (fn: () => void) => {
    fn();
    states.push(left.data());
    steps.push(left.store.history.undoManager.undoStack.length);
  };
  const removeOne = (device: Device) => {
    const all = lines(device);
    if (all.length > 0) {
      device.store.deleteBlock(all[random(all.length)]);
    }
  };
  for (let i = 0; i < 24; i++) {
    const kind = random(12);
    if (kind < 4) {
      left.step(() => {
        for (let j = random(4); j >= 0; j--) {
          edit(left);
        }
      });
    } else if (kind < 7) {
      left.step(() => removeOne(left));
      undo(left.store.undo);
    } else if (kind < 8) {
      left.spaceDoc.transact(() => removeOne(left), 'plugin');
    } else if (kind < 9) {
      sync(left, right);
      right.step(() => (random(2) ? removeOne(right) : edit(right)));
      sync(left, right);
    } else if (kind < 11) {
      undo(left.store.undo);
    } else {
      undo(left.store.redo);
    }
  }
  while (left.store.canUndo) {
    undo(left.store.undo);
  }
  expect(left.store.history.undoManager.canUndo()).toBe(false);
  sync(left, right);
  expect(left.data()).toEqual(right.data());
  return { states, steps, end: left.data() };
}

test('a step with nothing left to restore does not count as one to undo', () => {
  const page = open(1);
  const [id] = page.ids();
  page.step(() => page.textOf(id)?.insert('new', 0));
  page.spaceDoc.transact(() => page.store.deleteBlock(id), 'plugin');
  expect(page.store.canUndo).toBe(true);
  page.store.undo();
  expect(page.lines()).toEqual(['b', 'c', 'd']);
  expect(page.store.canUndo).toBe(false);
});

test('Undo restores what it can, whatever was deleted meanwhile', () => {
  // Without the app's patch, Yjs fails in rounds 77 and 99.
  for (let seed = 61; seed <= 110; seed++) {
    const real = play(seed, true);
    const ideal = play(seed, false);
    // A step with nothing left to restore is skipped at once if Yjs has freed
    // that, and takes an Undo of its own if not. From there, both differ.
    const skipped = real.steps.findIndex((n, i) => n !== ideal.steps[i]);
    const count = skipped < 0 ? real.states.length : skipped;
    expect(real.states.slice(0, count), `round ${seed}`).toEqual(
      ideal.states.slice(0, count)
    );
    if (skipped < 0) {
      expect(real.end, `round ${seed}`).toEqual(ideal.end);
    }
  }
}, 20_000);
