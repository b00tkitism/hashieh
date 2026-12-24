import { mountConnectorLabelEditor } from '@blocksuite/affine-gfx-connector';
import { mountShapeTextEditor } from '@blocksuite/affine-gfx-shape';
import {
  type ConnectorElementModel,
  type EdgelessTextBlockModel,
  type FrameBlockModel,
  LayoutType,
  type MindmapElementModel,
  MindmapStyle,
  type NoteBlockModel,
  type ShapeElementModel,
} from '@blocksuite/affine-model';
import type { RichText } from '@blocksuite/affine-rich-text';
import type { BlockComponent } from '@blocksuite/std';
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';

import { drag, wait } from '../utils/common.js';
import { addNote, getSurface } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

type Surface = ReturnType<typeof getSurface>['model'];
type Step = () => unknown;

let edgeless: BlockComponent;
let surface: Surface;

beforeEach(async () => {
  const cleanup = await setupEditor('edgeless');
  edgeless = editor.std.view.getBlock(doc.root!.id)!;
  surface = getSurface(doc, editor).model;
  return cleanup;
});

const long = 'words that go on for a while and need more place than before ';

const element = <T>(id: string) => surface.getElementById(id) as T;
const shape = (xywh: string, text?: string) =>
  surface.addElement({
    type: 'shape',
    xywh,
    ...(text ? { text: new Y.Text(text) } : {}),
  });
const move = (id: string, xywh: string) => () =>
  surface.updateElement(id, { xywh });

/** Types in the text that `open` starts to edit, and leaves it. */
const type = (open: () => void, keys: string) => async () => {
  open();
  const find = () =>
    edgeless.querySelector<RichText>(
      '[data-range-sync-exclude="true"] rich-text'
    );
  await vi.waitFor(() =>
    expect(find()?.inlineEditor?.getInlineRange()).toBeTruthy()
  );
  find()!.inlineEditor!.focusEnd();
  await wait(50);
  await userEvent.keyboard(keys);
  await wait(50);
  find()?.inlineEditor?.rootElement?.blur();
};

/** Drags what is selected, at the middle of `of`, and waits for what follows. */
const dragElement =
  (of: () => string, by: { x: number; y: number }, select = of) =>
  async () => {
    const gfx = editor.std.get(GfxControllerIdentifier);
    gfx.selection.set({ elements: [select()], editing: false });
    await wait(50);
    const { x, y, w, h } = surface.getElementById(of())!.elementBound;
    const [left, top] = gfx.viewport.toViewCoord(x + w / 2, y + h / 2);
    drag(
      editor.host!,
      { x: left, y: top },
      { x: left + by.x, y: top + by.y },
      10
    );
  };

const mindmap = () =>
  element<MindmapElementModel>(
    surface.addElement({
      type: 'mindmap',
      children: {
        text: 'root',
        children: [
          { text: 'one', children: [{ text: 'leaf' }] },
          { text: 'two' },
        ],
      },
    })
  );

/** Changes from which something else follows, and that is what is checked. */
const cases: Record<
  string,
  () => { before?: Step; steps: Step[]; read: () => unknown }
