import {
  DatabaseBlockDataSource,
  EditorHostKey,
} from '@blocksuite/affine-block-database';
import type { DatabaseBlockModel } from '@blocksuite/affine-model';
import type { RichText } from '@blocksuite/affine-rich-text';
import { FeatureFlagService } from '@blocksuite/affine-shared/services';
import { Text } from '@blocksuite/store';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';

import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

const press = async (keys: string) => {
  await userEvent.keyboard(keys);
  await wait(100);
};
const undo = () => press('{Control>}z{/Control}');
const redo = () => press('{Control>}{Shift>}Z{/Shift}{/Control}');

let id: string;
let row: string;
let column: string;
let source: DatabaseBlockDataSource;

beforeEach(async () => {
  const cleanup = await setupEditor('page');
  id = doc.addBlock('affine:database', {}, addNote(doc));
  source = new DatabaseBlockDataSource(
    doc.getModelById(id) as DatabaseBlockModel,
    source => source.serviceSet(EditorHostKey, editor.host!)
  );
  return cleanup;
});
afterEach(() => document.querySelector('center-peek')?.parentElement?.remove());

const views = {
  table: 'dv-table-view-ui',
  'virtual table': 'dv-table-view-ui-virtual',
  kanban: 'dv-kanban-view-ui',
};

async function setup(view: keyof typeof views = 'table') {
  doc
    .get(FeatureFlagService)
    .setFlag('enable_table_virtual_scroll', view === 'virtual table');
  source.viewManager.viewAdd('table');
  column = source.propertyAdd('end', { type: 'rich-text' })!;
  row = source.rowAdd('end')!;
  doc.getModelById(row)!.text!.insert('title', 0);
  source.cellValueChange(row, column, new Text('old'));
  if (view === 'kanban') {
    source.propertyAdd('end', { type: 'select' });
    const kanban = source.viewManager.viewAdd('kanban');
    root().logic.config.dataSource.viewManager.setCurrentView(kanban);
  }
  await wait(200);
  doc.resetHistory();
}

const block = () => editor.std.view.getBlock(id)!;
const root = () => block().querySelector('affine-data-view-renderer')!;
const cell = () => source.cellValueGet(row, column) as Text;
const caret = (field?: RichText | null) =>
  field?.inlineEditor?.getInlineRange()?.index;

test.each(Object.keys(views) as (keyof typeof views)[])(
  'Undo goes on in a cell of a %s that was not selected',
  async view => {
    await setup(view);
    expect(block().querySelector(views[view])).not.toBeNull();
    const field = () =>
      block().querySelector<RichText>(
        'affine-database-rich-text-cell rich-text'
      );
    const title = () =>
      block().querySelector<RichText>('data-view-header-area-text rich-text');
    await vi.waitFor(() => expect(field()?.inlineEditor).toBeTruthy());
    for (let i = 0; i < 2; i++) {
      await userEvent.click(title()!);
      await wait(100);
    }
    await vi.waitFor(() => expect(title()!.readonly).toBe(false));
    await press('!');
    doc.captureSync();
    // Something outside of the table.
    doc.transact(() => cell().yText.insert(3, ' one'));
    doc.captureSync();
    await undo();
    expect(cell().toString()).toBe('old');
    await vi.waitFor(() => expect(caret(field())).toBe(3));
    await undo();
    await redo();
    await redo();
    expect(cell().toString()).toBe('old one');
    await vi.waitFor(() => expect(caret(field())).toBe(7));
    await press('!');
    expect(cell().toString()).toBe('old one!');
  }
);

test.each([
  ['table', 1],
  ['virtual table', 1],
  // The first click only selects it.
  ['kanban', 2],
] as const)(
  'a click on a checkbox in a %s changes it once',
  async (view, count) => {
    const checkbox = source.propertyAdd('end', { type: 'checkbox' })!;
    await setup(view);
    const isChecked = () => source.cellValueGet(row, checkbox) ?? false;
    const find = () => block().querySelector('.affine-database-checkbox');
    await vi.waitFor(() => expect(find()).not.toBeNull());
    for (const expected of [true, false]) {
      for (let i = 0; i < count; i++) {
        expect(isChecked()).toBe(!expected);
        await userEvent.click(find()!);
        await wait(100);
      }
      expect(isChecked()).toBe(expected);
      // Leave the cell.
      root().logic.setSelection();
      await wait(50);
    }
  }
);

async function openRow() {
  const onClose = vi.fn();
  root().openDetailPanel({
    view: root().logic.currentView$.value!.view,
    rowId: row,
    onClose,
  });
  await wait(200);
  return onClose;
}
const inPanel = (selector: string) =>
  document.querySelector<RichText>(
    `affine-data-view-record-detail ${selector}`
  );

test('a cell in the panel of a row has the keys for Undo', async () => {
  await setup();
  await openRow();
  const find = () => inPanel('affine-database-rich-text-cell rich-text');
  await userEvent.click(find()!);
  await vi.waitFor(() => expect(caret(find())).toBe(3));
  await press(' one');
  await undo();
  expect([cell().toString(), caret(find())]).toEqual(['old', 3]);
  await redo();
  expect([cell().toString(), caret(find())]).toEqual(['old one', 7]);
  await undo();
  await press('{Control>}y{/Control}');
  expect(cell().toString()).toBe('old one');
  // One history: the title is in the same panel, and in the same table.
  const title = inPanel('.inline-editor')!;
  title.inlineEditor!.focusEnd();
  await wait(100);
  await press('!');
  await undo();
  await undo();
  expect(cell().toString()).toBe('old');
  expect(doc.getModelById(row)!.text!.toString()).toBe('title');
  await vi.waitFor(() => expect(caret(find())).toBe(3));
});

test('the panel of a row closes when Undo removes the row', async () => {
  await setup();
  const first = row;
  row = source.rowAdd('end')!;
  doc.captureSync();
  const onClose = await openRow();
  const title = inPanel('.inline-editor')!;
  title.inlineEditor!.focusEnd();
  await wait(100);
  await press('new');
  await undo();
  expect(caret(title)).toBe(0);
  expect(onClose).not.toHaveBeenCalled();
  await undo();
  expect(source.rows$.value).toEqual([first]);
  expect(document.querySelector('affine-data-view-record-detail')).toBeNull();
  expect(onClose).toHaveBeenCalledOnce();
  expect(editor.host!.contains(document.activeElement)).toBe(true);
  await redo();
  expect(source.rows$.value).toEqual([first, row]);
});
