import { mountConnectorLabelEditor } from '@blocksuite/affine-gfx-connector';
import { mountShapeTextEditor } from '@blocksuite/affine-gfx-shape';
import {
  type ConnectorElementModel,
  ConnectorMode,
  type MindmapElementModel,
  type ShapeElementModel,
  TextResizing,
} from '@blocksuite/affine-model';
import type { RichText } from '@blocksuite/affine-rich-text';
import { FontLoaderService } from '@blocksuite/affine-shared/services';
import { type BlockComponent, TextSelection } from '@blocksuite/std';
import { GfxControllerIdentifier, type Viewport } from '@blocksuite/std/gfx';
import { beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type * as Y from 'yjs';

import { canvasTexts, type Surface } from '../utils/canvas-texts.js';
import { wait } from '../utils/common.js';
import { getSurface } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

let edgeless: BlockComponent;
let surface: Surface;

beforeEach(async () => {
  const cleanup = await setupEditor('edgeless');
  edgeless = editor.std.view.getBlock(doc.root!.id)!;
  surface = getSurface(doc, editor).model;
  // A font that arrives during a test changes every size. They come from the
  // internet, and it makes no difference if none of them arrives.
  const { fontFaces } = editor.std.get(FontLoaderService);
  const fonts = Promise.allSettled(fontFaces.map(({ loaded }) => loaded));
  await Promise.race([fonts, wait(8000)]);
  return cleanup;
});

const find = () =>
  edgeless.querySelector<RichText>(
    '[data-range-sync-exclude="true"] rich-text'
  );
const openText = async (open: () => void) => {
  open();
  await vi.waitFor(() =>
    expect(find()?.inlineEditor?.getInlineRange()).toBeTruthy()
  );
  find()!.inlineEditor!.focusEnd();
  await wait(50);
};
const leave = async () => {
  find()!.inlineEditor!.rootElement!.blur();
  await wait(50);
};
const type = async (keys: string) => {
  await userEvent.keyboard(keys);
  await wait(100);
};

/** Every size and place in the note. */
const sizes = () => {
  const found: Record<string, number[]> = {};
  const add = (id: string, value: unknown) => {
    const box = typeof value === 'string' ? JSON.parse(value) : value;
    if (Array.isArray(box)) found[id] = box;
  };
  doc.spaceDoc.getMap<Y.Map<unknown>>('blocks').forEach((block, id) => {
    add(id, block.get('prop:xywh'));
  });
  surface.elementModels.forEach(({ id, yMap }) => {
    add(id, yMap.get('xywh'));
    // An empty label has a place only while it is edited.
    if ((yMap.get('text') as Y.Text | undefined)?.length) {
      add(`${id} label`, yMap.get('labelXYWH'));
    }
  });
  return found;
};
type Sizes = ReturnType<typeof sizes>;

/** An open editor can measure up to a pixel more or less. */
const expectSizes = (expected: Sizes, step = '') => {
  const now = sizes();
  expect(Object.keys(now).sort(), step).toEqual(Object.keys(expected).sort());
  const isSame = Object.entries(now).every(([id, box]) =>
    box.every((value, index) => Math.abs(value - expected[id][index]) <= 1)
  );
  if (!isSame) expect(now, step).toEqual(expected);
};

type Texts = Record<
  string,
  (surface: Surface, edgeless: BlockComponent) => { open: () => void }
>;

const more: Texts = {
  'shape that is as wide as its text'(surface, edgeless) {
    const id = surface.addElement({
      type: 'shape',
      xywh: '[0,0,100,40]',
      textResizing: TextResizing.AUTO_WIDTH_AND_HEIGHT,
    });
    const shape = surface.getElementById(id) as ShapeElementModel;
    return { open: () => mountShapeTextEditor(shape, edgeless) };
  },
  'node of a mind map'(surface, edgeless) {
    const id = surface.addElement({
      type: 'mindmap',
      children: {
        text: 'root',
        children: [{ text: 'one', children: [{ text: 'leaf' }] }],
      },
    });
    const { tree } = surface.getElementById(id) as MindmapElementModel;
    return {
      open: () =>
        mountShapeTextEditor(
          tree.children[0].element as ShapeElementModel,
          edgeless
        ),
    };
  },
};
const texts: Texts = { ...canvasTexts, ...more };

test.each(Object.keys(texts))(
  'every step in the text of a %s has the size of its text',
  async kind => {
    const { open } = texts[kind](surface, edgeless);
    await wait(100);
    const first = ' some words';
    const second = ' that go on and on and need more place than before';
    // The size of one part alone.
    await openText(open);
    await type('a');
    await leave();
    doc.resetHistory();
    const before = sizes();
    await openText(open);
    await type(first);
    await leave();
    const one = sizes();
    doc.undo();
    await wait(50);
    expectSizes(before);

    await openText(open);
    await type(first);
    await wait(550);
    await type(second);
    await leave();
    const two = sizes();
    const hasSize = kind !== 'frame' && kind !== 'group';
    if (hasSize) expect(two).not.toEqual(one);
    expect(doc.history.undoManager.undoStack).toHaveLength(2);
    for (let round = 0; round < 2; round++) {
      for (const [step, size] of [
        ['undo', one],
        ['undo', before],
        ['redo', one],
        ['redo', two],
      ] as const) {
        doc[step]();
        await wait(50);
        expectSizes(size, step);
      }
    }
  }
);

test('a new label is on its connector after each Undo', async () => {
  const { open } = canvasTexts.connector(surface, edgeless);
  await wait(100);
  doc.resetHistory();
  await openText(open);
  await type('Hello');
  await leave();
  const one = sizes();
  doc.undo();
  await wait(50);
  await openText(open);
  await type('Hello');
  await wait(550);
  await type(' you');
  await leave();
  const { host } = editor;
  host!.focus();
  await userEvent.keyboard('{Control>}z{/Control}');
  await wait(50);
  expectSizes(one);
});

/** Drag with the mouse, from and to places in the note. */
const drag = async (from: [number, number], to: [number, number]) => {
  const { viewport } = editor.std.get(GfxControllerIdentifier);
  const host = editor.host!;
  const fire = (type: string, [x, y]: number[], target: Element | Document) => {
    const [viewX, viewY] = viewport.toViewCoord(x, y);
    const { left, top } = viewport;
    target.dispatchEvent(
      new PointerEvent(type, {
        clientX: viewX + left,
        clientY: viewY + top,
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        buttons: type === 'pointerup' ? 0 : 1,
      })
    );
  };
  fire('pointerdown', from, host);
  for (let part = 1; part <= 5; part++) {
    const at = from.map((value, i) => value + ((to[i] - value) * part) / 5);
    fire('pointermove', at, host);
    await wait(30);
  }
  return async () => {
    fire('pointerup', to, host);
    await wait(100);
  };
};

test('a label goes with a shape that the user drags in the same step', async () => {
  const ends = ['[0,0,50,50]', '[400,0,50,50]'].map(xywh =>
    surface.addElement({ type: 'shape', filled: true, xywh })
  );
  const id = surface.addElement({
    type: 'connector',
    source: { id: ends[0], position: [1, 0.5] },
    target: { id: ends[1], position: [0, 0.5] },
  });
  const connector = surface.getElementById(id) as ConnectorElementModel;
  await wait(100);
  doc.resetHistory();
  await openText(() => mountConnectorLabelEditor(connector, edgeless));
  await type('Hello');
  await leave();
  const one = sizes();
  await wait(550);

  const drop = await drag([25, 25], [25, 325]);
  // Shown, and in no step yet.
  expect(connector.labelXYWH).not.toEqual(one[`${id} label`]);
  expect(sizes()).toEqual(one);
  await drop();
  const two = sizes();
  expect(two[`${id} label`][1]).toBeGreaterThan(one[`${id} label`][1] + 100);
  expect(doc.history.undoManager.undoStack).toHaveLength(2);
  for (let round = 0; round < 2; round++) {
    doc.undo();
    await wait(50);
    expectSizes(one, 'undo');
    doc.undo();
    await wait(50);
    doc.redo();
    await wait(50);
    expectSizes(one, 'redo');
    doc.redo();
    await wait(50);
    expectSizes(two, 'redo');
  }
});

test('the label of a line that the user has dragged is kept', async () => {
  const id = surface.addElement({
    type: 'connector',
    mode: ConnectorMode.Straight,
    source: { position: [0, 0] },
    target: { position: [400, 0] },
  });
  const connector = surface.getElementById(id) as ConnectorElementModel;
  await wait(100);
  await openText(() => mountConnectorLabelEditor(connector, edgeless));
  await type('Hello');
  await leave();
  const label = () => connector.yMap.get('labelXYWH') as number[];
  const before = label();
  const { selection } = editor.std.get(GfxControllerIdentifier);
  selection.set({ elements: [id], editing: false });
  await (
    await drag([50, 0], [50, 200])
  )();
  expect(connector.source.position![1]).toBeGreaterThan(100);
  expect(label()[1] - before[1]).toBeCloseTo(connector.source.position![1], 0);
  await openText(() => mountConnectorLabelEditor(connector, edgeless));
  await type(' and more');
  await leave();
  expect(label()[2]).toBeGreaterThan(before[2]);
});

test('the height goes with its step while a plugin writes elsewhere', async () => {
  const { id, open } = canvasTexts.shape(surface, edgeless);
  const other = surface.addElement({ type: 'shape', xywh: '[300,0,50,50]' });
  await wait(100);
  doc.resetHistory();
  const { yMap } = surface.getElementById(other)!;
  const origin = { plugin: true };
  let count = 0;
  const write = (transaction: Y.Transaction) => {
    if (transaction.origin === origin) return;
    doc.spaceDoc.transact(() => yMap.set('count', ++count), origin);
  };
  doc.spaceDoc.on('afterTransaction', write);
  const xywh = () => surface.getElementById(id)!.xywh;
  const before = xywh();
  await openText(open);
  await type('words that go on for a while and need more place than before');
  await leave();
  const after = xywh();
  expect(after).not.toBe(before);
  for (let round = 0; round < 2; round++) {
    doc.undo();
    await wait(50);
    expect(xywh()).toBe(before);
    doc.redo();
    await wait(50);
    expect(xywh()).toBe(after);
  }
  doc.spaceDoc.off('afterTransaction', write);
});

const moves = {
  setViewport(viewport: Viewport) {
    viewport.setViewport(0.8, [100, 100]);
  },
  'the wheel'() {
    editor.host!.dispatchEvent(
      new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true })
    );
  },
};
test.each(Object.keys(moves) as (keyof typeof moves)[])(
  'a mind map is stored after %s moves the view and its node closes at once',
  async kind => {
    const { open } = more['node of a mind map'](surface, edgeless);
    const other = surface.addElement({ type: 'shape', xywh: '[0,300,50,50]' });
    await wait(100);
    const nodes = surface
      .getElementsByType('shape')
      .filter(({ id }) => id !== other);
    const expectStored = () => {
      for (const { id, xywh, yMap } of nodes) {
        const element = surface.getElementById(id)!;
        expect(element.isStashed('xywh')).toBe(false);
        expect(yMap.get('xywh')).toBe(xywh);
      }
    };
    await openText(open);
    await type(' some words');
    await wait(400);
    const { selection, viewport } = editor.std.get(GfxControllerIdentifier);
    const { centerX, centerY } = viewport;
    moves[kind](viewport);
    expect([viewport.centerX, viewport.centerY]).not.toEqual([
      centerX,
      centerY,
    ]);
    if (kind === 'the wheel') find()!.inlineEditor!.rootElement!.blur();
    selection.set({ elements: [other], editing: false });
    await wait(400);
    expect(find()).toBeNull();
    expectStored();
    expect(selection.editing).toBe(false);
    expect(selection.has(other)).toBe(true);
    const before = sizes();
    await openText(open);
    await type(' that go on and on');
    await leave();
    await wait(400);
    expectStored();
    expect(sizes()).not.toEqual(before);
  }
);

test.each(Object.keys(canvasTexts) as (keyof typeof canvasTexts)[])(
  'the page has the keys when a program leaves a %s for something else',
  async kind => {
    const { open } = canvasTexts[kind](surface, edgeless);
    const other = surface.addElement({ type: 'shape', xywh: '[0,0,50,50]' });
    await wait(100);
    doc.resetHistory();
    await openText(open);
    await type('text');
    const { selection } = editor.std.get(GfxControllerIdentifier);
    selection.set({ elements: [other], editing: false });
    await wait(100);
    expect(find()).toBeNull();
    expect(editor.host!.contains(document.activeElement)).toBe(true);
    expect(editor.std.selection.find(TextSelection)).toBeUndefined();
    expect(selection.has(other)).toBe(true);
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(doc.canUndo).toBe(false);
  }
);
