import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import type { BlockModel } from '../model/index.js';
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

/** A note whose `count` follows from its lines, like a height that a view measures. */
function openMeasured() {
  const page = open(1);
  const { store } = page;
  const { props } = store.root as BlockModel<{ count: number }>;
  const write = (count: number) =>
    store.transactDerived(() => {
      props.count = count;
    });
  const measure = () => {
    const count = page.lines().join('').length;
    if (props.count !== count) write(count);
  };
  measure();
  store.resetHistory();
  return {
    ...page,
    write,
    measure,
    height: () => props.count,
    steps: () => {
      const { undoStack, redoStack } = store.history.undoManager;
      return [undoStack.length, redoStack.length];
    },
  };
}

test('what follows from a step goes with it, at any time', () => {
  const { store, ids, textOf, step, measure, height, steps } = openMeasured();
  const [a] = ids();
  step(() => textOf(a)?.insert('123', 1));
  measure();
  expect([height(), steps()]).toEqual([7, [1, 0]]);
  // The next step does not become a part of the last one.
  step(() => textOf(a)?.insert('4', 4));
  measure();
  expect([height(), steps()]).toEqual([8, [2, 0]]);
  store.undo();
  expect(height()).toBe(7);
  store.undo();
  expect([height(), steps()]).toEqual([4, [0, 2]]);
  store.redo();
  store.redo();
  expect([height(), steps()]).toEqual([8, [2, 0]]);
});

test('what follows from Undo or Redo is no step and keeps Redo', () => {
  const { store, ids, textOf, step, write, height, steps, data, spaceDoc } =
    openMeasured();
  const [a] = ids();
  step(() => textOf(a)?.insert('123', 1));
  const after = data();
  store.undo();
  // Like another font, which needs another height.
  write(99);
  expect([height(), steps()]).toEqual([99, [0, 1]]);
  store.redo();
  expect([data(), steps()]).toEqual([after, [1, 0]]);
  write(98);
  expect(steps()).toEqual([1, 0]);
  store.undo();
  // The note is as it was before the step.
  expect([height(), steps()]).toEqual([4, [0, 1]]);

  // Also in the same moment, while the listeners hear of Undo.
  let isWriting = true;
  const onChange = () => {
    if (isWriting) {
      isWriting = false;
      write(97);
    }
  };
  const blocks = spaceDoc.getMap('blocks');
  store.redo();
  blocks.observeDeep(onChange);
  store.undo();
  blocks.unobserveDeep(onChange);
  expect([height(), steps()]).toEqual([97, [0, 1]]);
  store.redo();
  expect(steps()).toEqual([1, 0]);
  expect(textOf(a)?.toString()).toBe('a123');
});

test('what follows from Undo is in the way of no other step', () => {
  // A size that the user sets, and a view that rounds what it finds.
  for (let round = 1; round <= 200; round++) {
    let seed = round;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const { store, step, write, height, steps, ids, textOf } = openMeasured();
    const { props } = store.root as BlockModel<{ count: number }>;
    const [line] = ids();
    let sizes = [height()];
    let place = 0;
    const log: string[] = [];
    for (let i = 0; i < 30; i++) {
      const kind = random(9);
      log.push(`${kind}`);
      if (kind < 3) {
        if (place) place--;
        store.undo();
      } else if (kind < 5) {
        if (place < sizes.length - 1) place++;
        store.redo();
      } else if (kind < 7) {
        write(Math.floor(height()) + random(9) / 10);
      } else {
        const size = kind === 7 ? 10 * (i + 1) : height();
        step(() => {
          if (kind === 7) props.count = size;
          else textOf(line)?.insert('x', 0);
        });
        sizes = [...sizes.slice(0, ++place), size];
      }
      expect(Math.floor(height()), `${round}: ${log.join()}`).toBe(
        Math.floor(sizes[place])
      );
      expect(steps()).toEqual([place, sizes.length - 1 - place]);
    }
  }
}, 20_000);

