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
    names.forEach(name => {
      const id = store.addBlock('affine:paragraph', {}, note);
      textOf(id)?.insert(name, 0);
    });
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

/** A line of a new note, and each change of it as one step. */
function openLine(text: string) {
  const page = open(1);
  const [id] = page.ids();
  const line = () => page.textOf(id);
  line()?.clear();
  line()?.insert(text, 0);
  page.store.resetHistory();
  return {
    ...page,
    line,
    text: () => line()?.toString(),
    type: (what: string, at: number) =>
      page.step(() => line()?.insert(what, at)),
    erase: (at: number, length: number) =>
      page.step(() => line()?.delete(at, length)),
    remove: () => page.step(() => page.store.deleteBlock(id)),
    undo: page.store.undo,
  };
}

test('Undo of a deleted line restores all of its text', () => {
  const short = openLine('12');
  short.type('xyz', 1);
  short.erase(4, 1);
  short.undo();
  expect(short.text()).toBe('1xyz2');
  short.remove();
  short.undo();
  expect(short.text()).toBe('1xyz2');

  const hello = openLine('Hello');
  hello.type('XY', 2);
  hello.erase(4, 3);
  hello.undo();
  hello.remove();
  hello.undo();
  expect(hello.text()).toBe('HeXYllo');
  const reopened = new Y.Doc();
  Y.applyUpdate(reopened, Y.encodeStateAsUpdate(hello.spaceDoc));
  expect(reopened.getMap('blocks').toJSON()).toEqual(hello.data());
});

test('Undo of typing removes all of it after it was erased, restored and split', () => {
  const page = openLine('[]');
  page.type('abc', 1);
  page.erase(1, 3);
  page.undo();
  page.type('X', 2);
  expect(page.text()).toBe('[aXbc]');
  page.undo();
  expect(page.text()).toBe('[abc]');
  page.undo();
  expect(page.text()).toBe('[]');
  expect(page.store.canUndo).toBe(false);
});

test('Undo restores letters in their old order in a line that came back', () => {
  const page = openLine('P12');
  page.erase(2, 1);
  page.remove();
  page.undo();
  page.erase(0, 1);
  page.undo();
  expect(page.text()).toBe('P1');
  page.undo();
  expect(page.text()).toBe('P12');
});

test('Undo gives the state before each step, and Redo the one after it', () => {
  // Without the app's patch, about every tenth round fails.
  for (let round = 1; round <= 60; round++) {
    let seed = round;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const page = open(1);
    const { store, note, ids, textOf } = page;
    const { undoManager } = store.history;
    const change = () => {
      const all = ids();
      const id = all[random(all.length || 1)];
      const text = id && textOf(id);
      const kind = random(9);
      if (!text || kind === 0) {
        const added = store.addBlock(
          'affine:paragraph',
          {},
          note,
          random(all.length + 1)
        );
        textOf(added)?.insert('new', 0);
      } else if (kind < 3) {
        store.deleteBlock(id);
      } else if (kind < 4 && all.length > 1) {
        const others = all.filter(other => other !== id);
        store.moveBlocks([id], note, others[random(others.length)]);
      } else if (kind < 7 || text.length === 0) {
        text.insert('uvw'.slice(random(3)), random(text.length + 1));
      } else {
        const at = random(text.length);
        text.delete(at, Math.min(1 + random(3), text.length - at));
      }
    };
    /** What the note was before the step of each entry of the history. */
    const before = { undo: [] as unknown[], redo: [] as unknown[] };
    const stacks = {
      undo: () => undoManager.undoStack.length,
      redo: () => undoManager.redoStack.length,
    };
    const go = (what: 'undo' | 'redo', back: 'undo' | 'redo') => {
      const now = page.data();
      const count = stacks[what]();
      const countBack = stacks[back]();
      store[what]();
      // Steps without anything to undo are skipped.
      const left = stacks[what]();
      expect(page.data(), `round ${round}`).toEqual(
        left < count ? before[what][left] : now
      );
      before[what].length = left;
      if (stacks[back]() > countBack) {
        before[back][countBack] = now;
      }
    };
    for (let i = 0; i < 20; i++) {
      const kind = random(10);
      if (kind < 6) {
        const now = page.data();
        const count = stacks.undo();
        page.step(change);
        if (stacks.undo() > count) {
          before.undo[count] = now;
        }
      } else if (kind < 9) {
        go('undo', 'redo');
      } else {
        go('redo', 'undo');
      }
    }
    while (stacks.undo() > 0) {
      go('undo', 'redo');
    }
    while (stacks.redo() > 0) {
      go('redo', 'undo');
    }
  }
}, 20_000);

