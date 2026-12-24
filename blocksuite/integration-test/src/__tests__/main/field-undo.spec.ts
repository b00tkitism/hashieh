import {
  DatabaseBlockDataSource,
  EditorHostKey,
} from '@blocksuite/affine-block-database';
import { insertTableBlockCommand } from '@blocksuite/affine-block-table';
import { mountShapeTextEditor } from '@blocksuite/affine-gfx-shape';
import type {
  DatabaseBlockModel,
  FrameBlockModel,
} from '@blocksuite/affine-model';
import type { RichText } from '@blocksuite/affine-rich-text';
import { mountFrameTitleEditor } from '@blocksuite/affine-widget-frame-title';
import type { BlockComponent } from '@blocksuite/std';
import type { GfxModel } from '@blocksuite/std/gfx';
import { Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import type { TableBlockComponent } from '../../../../affine/blocks/table/src/table-block.js';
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

  test('does not touch the rest of the note', async () => {
    await enter(cell(0));
    await press('one');
    await enter(cell(1));
    await press('two');
    doc.captureSync();
    doc.getModelById(line)!.text!.insert('line', 0);
    doc.captureSync();
    await undo();
    expect(texts()).toEqual(['one', 'two']);
    expect(doc.getModelById(line)!.text!.toString()).toBe('line');
    doc.undo();

    // The caret goes where something changes.
    await enter(cell(0));
    const carets = () => [0, 1].map(index => caret(cell(index)()));
    await undo();
    expect(texts()).toEqual(['one', '']);
    expect(carets()).toEqual([undefined, 0]);
    await undo();
    await undo();
    expect(texts()).toEqual(['', '']);
    expect(carets()).toEqual([0, undefined]);
    await redo();
    expect(carets()).toEqual([3, undefined]);
    await redo();
    expect(texts()).toEqual(['one', 'two']);
    expect(carets()).toEqual([undefined, 3]);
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

test('Undo in the cells of a database keeps the user in the cell', async () => {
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
  const field = await edit(0);
  await undo();
  expect(texts()).toEqual(['one', '']);
  expect(caret(field)).toBe(3);
  await undo();
  // A number does not change below the user.
  await undo();
  expect(texts()).toEqual(['', '']);
  expect(source.cellValueGet(rows[0], numbers)).toBe(1);
  await redo();
  await redo();
  expect(texts()).toEqual(['one', 'two']);
  await press('!');
  expect(texts()).toEqual(['one!', 'two']);
  await cleanup();
});

describe('Undo in the texts of the canvas', () => {
  let edgeless: BlockComponent;

  beforeEach(async () => {
    const cleanup = await setupEditor('edgeless');
    edgeless = editor.std.view.getBlock(doc.root!.id)!;
    return cleanup;
  });

  test.each(['shape', 'frame'] as const)(
    'goes on outside of a %s, which stays',
    async kind => {
      const surface = getSurface(doc, editor);
      let read: () => string | undefined;
      let tag: string;
      if (kind === 'shape') {
        const id = surface.model.addElement({
          type: 'shape',
          xywh: '[0,0,200,200]',
        });
        const shape = surface.model.getElementById(id)! as GfxModel & {
          text?: { toString(): string };
        };
        tag = 'edgeless-shape-text-editor';
        read = () => shape.text?.toString() ?? '';
        doc.resetHistory();
        mountShapeTextEditor(shape, edgeless);
      } else {
        const id = doc.addBlock(
          'affine:frame',
          { xywh: '[0,0,200,200]', title: new Text() },
          surface.model.id
        );
        const frame = doc.getModelById(id) as FrameBlockModel;
        tag = 'edgeless-frame-title-editor';
        read = () => frame.props.title.toString();
        await wait();
        doc.resetHistory();
        mountFrameTitleEditor(frame, edgeless);
      }
      const field = await enter(() =>
        edgeless.querySelector<RichText>(`${tag} rich-text`)
      );
      await press('Hello');
      doc.captureSync();
      await press('{Backspace}{Backspace}{Backspace}{Backspace}');
      await undo();
      expect([read(), caret(field)]).toEqual(['Hello', 5]);
      await redo();
      expect([read(), caret(field)]).toEqual(['H', 1]);
      await undo();
      await undo();
      // Not further than the text.
      await undo();
      await undo();
      expect(read()).toBe('');
      expect(field.isConnected).toBe(true);
      await redo();
      await redo();
      expect(read()).toBe('H');
      doc.undo();
      expect(read()).toBe('Hello');
      doc.undo();
      expect(read()).toBe('');
    }
  );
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