> = {
  'the height of a shape'() {
    const id = shape('[0,0,100,100]', 'note');
    const open = () =>
      mountShapeTextEditor(element<ShapeElementModel>(id), edgeless);
    return {
      steps: [type(open, long), type(open, long)],
      read: () => element<ShapeElementModel>(id).h,
    };
  },
  'the place and size of a label'() {
    const id = surface.addElement({
      type: 'connector',
      source: { id: shape('[0,0,50,50]') },
      target: { id: shape('[300,0,50,50]') },
    });
    const connector = () => element<ConnectorElementModel>(id);
    const open = () => mountConnectorLabelEditor(connector(), edgeless);
    const { source, target } = connector();
    return {
      before: type(open, 'label'),
      steps: [
        type(open, ' more'),
        move(target.id!, '[300,400,50,50]'),
        move(source.id!, '[0,300,50,50]'),
        type(open, ` ${long}`),
      ],
      read: () => connector().labelXYWH,
    };
  },
  'the height of a note'() {
    const id = addNote(doc, { xywh: '[0,0,200,95]' });
    const note = () => doc.getModelById(id) as NoteBlockModel;
    const line = () => note().children[0].text!;
    return {
      steps: [
        () => line().insert(long.repeat(4), 0),
        () => doc.addBlock('affine:paragraph', { text: new Text(long) }, id),
        () => line().insert(long.repeat(4), 0),
      ],
      read: () => note().xywh,
    };
  },
  'the size of an edgeless text'() {
    const id = doc.addBlock(
      'affine:edgeless-text',
      { xywh: '[0,0,50,50]' },
      surface.id
    );
    const line = doc.addBlock('affine:paragraph', { text: new Text('a') }, id);
    const block = () => doc.getModelById(id) as EdgelessTextBlockModel;
    return {
      steps: [
        () => doc.getModelById(line)!.text!.insert(long.repeat(2), 0),
        () => {
          const text = doc.getModelById(line)!.text!;
          text.format(0, 5, { bold: true, italic: true });
        },
        // What is bold and italic by itself follows from the whole block.
        () => doc.updateBlock(block(), { fontWeight: '600' }),
        () => doc.updateBlock(block(), { fontStyle: 'italic' }),
      ],
      read: () => [block().xywh, doc.getModelById(line)!.text!.toDelta()],
    };
  },
  'a group that gets empty'() {
    const child = shape('[0,0,50,50]');
    const id = surface.addElement({
      type: 'group',
      title: new Y.Text('group'),
      children: { [child]: true },
    });
    const outer = surface.addElement({
      type: 'group',
      title: new Y.Text('outer'),
      children: { [id]: true },
    });
    return {
      steps: [
        move(child, '[10,10,50,50]'),
        () => surface.deleteElement(child),
        () => shape('[0,0,9,9]'),
      ],
      read: () => [child, id, outer].map(id => surface.hasElementById(id)),
    };
  },
  'the frame around a new shape'() {
    const id = doc.addBlock(
      'affine:frame',
      { xywh: '[0,0,500,500]', title: new Text() },
      surface.id
    );
    return {
      steps: [
        () => shape('[10,10,50,50]'),
        () => surface.addElement({ type: 'text', xywh: '[90,90,20,20]' }),
        () => shape('[600,10,50,50]'),
      ],
      read: () => (doc.getModelById(id) as FrameBlockModel).childIds.length,
    };
  },
  'the numbers of a list'() {
    const note = addNote(doc);
    const add = (order: number | null) =>
      doc.addBlock(
        'affine:list',
        { type: 'numbered', text: new Text('item'), order },
        note
      );
    const items = [add(1), add(2), add(3)];
    return {
      steps: [
        () => add(null),
        () => doc.updateBlock(items[1], { type: 'bulleted' }),
        () => doc.updateBlock(items[1], { type: 'numbered' }),
      ],
      read: () =>
        doc
          .getModelById(note)!
          .children.map(({ props }) => (props as { order?: number }).order),
    };
  },
  'the places of the nodes in a mind map'() {
    const { id } = mindmap();
    const map = () => element<MindmapElementModel>(id);
    const node = (index: number) => map().tree.children[index];
    const open = () =>
      mountShapeTextEditor(node(0).element as ShapeElementModel, edgeless);
    return {
      steps: [
        type(open, long),
        () =>
          map().addNode(map().tree.id, undefined, 'after', { text: 'three' }),
        () => map().toggleCollapse(node(0), { layout: true }),
        () => {
          map().layoutType = LayoutType.LEFT;
          map().layout();
        },
        () => {
          map().style = MindmapStyle.FOUR;
        },
        () => surface.deleteElement(node(1).id),
        type(open, long),
      ],
      read: () => map().childElements.map(({ xywh }) => xywh),
    };
  },
  'a mind map that is dragged'() {
    const { id } = mindmap();
    const map = () => element<MindmapElementModel>(id);
    const node = (index: number) => map().tree.children[index].id;
    return {
      steps: [
        dragElement(() => map().tree.id, { x: 60, y: 120 }),
        dragElement(
          () => map().tree.id,
          { x: -40, y: 50 },
          () => id
        ),
        // Below the other one, and out of the mind map.
        dragElement(() => node(0), { x: 0, y: 200 }),
        dragElement(() => node(0), { x: 100, y: 320 }),
      ],
      read: () =>
        (surface.getElementsByType('mindmap') as MindmapElementModel[]).map(
          ({ childElements }) => childElements.map(({ xywh }) => xywh)
        ),
    };
  },
  'the end of a mind map'() {
    const { id, tree } = mindmap();
    return {
      steps: [
        () => surface.deleteElement(tree.children[0].id),
        () => surface.deleteElement(tree.id),
      ],
      read: () => surface.hasElementById(id),
    };
  },
};