/** Two people with the same keys in a line. Both see each change at once. */
function openKeys() {
  const me = open(1);
  const [id] = me.ids();
  const keys = ({ spaceDoc }: Device) =>
    spaceDoc.getMap<Y.Map<unknown>>('blocks').get(id);
  keys(me)?.set('k', 'first');
  me.store.resetHistory();
  const other = open(2, me.spaceDoc);
  const then = (fn: () => void) => () => {
    fn();
    sync(me, other);
    expect(other.data()).toEqual(me.data());
    const reopened = new Y.Doc();
    Y.applyUpdate(reopened, Y.encodeStateAsUpdate(me.spaceDoc));
    expect(reopened.getMap('blocks').toJSON()).toEqual(me.data());
  };
  return {
    me,
    other,
    keys,
    step: (fn: (map: Y.Map<unknown>) => void, device = me) =>
      then(() => device.step(() => fn(keys(device)!)))(),
    remove: then(() => me.step(() => me.store.deleteBlock(id))),
    undo: then(me.store.undo),
    redo: then(me.store.redo),
    value: () => keys(me)?.get('k'),
  };
}

test('all devices have the same values after a block came back', () => {
  const { step, remove, undo, value, me } = openKeys();
  step(map => {
    map.set('k', 'short');
    map.delete('k');
  });
  remove();
  undo();
  step(map => map.set('k', 'second'));
  while (me.store.canUndo) {
    undo();
  }
  expect(value()).toBe('first');
});

test('Undo brings back a removed key whose later value is in no step any more', () => {
  const long = openKeys();
  long.step(map => map.delete('k'));
  long.step(map => map.set('k', 'back'));
  long.undo();
  long.step(map => map.set('else', 1));
  long.undo();
  long.undo();
  expect(long.value()).toBe('first');

  const short = openKeys();
  short.step(map => map.delete('k'));
  short.step(map => {
    map.set('k', 'back');
    map.delete('k');
  });
  short.undo();
  expect(short.value()).toBe('first');
});

test('Undo of a key leaves what another person did to it', () => {
  const change = (map: Y.Map<unknown>) => map.set('k', 'theirs');
  const removal = (map: Y.Map<unknown>) => map.delete('k');
  for (const [theirs, end] of [
    [change, 'theirs'],
    [removal, undefined],
  ] as const) {
    const plain = openKeys();
    plain.step(map => map.set('k', 'mine'));
    plain.step(theirs, plain.other);
    plain.undo();
    expect(plain.value()).toBe(end);

    // Also if it came between steps that are in no history any more,
    const long = openKeys();
    long.step(map => map.delete('k'));
    long.step(map => map.set('k', 'back'));
    long.undo();
    long.step(change, long.other);
    long.step(theirs, long.other);
    long.step(map => map.set('else', 1));
    long.undo();
    long.undo();
    expect(long.value()).toBe(end);

    // and if the line was deleted and restored since.
    const copy = openKeys();
    copy.step(map => map.set('k', 'mine'));
    copy.remove();
    copy.undo();
    copy.step(theirs, copy.other);
    copy.undo();
    expect(copy.value()).toBe(end);
  }
});

test('Undo and Redo of keys are exact, and never touch what another person did', () => {
  // Without the app's patch, about every tenth round fails.
  for (let round = 1; round <= 120; round++) {
    let seed = round;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const { me, other, keys, ...page } = openKeys();
    const { undoManager } = me.store.history;
    // The key that they changed last, and which I have not changed since.
    const theirs = new Map<string, unknown>();
    const before = { undo: [] as unknown[], redo: [] as unknown[] };
    const isAlone = round % 2 === 0;
    let value = 0;
    const change = (device: Device) => (map: Y.Map<unknown>) => {
      for (let i = random(2); i >= 0; i--) {
        const key = random(2) ? 'k' : 'l';
        const kind = random(3);
        if (kind === 0 && !map.has(key)) continue;
        if (kind > 0) map.set(key, value++);
        if (kind < 2) map.delete(key);
        if (device === other) theirs.set(key, map.get(key));
        else theirs.delete(key);
      }
    };
    for (let i = 0; i < 24; i++) {
      const now = me.data();
      const { length } = undoManager.undoStack;
      const kind = random(12);
      if (kind < 4 && keys(me)) {
        page.step(change(me));
        if (undoManager.undoStack.length > length) before.undo[length] = now;
      } else if (kind < 5 && keys(me)) {
        page.remove();
        before.undo[length] = now;
      } else if (kind < 7 && keys(me) && !isAlone) {
        page.step(change(other), other);
      } else {
        const [what, back] =
          kind < 10 ? (['undo', 'redo'] as const) : (['redo', 'undo'] as const);
        const count = undoManager[`${what}Stack`].length;
        const countBack = undoManager[`${back}Stack`].length;
        page[what]();
        const left = undoManager[`${what}Stack`].length;
        if (isAlone) {
          expect(me.data(), `round ${round}`).toEqual(
            left < count ? before[what][left] : now
          );
        }
        if (undoManager[`${back}Stack`].length > countBack) {
          before[back][countBack] = now;
        }
        for (const [key, end] of keys(me) ? theirs : []) {
          expect(keys(me)?.get(key), `round ${round}`).toBe(end);
        }
      }
    }
  }
}, 20_000);

