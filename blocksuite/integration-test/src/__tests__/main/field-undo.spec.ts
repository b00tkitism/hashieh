import {
  DatabaseBlockDataSource,
  EditorHostKey,
} from '@blocksuite/affine-block-database';
import { insertTableBlockCommand } from '@blocksuite/affine-block-table';
import { mountConnectorLabelEditor } from '@blocksuite/affine-gfx-connector';
import { mountGroupTitleEditor } from '@blocksuite/affine-gfx-group';
import { mountShapeTextEditor } from '@blocksuite/affine-gfx-shape';
import { mountTextElementEditor } from '@blocksuite/affine-gfx-text';
import type {
  ConnectorElementModel,
  DatabaseBlockModel,
  FrameBlockModel,
  GroupElementModel,
  ShapeElementModel,
  TextElementModel,
} from '@blocksuite/affine-model';
import type { RichText } from '@blocksuite/affine-rich-text';
import { mountFrameTitleEditor } from '@blocksuite/affine-widget-frame-title';
import { type BlockComponent, TextSelection } from '@blocksuite/std';
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';

import type { TableBlockComponent } from '../../../../affine/blocks/table/src/table-block.js';
import type { TableCell } from '../../../../affine/blocks/table/src/table-cell.js';
import type { FrameCardTitleEditor } from '../../../../affine/fragments/frame-panel/src/card/frame-card-title-editor.js';
import { wait } from '../utils/common.js';
import { addNote, getSurface } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

async function press(keys: string) {
  await userEvent.keyboard(keys);
  await wait(50);
}

const undo = () => press('{Control>}z{/Control}');
const redo = () => press('{Control>}{Shift>}Z{/Shift}{/Control}');

const caret = (field: RichText) => field.inlineEditor?.getInlineRange()?.index;

/** Waits until the field that `find` gives has the focus. */
async function enter(find: () => RichText | null | undefined) {
  await vi.waitFor(() => expect(find()?.inlineEditor).toBeTruthy());
  const field = find()!;
  field.inlineEditor!.focusEnd();
  await vi.waitFor(() => expect(caret(field)).toBeDefined());
  return field;
}

describe('Undo in the cells of a table', () => {
  let table: TableBlockComponent;
  let line: string;

  beforeEach(async () => {
    const cleanup = await setupEditor('page');
    const note = doc.getModelById(addNote(doc))!;
    line = note.children[0].id;
    const [, { insertedTableBlockId }] = editor.std.command.exec(
      insertTableBlockCommand,
      { selectedModels: [note.children[0]], place: 'after' }
    );
    await wait();
    table = editor.std.view.getBlock(
      insertedTableBlockId!
    ) as TableBlockComponent;
    doc.resetHistory();
    return cleanup;
  });

  const cell = (index: number) => () =>
    table.querySelectorAll<RichText>('affine-table-cell rich-text')[index];
  const texts = () =>
    [0, 1].map(index => cell(index)().inlineEditor!.yTextString);

  test('goes on outside of them, with one history', async () => {
    const field = await enter(cell(0));
    await press('Hello');
    doc.captureSync();
    await press('{Backspace}{Backspace}{Backspace}{Backspace}');
    expect(texts()[0]).toBe('H');
    await undo();
    expect([texts()[0], caret(field)]).toEqual(['Hello', 5]);
    await redo();
    expect([texts()[0], caret(field)]).toEqual(['H', 1]);
    doc.undo();
    expect(texts()[0]).toBe('Hello');
    doc.undo();
    expect(texts()[0]).toBe('');
    doc.redo();
    doc.redo();
    expect(texts()[0]).toBe('H');
    expect(doc.canRedo).toBe(false);
  });

  test('goes on in the rest of the note, and the caret goes along', async () => {
    const paragraph = () => doc.getModelById(line)!.text!.toString();
    const carets = () => [0, 1].map(index => caret(cell(index)()));
    await enter(cell(0));
    await press('one');
    await enter(cell(1));
    await press('two');
    await userEvent.click(editor.std.view.getBlock(line)!);
    await press('line');
    // The first click selects the cell.
    await userEvent.click(cell(1)());
    await userEvent.click(cell(1)());
    await wait(50);
    await undo();
    expect([...texts(), paragraph()]).toEqual(['one', 'two', '']);
    expect(editor.std.selection.find(TextSelection)?.from).toMatchObject({
      blockId: line,
      index: 0,
    });
    await redo();
    await press('!');
    expect([...texts(), paragraph()]).toEqual(['one', 'two!', 'line']);
    await undo();

    await userEvent.click(editor.std.view.getBlock(line)!);
    await undo();
    await undo();
    expect([texts(), carets()]).toEqual([
      ['one', ''],
      [undefined, 0],
    ]);
    await undo();
    expect([texts(), carets()]).toEqual([
      ['', ''],
      [0, undefined],
    ]);
    await redo();
    expect(carets()).toEqual([3, undefined]);
    await redo();
    expect(texts()).toEqual(['one', 'two']);
    expect(carets()).toEqual([undefined, 3]);
    await press('!');
    expect(texts()).toEqual(['one', 'two!']);
  });

  test('has the keys of the page', async () => {
    const field = await enter(cell(0));
    await press('one');
    await undo();
    await press('{Control>}y{/Control}');
    expect([texts()[0], caret(field)]).toEqual(['one', 3]);
    await press('X');
    expect(texts()[0]).toBe('oneX');
  });

  test('leaves a cell that goes away, and goes on', async () => {
    await enter(cell(0));
    await press('one');
    doc.captureSync();
    const cells = () => [
      ...table.querySelectorAll<TableCell>('affine-table-cell'),
    ];
    const rows = cells().map(({ row }) => row!.rowId);
    table.dataManager.addRow(0);
    doc.captureSync();
    const field = await enter(() =>
      cells()
        .find(({ row }) => !rows.includes(row!.rowId))
        ?.querySelector<RichText>('rich-text')
    );
    await press('new');
    await undo();
    expect([field.inlineEditor!.yTextString, caret(field)]).toEqual(['', 0]);
    await undo();
    expect(cells().map(({ row }) => row!.rowId)).toEqual(rows);
    expect(field.isConnected).toBe(false);
    expect(editor.host!.contains(document.activeElement)).toBe(true);
    await undo();
    expect(texts()[0]).toBe('');
    await redo();
    await redo();
    await redo();
    expect(doc.canRedo).toBe(false);
  });

  test('leaves a read-only cell alone', async () => {
    const field = await enter(cell(0));
    await press('text');
    doc.readonly = true;
    await wait();
    field.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true })
    );
    expect(texts()[0]).toBe('text');
    doc.readonly = false;
  });
});