test.each(Object.keys(cases))(
  'Undo and Redo keep each other and take along: %s',
  async name => {
    const { before, steps, read } = cases[name]();
    await before?.();
    // Longer than what still counts as one step for the history.
    const settle = () => wait(600);
    // Undo and Redo end a step, so that a later write would show at once.
    const follow = () => wait(200);
    await settle();
    doc.resetHistory();
    const { undoStack, redoStack } = doc.history.undoManager;
    expect([undoStack.length, redoStack.length]).toEqual([0, 0]);
    const now = () => ({
      derived: read(),
      note: doc.spaceDoc.getMap('blocks').toJSON(),
    });
    const states = [now()];
    for (const [index, step] of steps.entries()) {
      doc.captureSync();
      await step();
      await settle();
      states.push(now());
      expect(doc.history.undoManager.undoStack, `step ${index}`).toHaveLength(
        index + 1
      );
    }
    expect(new Set(states.map(({ derived }) => JSON.stringify(derived))).size)
      // Something follows from it at all.
      .toBeGreaterThan(1);
    for (let round = 0; round < 2; round++) {
      for (const [index, state] of states.entries()) {
        const { undoManager } = doc.history;
        const left = states.length - 1 - index;
        expect(now(), `Undo ${index}`).toEqual(states[left]);
        expect(state).toBeTruthy();
        expect(undoManager.undoStack).toHaveLength(left);
        expect(undoManager.redoStack).toHaveLength(index);
        if (left) doc.undo();
        await follow();
      }
      for (const [index, state] of states.entries()) {
        expect(now(), `Redo ${index}`).toEqual(state);
        if (index < steps.length) doc.redo();
        await follow();
      }
    }
    await settle();
    expect(now()).toEqual(states.at(-1));
    expect(doc.history.undoManager.undoStack).toHaveLength(steps.length);
  },
  60_000
);

test('a size that follows from another person is no step, and Redo stays', async () => {
  const id = addNote(doc, { xywh: '[0,0,200,95]' });
  const note = () => doc.getModelById(id) as NoteBlockModel;
  await wait(100);
  doc.resetHistory();
  doc.addBlock('affine:paragraph', { text: new Text('mine') }, id);
  await wait(100);
  doc.undo();
  await wait(100);
  const before = note().xywh;
  const other = new Y.Doc();
  Y.applyUpdate(other, Y.encodeStateAsUpdate(doc.spaceDoc));
  const text = (
    other.getMap('blocks').get(note().children[0].id) as Y.Map<Y.Text>
  ).get('prop:text');
  text!.insert(0, long.repeat(9));
  Y.applyUpdate(doc.spaceDoc, Y.encodeStateAsUpdate(other));
  await wait(100);
  const after = note().xywh;
  expect(after).not.toBe(before);
  expect([doc.canUndo, doc.canRedo]).toEqual([false, true]);
  doc.redo();
  expect(note().children).toHaveLength(2);
});