test('a field goes back only through steps inside of it', () => {
  const page = open(1);
  const { store, ids, textOf, step } = page;
  const [a, b] = ids();
  const field = [store.getModelById(b)!.yBlock];
  const { history } = store;
  step(() => textOf(a)?.insert('1', 1));
  step(() => textOf(b)?.insert('1', 1));
  step(() => textOf(b)?.insert('2', 2));
  history.stepWithin('undo', field);
  expect(page.lines()).toEqual(['a1', 'b1', 'c', 'd']);
  history.stepWithin('undo', field);
  history.stepWithin('undo', field);
  expect(page.lines()).toEqual(['a1', 'b', 'c', 'd']);
  expect([store.canUndo, store.canRedo]).toEqual([true, true]);
  history.stepWithin('redo', field);
  history.stepWithin('redo', field);
  history.stepWithin('redo', field);
  expect(page.lines()).toEqual(['a1', 'b12', 'c', 'd']);
  expect(store.canRedo).toBe(false);

  // It would lose itself with a step that added or removed a block.
  step(() => store.addBlock('affine:paragraph', {}, page.note));
  history.stepWithin('undo', [store.doc.yBlocks]);
  expect(page.ids()).toHaveLength(5);

  // All of it is in the history of the note.
  for (let i = 0; i < 4; i++) {
    store.undo();
  }
  expect(page.lines()).toEqual(names);
});

test('a step in a field without an effect does not lead to one outside of it', () => {
  const page = open(1);
  const { store, ids, textOf, step } = page;
  const [a, b] = ids();
  const field = [store.getModelById(b)!.yBlock];
  step(() => textOf(b)?.insert('1', 1));
  step(() => textOf(a)?.insert('1', 1));
  step(() => textOf(b)?.insert('2', 2));
  page.spaceDoc.transact(() => textOf(b)?.yText.delete(2, 1), 'plugin');
  store.history.stepWithin('undo', field);
  expect(page.lines()).toEqual(['a1', 'b1', 'c', 'd']);
  expect(store.canUndo).toBe(true);
  store.undo();
  expect(page.lines()).toEqual(['a', 'b1', 'c', 'd']);
});

test('a field and the page undo and redo the same steps, at random', () => {
  // With a history of its own for the field, most rounds fail.
  for (let round = 1; round <= 60; round++) {
    let seed = round;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const page = open(1);
    const { store, ids, textOf, step } = page;
    const { history } = store;
    const { undoManager } = history;
    /** What the note was before the step of each entry, and which line it changed. */
    const steps = {
      undo: [] as { data: unknown; line: string | null }[],
      redo: [] as { data: unknown; line: string | null }[],
    };
    for (let i = 0; i < 40; i++) {
      const all = ids();
      const id = all[random(all.length || 1)];
      const text = id && textOf(id);
      const now = page.data();
      const kind = random(12);
      if (text && kind < 5) {
        const length = text.length;
        step(() =>
          length > 0 && random(2)
            ? text.delete(random(length), 1)
            : text.insert('xy', random(length + 1))
        );
        steps.undo.push({ data: now, line: id });
        steps.redo = [];
      } else if (id && kind < 6) {
        step(() => store.deleteBlock(id));
        steps.undo.push({ data: now, line: null });
        steps.redo = [];
      } else {
        const [what, back] =
          random(3) > 0
            ? (['undo', 'redo'] as const)
            : (['redo', 'undo'] as const);
        const last = steps[what].at(-1);
        const isField = !!id && random(2) === 0;
        if (isField) {
          history.stepWithin(what, [store.getModelById(id)!.yBlock]);
        } else {
          store[what]();
        }
        const goes = !!last && (!isField || last.line === id);
        expect(page.data(), `round ${round}`).toEqual(goes ? last.data : now);
        if (goes) {
          steps[what].pop();
          steps[back].push({ data: now, line: last.line });
        }
      }
      expect(undoManager.undoStack).toHaveLength(steps.undo.length);
      expect(undoManager.redoStack).toHaveLength(steps.redo.length);
    }
  }
}, 20_000);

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