test('what follows from a step goes with it while a program writes something else', () => {
  const page = openMeasured();
  const { store, spaceDoc, ids, textOf, step, measure, height, steps } = page;
  const [a] = ids();
  const other = spaceDoc.getMap<Y.Map<unknown>>('blocks').get(page.note)!;
  let count = 0;
  const program = () =>
    spaceDoc.transact(() => other.set('count', ++count), 'program');
  step(() => textOf(a)?.insert('123', 1));
  program();
  measure();
  expect([height(), steps()]).toEqual([7, [1, 0]]);
  store.undo();
  program();
  measure();
  expect([height(), steps()]).toEqual([4, [0, 1]]);
  store.redo();
  expect([height(), steps()]).toEqual([7, [1, 0]]);
  expect(other.get('count')).toBe(2);
});

test('what follows from another person is in no step', () => {
  const page = openMeasured();
  const { store, ids, textOf, step, measure, height, steps } = page;
  const [a, b] = ids();
  const other = open(2, page.spaceDoc);
  step(() => textOf(a)?.insert('1', 1));
  measure();
  step(() => textOf(a)?.insert('2', 2));
  measure();
  store.undo();
  other.textOf(b)?.insert('other', 0);
  sync(page, other);
  measure();
  expect([height(), steps()]).toEqual([10, [1, 1]]);
  store.undo();
  // Not the height before the change of the other person.
  expect(height()).toBe(10);
  expect(steps()).toEqual([0, 2]);

  // What finishes a change of the user belongs to it all the same.
  step(() => textOf(a)?.insert('1', 1));
  other.textOf(b)?.insert('other', 0);
  sync(page, other);
  const [, , c] = ids();
  store.transactDerived(() => textOf(c)?.clear(), true);
  expect(steps()).toEqual([1, 0]);
  store.undo();
  expect(page.lines()).toEqual(['a', 'otherotherb', 'c', 'd']);
  store.redo();
  expect(page.lines()).toEqual(['a1', 'otherotherb', '', 'd']);
});