test('Undo in the cells of a database goes on in the rest of the note', async () => {
  const cleanup = await setupEditor('page');
  const note = addNote(doc);
  const id = doc.addBlock('affine:database', {}, note);
  const source = new DatabaseBlockDataSource(
    doc.getModelById(id) as DatabaseBlockModel,
    source => source.serviceSet(EditorHostKey, editor.host!)
  );
  source.viewManager.viewAdd('table');
  const numbers = source.propertyAdd('end', { type: 'number' })!;
  const rows = [0, 1].map(() => source.rowAdd('end'));
  await wait();
  doc.resetHistory();
  const fields = () =>
    editor.std.view
      .getBlock(id)!
      .querySelectorAll<RichText>('data-view-header-area-text rich-text');
  const edit = async (index: number) => {
    await vi.waitFor(() => expect(fields()).toHaveLength(2));
    // The first click selects the cell, the second one starts to edit it.
    for (let i = 0; i < 2; i++) {
      await userEvent.click(fields()[index]);
      await wait(100);
    }
    await vi.waitFor(() => expect(fields()[index].readonly).toBe(false));
    return enter(() => fields()[index]);
  };
  const texts = () => rows.map(row => doc.getModelById(row)!.text!.toString());

  source.cellValueChange(rows[0], numbers, 1);
  doc.captureSync();
  await edit(0);
  await press('one');
  await edit(1);
  await press('two');
  await edit(0);
  await undo();
  expect(texts()).toEqual(['one', '']);
  // The caret goes where something changes.
  await vi.waitFor(() => expect(caret(fields()[1])).toBe(0));
  await undo();
  await undo();
  expect(texts()).toEqual(['', '']);
  expect(source.cellValueGet(rows[0], numbers) ?? null).toBeNull();
  await redo();
  expect(source.cellValueGet(rows[0], numbers)).toBe(1);
  await redo();
  await redo();
  expect(texts()).toEqual(['one', 'two']);
  await press('!');
  expect(texts()).toEqual(['one!', 'two']);
  await cleanup();
});

type Surface = ReturnType<typeof getSurface>['model'];