test('what follows from steps leaves them alone, at random', () => {
  for (let round = 1; round <= 60; round++) {
    let seed = round;
    const random = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const page = openMeasured();
    const { store, ids, textOf, step, data, measure, height, note } = page;
    /** What the note was before the step of each entry. */
    const states = { undo: [] as unknown[], redo: [] as unknown[] };
    for (let i = 0; i < 40; i++) {
      const all = ids();
      const id = all[random(all.length || 1)];
      const text = id && textOf(id);
      const now = data();
      const kind = random(12);
      if (kind < 6) {
        step(() => {
          if (!text) store.addBlock('affine:paragraph', {}, note);
          else if (kind === 5) store.deleteBlock(id);
          else if (text.length > 0 && random(2)) text.delete(0, 1);
          else text.insert('xy', random(text.length + 1));
        });
        states.undo.push(now);
        states.redo = [];
      } else {
        const [what, back] =
          random(3) > 0
            ? (['undo', 'redo'] as const)
            : (['redo', 'undo'] as const);
        store[what]();
        const last = states[what].pop();
        if (last) states[back].push(now);
        expect(data(), `round ${round}`).toEqual(last ?? now);
      }
      if (random(2)) store.captureSync();
      measure();
      expect(height()).toBe(page.lines().join('').length);
      const { undoStack, redoStack } = store.history.undoManager;
      expect(undoStack).toHaveLength(states.undo.length);
      expect(redoStack).toHaveLength(states.redo.length);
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

test('an empty text for an editor never takes the place of another one', () => {
  for (let round = 0; round < 60; round++) {
    let seed = round + 1;
    const random = (count: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % count;
    };
    const page = open(1);
    const { store, spaceDoc, step } = page;
    const blocks = spaceDoc.getMap<Y.Map<Y.Text>>('blocks');
    const cells = ['one', 'two'].map(key => {
      const block = () => blocks.get(page.note)!;
      return {
        text: () => block().get(key),
        set: (text: Y.Text) => block().set(key, text),
        clear: () => block().delete(key),
      };
    });
    // Whether a text is empty or missing makes no difference to the user.
    const now = () => cells.map(({ text }) => text()?.toString() ?? '');
    const edit = ({ text, set }: (typeof cells)[number]) => {
      if (text()) return;
      const empty = new Y.Text();
      store.history.placeText(empty, () => set(empty));
    };
    const close = ({ text, clear }: (typeof cells)[number]) => {
      const current = text();
      if (current?.length === 0) store.transactDerived(clear, true);
    };
    let states = [now()];
    let place = 0;
    const log: string[] = [];
    for (let i = 0; i < 60; i++) {
      const cell = cells[random(2)];
      const what = random(8);
      log.push(`${cells.indexOf(cell)}:${what}`);
      if (what < 2 && place) {
        place--;
        store.undo();
      } else if (what < 4 && place < states.length - 1) {
        place++;
        store.redo();
      } else if (what === 4) {
        edit(cell);
      } else if (what === 5) {
        close(cell);
      } else {
        const text = cell.text();
        if (what === 7) {
          if (!text?.length) continue;
          step(random(2) ? cell.clear : () => text.delete(0, text.length));
        } else {
          edit(cell);
          step(() =>
            cell.text()!.insert(0, String.fromCharCode(97 + random(26)))
          );
        }
        states = [...states.slice(0, ++place), now()];
      }
      const { undoStack, redoStack } = store.history.undoManager;
      expect(now(), `${round} ${log.join(' ')}`).toEqual(states[place]);
      expect(
        [undoStack.length, redoStack.length],
        `${round} ${log.join(' ')}`
      ).toEqual([place, states.length - 1 - place]);
    }
  }
}, 20_000);

// Found at random. The editor closes and removes the empty text, and opens again.
test.each([
  'erase undo redo close type undo undo',
  'erase type undo close type undo undo redo redo',
  'erase type undo close redo undo close type undo undo',
  'erase type erase undo undo close redo undo close type undo undo',
  'erase type erase close undo undo close type undo undo redo redo',
])('Undo restores a text that another one took the place of: %s', actions => {
  for (const isDeleted of [true, false]) {
    const { store, spaceDoc, step, note } = open(1);
    const block = spaceDoc
      .getMap<Y.Map<Y.Text | undefined>>('blocks')
      .get(note)!;
    const text = () => block.get('cell');
    const now = () => text()?.toString() ?? '';
    const edit = () => {
      if (text()) return;
      const empty = new Y.Text();
      store.history.placeText(empty, () => block.set('cell', empty));
    };
    edit();
    step(() => text()?.insert(0, 'old'));
    store.resetHistory();
    let states = ['old'];
    let place = 0;
    for (const action of actions.split(' ')) {
      if (action === 'undo') {
        place--;
        store.undo();
      } else if (action === 'redo') {
        place++;
        store.redo();
      } else if (action === 'close') {
        store.transactDerived(() => {
          if (isDeleted) block.delete('cell');
          else block.set('cell', undefined);
        }, true);
      } else {
        edit();
        step(() => {
          if (action === 'type') text()?.insert(0, 'new');
          else text()?.delete(0, text()!.length);
        });
        states = [...states.slice(0, ++place), now()];
      }
      expect(now(), action).toBe(states[place]);
    }
  }
});

test('what follows from Undo stays out of the steps before a text for an editor', () => {
  const page = openMeasured();
  const { store, spaceDoc, step, write, height } = page;
  const { props } = store.root as BlockModel<{ count: number }>;
  const block = spaceDoc.getMap<Y.Map<Y.Text>>('blocks').get(page.note)!;
  const before = height();
  step(() => (props.count = 50));
  step(() => (props.count = 60));
  store.undo();
  write(51);
  const empty = new Y.Text();
  store.history.placeText(empty, () => block.set('cell', empty));
  step(() => empty.insert(0, 'new'));
  store.undo();
  expect([height(), page.steps()]).toEqual([50, [1, 1]]);
  store.undo();
  expect([height(), page.steps()]).toEqual([before, [0, 2]]);
});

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