/** A text on the canvas: its element, and how it is read and edited. */
const canvasTexts = {
  shape(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({ type: 'shape', xywh: '[0,0,100,100]' });
    const shape = surface.getElementById(id) as ShapeElementModel;
    return {
      id,
      read: () => shape.text?.toString() ?? '',
      open: () => mountShapeTextEditor(shape, edgeless),
    };
  },
  frame(surface: Surface, edgeless: BlockComponent) {
    const id = doc.addBlock(
      'affine:frame',
      { xywh: '[0,0,200,200]', title: new Text() },
      surface.id
    );
    const frame = doc.getModelById(id) as FrameBlockModel;
    return {
      id,
      read: () => frame.props.title.toString(),
      open: () => mountFrameTitleEditor(frame, edgeless),
    };
  },
  group(surface: Surface, edgeless: BlockComponent) {
    const child = surface.addElement({ type: 'shape', xywh: '[0,0,50,50]' });
    const id = surface.addElement({
      type: 'group',
      title: new Y.Text(),
      children: { [child]: true },
    });
    const group = surface.getElementById(id) as GroupElementModel;
    return {
      id,
      read: () => group.title.toString(),
      open: () => mountGroupTitleEditor(group, edgeless),
    };
  },
  connector(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({
      type: 'connector',
      source: { position: [0, 0] },
      target: { position: [300, 200] },
    });
    const connector = surface.getElementById(id) as ConnectorElementModel;
    return {
      id,
      read: () => connector.text?.toString() ?? '',
      open: () => mountConnectorLabelEditor(connector, edgeless),
    };
  },
  text(surface: Surface, edgeless: BlockComponent) {
    const id = surface.addElement({
      type: 'text',
      xywh: '[0,0,32,32]',
      text: new Y.Text(),
    });
    const text = surface.getElementById(id) as TextElementModel;
    return {
      id,
      read: () => text.text.toString(),
      open: () => mountTextElementEditor(text, edgeless),
    };
  },
};

describe('Undo in the texts of the canvas', () => {
  let edgeless: BlockComponent;
  let surface: Surface;

  beforeEach(async () => {
    const cleanup = await setupEditor('edgeless');
    edgeless = editor.std.view.getBlock(doc.root!.id)!;
    surface = getSurface(doc, editor).model;
    return cleanup;
  });

  const find = () =>
    edgeless.querySelector<RichText>(
      '[data-range-sync-exclude="true"] rich-text'
    );

  test.each(['shape', 'frame', 'group', 'connector', 'text'] as const)(
    'of a %s keeps Redo and the note as it was',
    async kind => {
      const { id, read, open } = canvasTexts[kind](surface, edgeless);
      await wait();
      doc.captureSync();
      const other = surface.addElement({ type: 'shape', xywh: '[0,0,9,9]' });
      doc.captureSync();
      open();
      const field = await enter(find);
      await press('ab');
      const data = () => doc.spaceDoc.getMap('blocks').toJSON();
      const states = [data()];
      const step = async (keys: string) => {
        doc.captureSync();
        await press(keys);
        await wait(100);
        states.push(data());
      };
      await step('Hello that goes on for a while and makes the text grow');
      await step(' and even more');
      await step('{Backspace}{Backspace}{Backspace}{Backspace}');
      for (const count of [1, 3]) {
        for (let i = 0; i < count; i++) {
          await undo();
          expect(data()).toEqual(states[2 - i]);
        }
        expect(field.isConnected).toBe(true);
        for (let i = 0; i < count; i++) {
          await redo();
          expect(data()).toEqual(states[4 - count + i]);
        }
      }
      expect(doc.canRedo).toBe(false);

      // Out of the text, and back.
      for (let i = 0; i < 4; i++) await undo();
      expect(read()).toBe('');
      await undo();
      expect(surface.getElementById(other)).toBeNull();
      expect(find()).toBeNull();
      expect(editor.host!.contains(document.activeElement)).toBe(true);
      for (let i = 0; i < 5; i++) await redo();
      expect(data()).toEqual(states[3]);
      expect(doc.canRedo).toBe(false);

      // The text goes away while it is edited.
      open();
      await enter(find);
      for (let i = 0; i < 6; i++) await undo();
      expect([surface.getElementById(id), doc.getModelById(id)]).toEqual([
        null,
        null,
      ]);
      expect(find()).toBeNull();
      for (let i = 0; i < 6; i++) await redo();
      expect(data()).toEqual(states[3]);
    }
  );

  test.each(['shape', 'connector', 'text'] as const)(
    'to an empty %s keeps Redo when the user leaves',
    async kind => {
      const { read, open } = canvasTexts[kind](surface, edgeless);
      await wait();
      doc.captureSync();
      open();
      await enter(find);
      await press('Hello');
      await undo();
      expect(read()).toBe('');
      find()!.inlineEditor!.rootElement!.blur();
      await wait(50);
      expect(find()).toBeNull();
      expect(doc.canRedo).toBe(true);
      doc.redo();
      await wait(50);
      const all = JSON.stringify(doc.spaceDoc.getMap('blocks').toJSON());
      expect(all).toContain('Hello');
      expect(editor.std.get(GfxControllerIdentifier).selection.editing).toBe(
        false
      );
    }
  );
});

test('a text that is opened between Undo and Redo is in the way of neither', async () => {
  const cleanup = await setupEditor('edgeless');
  const edgeless = editor.std.view.getBlock(doc.root!.id)!;
  const surface = getSurface(doc, editor).model;
  const { read, open, id } = canvasTexts.shape(surface, edgeless);
  const shape = surface.getElementById(id) as ShapeElementModel;
  const find = () =>
    edgeless.querySelector<RichText>('edgeless-shape-text-editor rich-text');
  const type = async (keys: string) => {
    open();
    await enter(find);
    if (keys) await press(keys);
  };
  const leave = async () => {
    find()?.inlineEditor?.rootElement?.blur();
    await wait(50);
  };
  await wait();
  doc.resetHistory();
  surface.updateElement(id, { xywh: '[7,7,100,100]' });
  doc.captureSync();
  await type('one');
  await leave();
  doc.undo();
  doc.undo();
  // Only a look.
  await type('');
  await leave();
  expect(shape.text).toBeUndefined();
  await type('');
  await press('{Control>}y{/Control}');
  expect(shape.xywh).toBe('[7,7,100,100]');
  doc.redo();
  expect(read()).toBe('one');

  // Out of the text, and the empty text is left before the next Undo.
  doc.captureSync();
  await type('{Backspace}{Backspace}{Backspace}');
  doc.captureSync();
  await press('two');
  await undo();
  expect(read()).toBe('');
  await leave();
  doc.undo();
  expect(read()).toBe('one');
  doc.redo();
  doc.redo();
  expect(read()).toBe('two');
  await cleanup();
});

test('Undo brings back what was taken out of a frame', async () => {
  const cleanup = await setupEditor('edgeless');
  const surface = getSurface(doc, editor);
  const shapes = [0, 1].map(() =>
    surface.model.getElementById(
      surface.model.addElement({ type: 'shape', xywh: '[0,0,50,50]' })
    )!
  );
  const frame = doc.getModelById(
    doc.addBlock('affine:frame', { xywh: '[0,0,200,200]' }, surface.model.id)
  ) as FrameBlockModel;
  frame.addChildren(shapes);
  doc.resetHistory();
  const step = (fn: () => void) => {
    doc.captureSync();
    fn();
    doc.captureSync();
  };
  // oxlint-disable-next-line unicorn/prefer-dom-node-remove
  step(() => frame.removeChild(shapes[0]));
  step(() => frame.addChild(shapes[0]));
  doc.undo();
  step(() =>
    surface.model.updateElement(shapes[1].id, { xywh: '[9,9,50,50]' })
  );
  doc.undo();
  doc.undo();
  expect(frame.hasChild(shapes[0])).toBe(true);
  expect(doc.canUndo).toBe(false);
  await cleanup();
});

test('the title in the list of frames has the history of the note', async () => {
  const cleanup = await setupEditor('edgeless');
  const id = doc.addBlock(
    'affine:frame',
    { xywh: '[0,0,200,200]', title: new Text('frame') },
    getSurface(doc, editor).model.id
  );
  const frame = doc.getModelById(id) as FrameBlockModel;
  await wait();
  doc.resetHistory();
  doc.updateBlock(frame, { xywh: '[9,9,200,200]' });
  const title = document.createElement('div');
  const card = document.createElement(
    'affine-frame-card-title-editor'
  ) as FrameCardTitleEditor;
  Object.assign(card, {
    frameModel: frame,
    left: 0,
    maxWidth: 200,
    titleContentElement: title,
  });
  document.body.append(title, card);
  await enter(() => card.richText);
  await press(' one');
  await undo();
  expect(frame.props.title.toString()).toBe('frame');
  await press('{Control>}y{/Control}');
  expect(frame.props.title.toString()).toBe('frame one');
  await undo();
  await undo();
  expect(frame.xywh).toBe('[0,0,200,200]');
  await redo();
  await redo();
  expect([frame.xywh, frame.props.title.toString()]).toEqual([
    '[9,9,200,200]',
    'frame one',
  ]);
  // It closes when it loses the focus.
  card.richText.inlineEditor!.rootElement!.blur();
  expect(card.isConnected).toBe(false);
  title.remove();
  await cleanup();
});
