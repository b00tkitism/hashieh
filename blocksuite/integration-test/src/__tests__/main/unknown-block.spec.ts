import { snapshotMiddleware } from '@affine-ext/host/snapshot';
import {
  convertToDatabase,
  initDatabaseBlock,
} from '@blocksuite/affine/blocks/database';
import { ungroupCommand } from '@blocksuite/affine/gfx/group';
import { deleteTextCommand } from '@blocksuite/affine/inlines/preset';
import { AffineSchemas } from '@blocksuite/affine/schemas';
import { replaceSelectedTextWithBlocksCommand } from '@blocksuite/affine/shared/commands';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import { updateBlockType } from '@blocksuite/affine-block-note';
import type { SurfaceBlockModel } from '@blocksuite/affine-block-surface';
import type {
  ConnectorElementModel,
  DatabaseBlockModel,
  GroupElementModel,
  ListBlockModel,
  ParagraphBlockModel,
} from '@blocksuite/affine-model';
import { replaceIdMiddleware } from '@blocksuite/affine-shared/adapters';
import {
  ToolbarContext,
  ToolbarModuleIdentifier,
  ToolbarRegistryIdentifier,
} from '@blocksuite/affine-shared/services';
import { correctNumberedListsOrderToPrev } from '@blocksuite/affine-shared/utils';
import { Bound } from '@blocksuite/global/gfx';
import { BlockSelection, TextSelection } from '@blocksuite/std';
import {
  GfxControllerIdentifier,
  type GfxModel,
  type GfxPrimitiveElementModel,
} from '@blocksuite/std/gfx';
import {
  type BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
  Schema,
  Slice,
  type Store,
  Text,
  transferHooks,
  Transformer,
} from '@blocksuite/store';
import { TestWorkspace } from '@blocksuite/store/test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';

import { createElementsFromClipboardDataCommand } from '../../../../affine/blocks/root/src/edgeless/clipboard/command.js';
import { createLinkedDocFromEdgelessElements } from '../../../../affine/blocks/root/src/edgeless/configs/toolbar/render-linked-doc.js';
import { duplicate } from '../../../../affine/blocks/root/src/edgeless/utils/clipboard-utils.js';
import { prepareCloneData } from '../../../../affine/blocks/root/src/edgeless/utils/clone-utils.js';
import { getTestStoreManager } from '../../store.js';
import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { setupEditor } from '../utils/setup.js';

const flavour = 'org.example.cards:card';
const card = defineBlockSchema({
  flavour,
  metadata: { version: 1, role: 'content', children: [], lazyDefaults: true },
  props: internal => ({ front: '', count: 0, text: internal.Text() }),
});

const records = (store: Store, id: string) =>
  store.spaceDoc.getMap(`ext:org.example.cards:${id}`);

// The editor runs as with ?plugins=off: no plugin schema, view or host.
describe('the block of an absent plugin', () => {
  let note: BlockModel;
  let first: string;
  let fallback: string;
  let last: string;
  let written: ClipboardItem | undefined;

  beforeEach(async () => {
    const cleanup = await setupEditor('page');
    note = doc.getModelById(addNote(doc))!;
    first = note.children[0].id;
    const add = (text: string) =>
      doc.addBlock('affine:paragraph', { text: new Text(text) }, note);
    doc.updateBlock(first, { text: new Text('first') });
    fallback = add('Front');
    last = add('last');
    // Another client, which has the plugin, writes the card.
    const { spaceDoc } = doc;
    spaceDoc.transact(() => {
      const block = new Y.Map<unknown>([
        ['sys:id', 'card'],
        ['sys:flavour', flavour],
        ['sys:version', 1],
        ['sys:children', new Y.Array()],
        ['prop:front', 'Front'],
        ['prop:count', 7],
        ['prop:text', new Y.Text('Front')],
      ]);
      const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
      blocks.set('card', block);
      (blocks.get(fallback)!.get('sys:children') as Y.Array<string>).push([
        'card',
      ]);
    }, 'remote');
    records(doc, 'card').set('question', { due: 3 });
    doc.resetHistory();

    const { std } = editor.host!;
    const middleware = snapshotMiddleware();
    const mounted = snapshotMiddleware(spaceDoc);
    transferHooks.snapshots.add(middleware);
    std.clipboard.use(mounted);
    written = undefined;
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async items => {
      written = items[0];
    });
    await wait(50);
    return async () => {
      transferHooks.snapshots.delete(middleware);
      std.clipboard.unuse(mounted);
      await cleanup();
    };
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function caret(id: string, index: number) {
    const block = editor.host!.view.getBlock(id)!;
    // Key events only reach an editor that has focus.
    await page.elementLocator(block.querySelector('rich-text')!).click();
    const { selection } = editor.host!;
    selection.setGroup('note', [
      selection.create(TextSelection, {
        from: { blockId: id, index, length: 0 },
        to: null,
      }),
    ]);
    const richText = block.querySelector('rich-text') as unknown as {
      inlineEditor: { setInlineRange(range: object): void };
    };
    richText.inlineEditor.setInlineRange({ index, length: 0 });
    await wait(50);
  }

  async function press(keys: string) {
    await userEvent.keyboard(keys);
    await wait(50);
  }

  function selectText(
    from: [id: string, index: number, length: number],
    to?: [id: string, length: number]
  ) {
    const { selection } = editor.host!;
    const range = selection.create(TextSelection, {
      from: { blockId: from[0], index: from[1], length: from[2] },
      to: to ? { blockId: to[0], index: 0, length: to[1] } : null,
    });
    selection.setGroup('note', [range]);
    return range;
  }

  function selectBlocks(...ids: string[]) {
    const { selection } = editor.host!;
    selection.setGroup(
      'note',
      ids.map(blockId => selection.create(BlockSelection, { blockId }))
    );
  }

  async function toClipboard(type: 'copy' | 'cut') {
    written = undefined;
    document.dispatchEvent(
      new ClipboardEvent(type, { bubbles: true, cancelable: true })
    );
    await vi.waitFor(() => expect(written).toBeDefined());
    await wait(50);
  }

  async function paste() {
    const clipboardData = new DataTransfer();
    for (const type of written!.types) {
      const blob = await written!.getType(type);
      clipboardData.setData(type, await blob.text());
    }
    document.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData,
      })
    );
    await wait(200);
  }

  // Turn the plugin on again, on this device or another one.
  function cards(store: Store = doc) {
    const workspace = new TestWorkspace({ id: 'enabled' });
    workspace.meta.initialize();
    const copy = workspace.createDoc(store.id);
    copy.load();
    Y.applyUpdate(copy.spaceDoc, Y.encodeStateAsUpdate(store.spaceDoc));
    const enabled = copy.getStore({
      extensions: [
        ...getTestStoreManager().get('store'),
        BlockSchemaExtension(card),
      ],
    });
    return enabled.getModelsByFlavour(flavour).flatMap(model => {
      let root: BlockModel | null = model;
      while (root && root.role !== 'root') {
        root = enabled.getParent(root);
      }
      const { front, count, text } = model.props as {
        front: string;
        count: number;
        text: Text;
      };
      return root
        ? [
            {
              parent: enabled.getParent(model)!.text?.toString(),
              front,
              count,
              text: text.toString(),
              record: records(enabled, model.id).get('question'),
            },
          ]
        : [];
    });
  }
  const saved = {
    parent: 'Front' as string | undefined,
    front: 'Front',
    count: 7,
    text: 'Front',
    record: { due: 3 },
  };
  const lines = () => note.children.map(child => child.text?.toString());

  test('is not rendered and does not add an empty line', () => {
    expect(editor.host!.view.getBlock('card')).toBeNull();
    expect(cards()).toEqual([saved]);
  });

  test('Backspace joins the fallback text and keeps the card', async () => {
    await caret(fallback, 0);
    await press('{Backspace}');
    expect(doc.getModelById(first)?.text?.toString()).toBe('firstFront');
    expect(doc.hasBlock(fallback)).toBe(false);
    expect(cards()).toEqual([{ ...saved, parent: undefined }]);
    doc.undo();
    expect(cards()).toEqual([saved]);
  });

  test('Backspace below the card joins the visible line above', async () => {
    await caret(last, 0);
    await press('{Backspace}');
    expect(lines()).toEqual(['first', 'Frontlast']);
    expect(cards()).toEqual([{ ...saved, parent: 'Frontlast' }]);
  });

  test('Delete does not consume the hidden card', async () => {
    await caret(fallback, 5);
    await press('{Delete}');
    expect(lines()).toEqual(['first', 'Frontlast']);
    await caret(fallback, 9);
    await press('{Delete}');
    expect(cards()).toEqual([{ ...saved, parent: 'Frontlast' }]);
  });

  test.each([
    ['affine:list', { type: 'bulleted' }],
    ['affine:list', { type: 'numbered' }],
    ['affine:paragraph', { type: 'h1' }],
    ['affine:callout', {}],
    ['affine:code', {}],
  ])(
    'turning the fallback line into %s %o keeps the card',
    async (to, props) => {
      const { std } = editor.host!;
      await caret(fallback, 0);
      std.command.exec(updateBlockType, { flavour: to, props });
      await wait(50);
      expect(doc.getModelsByFlavour(to).length).toBeGreaterThan(0);
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toMatchObject({ front: 'Front', count: 7 });
    }
  );

  test('Delete at the end of a list line keeps the card', async () => {
    await caret(fallback, 0);
    editor.host!.std.command.exec(updateBlockType, {
      flavour: 'affine:list',
      props: { type: 'bulleted' },
    });
    await wait(50);
    const list = doc.getModelsByFlavour('affine:list')[0];
    await caret(list.id, 5);
    await press('{Delete}');
    expect(lines()).toEqual(['first', 'Frontlast']);
    expect(cards()).toHaveLength(1);
    await caret(list.id, 9);
    await press('{Enter}');
    expect(lines()).toEqual(['first', 'Frontlast', '']);
  });

  test('Enter splits the line without indenting the rest', async () => {
    await caret(fallback, 2);
    await press('{Enter}');
    expect(lines()).toEqual(['first', 'Fr', 'ont', 'last']);
    expect(cards()).toEqual([{ ...saved, parent: 'Fr' }]);
    doc.undo();
    await wait(50);
    await caret(fallback, 5);
    await press('{Enter}');
    expect(lines()).toEqual(['first', 'Front', '', 'last']);
    doc.undo();
    await wait(50);
    await caret(fallback, 0);
    await press('{Enter}');
    expect(lines()).toEqual(['first', '', 'Front', 'last']);
    expect(cards()).toEqual([saved]);
  });

  test('indenting and outdenting around the card keeps it', async () => {
    await caret(fallback, 0);
    await press('{Tab}');
    expect(doc.getParent(fallback)?.id).toBe(first);
    await caret(last, 0);
    await press('{Tab}');
    expect(doc.getParent(last)?.id).toBe(first);
    await caret(fallback, 0);
    await press('{Shift>}{Tab}{/Shift}');
    expect(doc.getParent(fallback)?.id).toBe(note.id);
    expect(cards()).toEqual([saved]);
  });

  test('deleting text across the fallback line keeps the card reachable', async () => {
    await caret(first, 2);
    const range = selectText([first, 2, 3], [last, 2]);
    await wait(50);
    doc.captureSync();
    editor.host!.std.command.exec(deleteTextCommand, { textSelection: range });
    expect(doc.getModelById(first)!.text?.toString()).toBe('fist');
    expect(doc.getModelById(fallback)).toBeNull();
    expect(cards()).toEqual([{ ...saved, parent: undefined }]);
    doc.undo();
    expect(lines()).toEqual(['first', 'Front', 'last']);
    expect(cards()).toEqual([saved]);
  });

  test('cut and paste carries the card and its records', async () => {
    await caret(fallback, 0);
    selectBlocks(fallback);
    await toClipboard('cut');
    expect(doc.hasBlock(fallback)).toBe(false);
    expect(cards()).toEqual([]);

    await caret(last, 4);
    await paste();
    // Pasting at a caret joins the first pasted line to it.
    expect(cards()).toEqual([{ ...saved, parent: 'lastFront' }]);
  });

  test('pasting the cut line inside other text keeps that text in place', async () => {
    await caret(fallback, 0);
    selectBlocks(fallback);
    await toClipboard('cut');
    await caret(last, 2);
    await paste();
    expect(lines()).toEqual(['first', 'laFrontst']);
    expect(cards()).toEqual([{ ...saved, parent: 'laFrontst' }]);
    const text = editor.host!.selection.find(TextSelection);
    expect(text?.from).toEqual({ blockId: last, index: 7, length: 0 });
  });

  test('pasting several lines inside other text puts its end after the last line', async () => {
    await caret(first, 0);
    selectBlocks(first, fallback);
    await toClipboard('copy');
    await caret(last, 2);
    await paste();
    expect(lines()).toEqual(['first', 'Front', 'lafirst', 'Frontst']);
    expect(cards()).toHaveLength(2);
    expect(cards()).toEqual(
      expect.arrayContaining([saved, { ...saved, parent: 'Frontst' }])
    );
  });

  test.each([
    ['copy', 'Front'],
    ['cut', 'nt'],
  ] as const)(
    'a %s of part of the line takes only its text',
    async (type, rest) => {
      await caret(fallback, 0);
      selectText([fallback, 0, 3]);
      await wait(50);
      await toClipboard(type);
      await caret(last, 2);
      await paste();
      expect(lines()).toEqual(['first', rest, 'laFrost']);
      expect(cards()).toEqual([{ ...saved, parent: rest }]);
    }
  );

  test('a text range that runs past the line carries the card once', async () => {
    await caret(first, 0);
    selectText([first, 2, 3], [last, 2]);
    await wait(50);
    await toClipboard('copy');
    expect(cards()).toEqual([saved]);
    await toClipboard('cut');
    expect(lines()).toEqual(['fist']);
    expect(cards()).toEqual([]);
    await paste();
    expect(lines()).toEqual(['first', 'Front', 'last']);
    expect(cards()).toEqual([saved]);
  });

  test('a text range that ends in the line leaves the card where it is', async () => {
    await caret(first, 0);
    selectText([first, 2, 3], [fallback, 3]);
    await wait(50);
    await toClipboard('cut');
    expect(lines()).toEqual(['fint', 'last']);
    expect(cards()).toEqual([{ ...saved, parent: 'fint' }]);
    await paste();
    expect(lines()).toEqual(['first', 'Front', 'last']);
    expect(cards()).toHaveLength(1);
  });

  // Copied where the plugin is on, a card can be the only pasted block.
  test('a pasted card does not turn into text', async () => {
    const { std } = editor.host!;
    await std.clipboard.copy(
      Slice.fromModels(doc, [doc.getModelById('card')!])
    );
    await caret(last, 2);
    await paste();
    expect(lines().filter(line => line !== undefined)).toEqual([
      'first',
      'Front',
      'last',
    ]);
    expect(cards()).toHaveLength(2);

    const empty = doc.addBlock('affine:paragraph', {}, note);
    const below = doc.addBlock(
      'affine:paragraph',
      { text: new Text('below') },
      empty
    );
    await wait(50);
    await caret(empty, 0);
    await paste();
    expect(doc.getParent(below)?.id).toBe(empty);
    expect(cards()).toHaveLength(3);
  });

  test('cutting text across a table does not leave its rows in the note', async () => {
    const table = doc.addBlock('affine:database', {}, note, 1);
    const database = doc.getModelById(table)!;
    const row = doc.addBlock(
      'affine:paragraph',
      { text: new Text('row') },
      database
    );
    // Another row is the fallback line of a card.
    doc.moveBlocks([doc.getModelById(fallback)!], database);
    await wait(100);
    await caret(first, 0);
    selectText([first, 2, 3], [last, 2]);
    await wait(50);
    doc.captureSync();
    await toClipboard('cut');
    expect(lines()).toEqual(['fist']);
    expect(doc.hasBlock(row)).toBe(false);
    expect(doc.hasBlock('card')).toBe(false);

    doc.undo();
    expect(note.children.map(child => child.id)).toEqual([first, table, last]);
    expect(database.children.map(child => child.id)).toEqual([row, fallback]);
    expect(cards()).toEqual([saved]);
  });

  // One line, a table with two rows and a view, and another line.
  async function addTable() {
    const table = doc.addBlock('affine:database', {}, note, 1);
    const database = doc.getModelById(table) as DatabaseBlockModel;
    initDatabaseBlock(doc, note.children[0], table, 'table', false);
    database.children.forEach(row => doc.deleteBlock(row));
    const row = doc.addBlock(
      'affine:paragraph',
      { text: new Text('row') },
      database
    );
    // Another row is the fallback line of a card.
    doc.moveBlocks([doc.getModelById(fallback)!], database);
    await wait(100);
    return { table, database, row };
  }

  test('a table inside a cut or copied range comes back when pasted', async () => {
    const { database, row } = await addTable();
    doc.updateBlock(database, {
      columns: [{ id: 'column', type: 'number', name: 'Number', data: {} }],
      cells: { [row]: { column: { columnId: 'column', value: 5 } } },
    });
    await caret(first, 0);
    selectText([first, 2, 3], [last, 2]);
    await wait(50);
    const check = () => {
      const pasted = note.children[1] as DatabaseBlockModel;
      expect(note.children.map(child => child.flavour)).toEqual([
        'affine:paragraph',
        'affine:database',
        'affine:paragraph',
      ]);
      expect(note.children[0].text?.toString()).toBe('first');
      expect(note.children[2].text?.toString()).toBe('last');
      expect(pasted.children.map(child => child.text?.toString())).toEqual([
        'row',
        'Front',
      ]);
      expect(pasted.props.views).toHaveLength(1);
      expect(
        Object.values(pasted.props.cells[pasted.children[0].id])
      ).toMatchObject([{ value: 5 }]);
      expect(cards()).toEqual([saved]);
    };
    await toClipboard('copy');
    const copied = written;
    await toClipboard('cut');
    expect(lines()).toEqual(['fist']);
    await paste();
    check();

    doc.updateBlock(first, { text: new Text('fist') });
    note.children.slice(1).forEach(model => doc.deleteBlock(model));
    await wait(50);
    written = copied;
    await caret(first, 2);
    await paste();
    check();
  });

  test('a callout inside a cut range comes back when pasted', async () => {
    const callout = doc.addBlock('affine:callout', {}, note, 1);
    doc.addBlock('affine:paragraph', { text: new Text('note') }, callout);
    await wait(100);
    await caret(first, 0);
    selectText([first, 2, 3], [last, 2]);
    await wait(50);
    await toClipboard('cut');
    await paste();
    expect(note.children.map(child => child.flavour)).toEqual([
      'affine:paragraph',
      'affine:callout',
      'affine:paragraph',
      'affine:paragraph',
    ]);
    expect(note.children[1].children[0].text?.toString()).toBe('note');
    expect(lines()).toEqual(['first', '', 'Front', 'last']);
  });

  test('a range that ends inside a callout copies only its text', async () => {
    const callout = doc.addBlock('affine:callout', {}, note);
    const end = doc.addBlock(
      'affine:paragraph',
      { text: new Text('note') },
      callout
    );
    await wait(100);
    await caret(last, 0);
    selectText([last, 2, 2], [end, 2]);
    await wait(50);
    await toClipboard('copy');
    await caret(first, 5);
    await paste();
    expect(lines()).toEqual(['firstst', 'no', 'Front', 'last', '']);
  });

  test.each(['typing', 'composing'])(
    '%s over a range removes a table and keeps other hidden cards',
    async how => {
      const { table, row, database } = await addTable();
      doc.addBlock('affine:paragraph', { text: new Text('mid') }, note, 2);
      const middle = note.children[2].id;
      const { spaceDoc } = doc;
      spaceDoc.transact(() => {
        const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
        blocks.set(
          'other',
          new Y.Map<unknown>([
            ['sys:id', 'other'],
            ['sys:flavour', flavour],
            ['sys:version', 1],
            ['sys:children', new Y.Array()],
          ])
        );
        (blocks.get(middle)!.get('sys:children') as Y.Array<string>).push([
          'other',
        ]);
      }, 'remote');
      doc.resetHistory();
      await wait(100);
      await caret(first, 0);
      const range = selectText([first, 2, 3], [last, 2]);
      const host = editor.host!;
      host.range.syncTextSelectionToRange(range);
      await wait(50);
      if (how === 'typing') {
        await press('X');
      } else {
        const event = (type: string) =>
          host.dispatchEvent(
            new CompositionEvent(type, {
              data: 'X',
              bubbles: true,
              cancelable: true,
            })
          );
        event('compositionstart');
        event('compositionend');
        await wait(100);
      }
      expect(lines().filter(line => line !== undefined)).toEqual(['fiXst']);
      expect(doc.hasBlock(table)).toBe(false);
      expect(doc.hasBlock(row)).toBe(false);
      expect(doc.hasBlock('card')).toBe(false);
      expect(doc.getParent('other')?.id).toBe(note.id);

      doc.undo();
      expect(note.children.map(child => child.id)).toEqual([
        first,
        table,
        middle,
        last,
      ]);
      expect(database.children.map(child => child.id)).toEqual([row, fallback]);
      expect(cards()).toHaveLength(2);
    }
  );

  test('an AI answer that replaces a range keeps hidden cards', async () => {
    const { database } = await addTable();
    doc.moveBlocks(
      [doc.getModelById(fallback)!],
      note,
      doc.getModelById(last)!
    );
    doc.moveBlocks([doc.getModelById('card')!], doc.getModelById(last)!);
    await wait(100);
    const fragment = doc.workspace.createDoc('answer').getStore();
    fragment.load();
    const root = fragment.addBlock('affine:page', {});
    const target = fragment.addBlock('affine:note', {}, root);
    const blocks = ['one', 'two'].map(text =>
      fragment.getModelById(
        fragment.addBlock('affine:paragraph', { text: new Text(text) }, target)
      )!
    );
    const textSelection = selectText([first, 2, 3], [last, 2]);
    doc.captureSync();
    editor.host!.std.command.exec(replaceSelectedTextWithBlocksCommand, {
      textSelection,
      blocks,
    });
    expect(lines()).toEqual(['fione', 'twost']);
    expect(doc.hasBlock(database.id)).toBe(false);
    expect(cards()).toEqual([{ ...saved, parent: 'twost' }]);
    doc.undo();
    expect(lines()).toEqual(['first', undefined, 'Front', 'last']);
    expect(cards()).toEqual([{ ...saved, parent: 'last' }]);

    // An answer of one line joins both ends.
    editor.host!.std.command.exec(replaceSelectedTextWithBlocksCommand, {
      textSelection: selectText([first, 2, 3], [last, 2]),
      blocks: blocks.slice(0, 1),
    });
    expect(lines()).toEqual(['fionest']);
    expect(cards()).toEqual([{ ...saved, parent: 'fionest' }]);
  });

  test('Backspace does not join a line to text inside a hidden block', async () => {
    const { spaceDoc } = doc;
    spaceDoc.transact(() => {
      const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
      const add = (id: string, name: string, children: string[]) =>
        blocks.set(
          id,
          new Y.Map<unknown>([
            ['sys:id', id],
            ['sys:flavour', name],
            ['sys:version', 1],
            ['sys:children', Y.Array.from(children)],
          ])
        );
      add('inner', 'affine:paragraph', []);
      blocks.get('inner')!.set('prop:type', 'text');
      blocks.get('inner')!.set('prop:text', new Y.Text('inner'));
      add('box', 'org.example.cards:box', ['inner']);
      (blocks.get(note.id)!.get('sys:children') as Y.Array<string>).insert(2, [
        'box',
      ]);
    }, 'remote');
    await wait(50);
    await caret(last, 0);
    await press('{Backspace}');
    expect(lines()).toEqual(['first', 'Frontlast', undefined]);
    expect(doc.getModelById('inner')?.text?.toString()).toBe('inner');
    expect(doc.getParent('inner')?.id).toBe('box');
  });

  describe('left between two lines', () => {
    beforeEach(async () => {
      await caret(fallback, 0);
      await press('{Backspace}');
      expect(note.children.map(child => child.id)).toEqual([
        first,
        'card',
        last,
      ]);
    });

    test('does not stop the lines from becoming a table', async () => {
      const error = vi.spyOn(console, 'error');
      selectBlocks(first, last);
      convertToDatabase(editor.host!, 'table');
      await wait(100);
      expect(error).not.toHaveBeenCalled();
      const [database, ...rest] = note.children;
      expect(database.children.map(child => child.id)).toEqual([first, last]);
      // A table does not accept the card as a row.
      expect(rest.map(child => child.id)).toEqual(['card']);
      expect(cards()).toHaveLength(1);
    });

    test('stays in the document when a cut runs into another note', async () => {
      const other = doc.getModelById(addNote(doc))!;
      const [end] = other.children;
      doc.updateBlock(end, { text: new Text('end') });
      doc.moveBlocks([doc.getModelById('card')!], other, end);
      await wait(100);
      await caret(first, 0);
      selectText([first, 2, 8], [end.id, 1]);
      await wait(50);
      await toClipboard('cut');
      expect(doc.getModelById(first)?.text?.toString()).toBe('find');
      expect(doc.hasBlock(last)).toBe(false);
      expect(cards()).toHaveLength(1);
    });

    test('moves with the lines when they are dropped elsewhere', async () => {
      const end = doc.addBlock(
        'affine:paragraph',
        { text: new Text('end') },
        note
      );
      const { std } = editor.host!;
      const slice = Slice.fromModels(
        doc,
        [first, last].map(id => doc.getModelById(id)!)
      );
      const snapshot = std.clipboard.sliceToSnapshot(slice)!;
      await doc.getTransformer().snapshotToSlice(snapshot, doc, note.id, 4);
      expect(note.children.map(child => child.id)).toEqual([
        end,
        first,
        'card',
        last,
      ]);
      expect(cards()).toHaveLength(1);
    });
  });

  // Blocks that list the block as their child. More than one, or none, loses it.
  function parentsOf(id: string) {
    const parents: string[] = [];
    doc.spaceDoc.getMap<Y.Map<unknown>>('blocks').forEach((block, key) => {
      const children = block.get('sys:children') as Y.Array<string>;
      children.forEach(child => {
        if (child === id) parents.push(key);
      });
    });
    return parents;
  }

  // Write more cards, as another client that has the plugin would.
  function addCards(...targets: string[]) {
    const { spaceDoc } = doc;
    spaceDoc.transact(() => {
      const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
      targets.forEach((target, i) => {
        blocks.set(
          `card-${i}`,
          new Y.Map<unknown>([
            ['sys:id', `card-${i}`],
            ['sys:flavour', flavour],
            ['sys:version', 1],
            ['sys:children', new Y.Array()],
          ])
        );
        (blocks.get(target)!.get('sys:children') as Y.Array<string>).push([
          `card-${i}`,
        ]);
      });
    }, 'remote');
  }

  describe('Backspace inside a callout', () => {
    let callout: string;
    let nested: string;
    beforeEach(async () => {
      callout = doc.addBlock('affine:callout', {}, note, 1);
      doc.moveBlocks([doc.getModelById(fallback)!], doc.getModelById(callout)!);
      nested = doc.addBlock(
        'affine:paragraph',
        { text: new Text('nested') },
        fallback
      );
      await wait(100);
    });

    test('joins the line above and keeps everything nested in the line', async () => {
      const one = doc.addBlock(
        'affine:paragraph',
        { text: new Text('one') },
        callout,
        0
      );
      await wait(50);
      await caret(fallback, 0);
      await press('{Backspace}');
      expect(doc.getModelById(one)?.text?.toString()).toBe('oneFront');
      expect(doc.hasBlock(fallback)).toBe(false);
      expect(parentsOf('card')).toEqual([one]);
      expect(parentsOf(nested)).toEqual([one]);
      expect(cards()).toEqual([{ ...saved, parent: 'oneFront' }]);
      doc.undo();
      expect(cards()).toEqual([saved]);
      expect(parentsOf(nested)).toEqual([fallback]);
    });

    test('removes an empty line and keeps everything nested in it', async () => {
      const one = doc.addBlock(
        'affine:paragraph',
        { text: new Text('one') },
        callout,
        0
      );
      doc.updateBlock(fallback, { text: new Text() });
      await wait(50);
      await caret(fallback, 0);
      await press('{Backspace}');
      expect(doc.hasBlock(fallback)).toBe(false);
      expect(parentsOf('card')).toEqual([one]);
      expect(parentsOf(nested)).toEqual([one]);
      expect(cards()).toHaveLength(1);
    });

    test('at the first line keeps the card next to the callout', async () => {
      await caret(fallback, 0);
      await press('{Backspace}');
      expect(doc.hasBlock(fallback)).toBe(false);
      expect(parentsOf(nested)).toEqual([callout]);
      // A callout accepts only lines, so the note takes the card.
      expect(note.children.map(child => child.id)).toEqual([
        first,
        callout,
        'card',
        last,
      ]);
      expect(cards()).toHaveLength(1);
    });
  });

  test.each(['affine:list', 'affine:paragraph'] as const)(
    'Delete at the end of a %s keeps everything nested in the next line',
    async lineFlavour => {
      // A callout accepts only lines, so there the card stays with its text.
      const inCallout = lineFlavour === 'affine:list';
      const parent = inCallout
        ? doc.addBlock('affine:callout', {}, note, 1)
        : first;
      const one = doc.addBlock(lineFlavour, { text: new Text('one') }, parent);
      doc.moveBlocks([doc.getModelById(fallback)!], doc.getModelById(parent)!);
      const nested = doc.addBlock(
        'affine:paragraph',
        { text: new Text('nested') },
        fallback
      );
      await wait(100);
      await caret(one, 3);
      await press('{Delete}');
      expect(doc.getModelById(one)?.text?.toString()).toBe('oneFront');
      expect(doc.hasBlock(fallback)).toBe(false);
      expect(parentsOf('card')).toEqual([inCallout ? one : parent]);
      expect(parentsOf(nested)).toEqual([parent]);
      expect(cards()).toHaveLength(1);
    }
  );

  describe('a range over lines of a callout', () => {
    let callout: string;
    let one: string;
    let end: string;
    beforeEach(async () => {
      callout = doc.addBlock('affine:callout', {}, note, 1);
      const add = (text: string, index?: number) =>
        doc.addBlock(
          'affine:paragraph',
          { text: new Text(text) },
          callout,
          index
        );
      one = add('aaa');
      doc.moveBlocks([doc.getModelById(fallback)!], doc.getModelById(callout)!);
      const other = add('other');
      end = add('ccc');
      addCards(one, other, end);
      doc.resetHistory();
      await wait(100);
    });
    const inCallout = () =>
      doc.getModelById(callout)?.children.map(child => child.text?.toString());
    const childrenOf = (id: string) =>
      doc.getModelById(id)!.children.map(child => child.id);

    async function replace(how: string, from: [string, number], to: string) {
      const length = doc.getModelById(from[0])!.text!.length - from[1];
      if (how === 'pasting') {
        await caret(first, 0);
        selectText([first, 0, 1]);
        await wait(50);
        await toClipboard('copy');
      }
      await caret(from[0], 0);
      const host = editor.host!;
      const textSelection = selectText([from[0], from[1], length], [to, 1]);
      host.range.syncTextSelectionToRange(textSelection);
      await wait(50);
      doc.captureSync();
      if (how === 'Backspace') {
        await press('{Backspace}');
      } else if (how === 'the command') {
        host.std.command.exec(deleteTextCommand, { textSelection });
      } else if (how === 'typing') {
        await press('X');
      } else if (how === 'composing') {
        for (const type of ['compositionstart', 'compositionend']) {
          host.dispatchEvent(
            new CompositionEvent(type, {
              data: 'X',
              bubbles: true,
              cancelable: true,
            })
          );
        }
        await wait(100);
      } else if (how === 'pasting') {
        await paste();
      } else {
        const answer = doc.workspace.createDoc('answer').getStore();
        answer.load();
        const root = answer.addBlock('affine:page', {});
        const target = answer.addBlock('affine:note', {}, root);
        const text = new Text('X');
        const line = answer.addBlock('affine:paragraph', { text }, target);
        host.std.command.exec(replaceSelectedTextWithBlocksCommand, {
          textSelection,
          blocks: [answer.getModelById(line)!],
        });
        doc.workspace.removeDoc('answer');
      }
      await wait(50);
    }

    const ways = [
      ['Backspace', ''],
      ['the command', ''],
      ['typing', 'X'],
      ['composing', 'X'],
      ['pasting', 'f'],
      ['an AI answer', 'X'],
    ];

    test.each(ways)('%s deletes the lines in between', async (how, text) => {
      await replace(how, [one, 1], end);
      expect(inCallout()).toEqual([`a${text}cc`]);
      // The first line accepts the cards. They keep their order.
      expect(childrenOf(one)).toEqual(['card-0', 'card', 'card-1', 'card-2']);
      expect(cards()).toHaveLength(4);
      expect(cards()).toContainEqual({ ...saved, parent: `a${text}cc` });
      doc.undo();
      expect(inCallout()).toEqual(['aaa', 'Front', 'other', 'ccc']);
      expect(childrenOf(fallback)).toEqual(['card']);
    });

    test.each(ways)('%s deletes the whole callout', async (how, text) => {
      await replace(how, [first, 2], last);
      expect(lines()).toContain(`fi${text}ast`);
      expect(lines().filter(line => line !== undefined)).toHaveLength(1);
      expect(doc.hasBlock(callout)).toBe(false);
      expect(cards()).toHaveLength(4);
    });

    test('nested lines give up their cards too', async () => {
      const nested = doc.addBlock(
        'affine:paragraph',
        { text: new Text('nested') },
        fallback,
        0
      );
      doc.moveBlocks([doc.getModelById('card')!], doc.getModelById(nested)!);
      await wait(100);
      await replace('typing', [one, 1], end);
      expect(inCallout()).toEqual(['aXcc']);
      expect(childrenOf(one)).toEqual(['card-0', 'card', 'card-1', 'card-2']);
    });

    test('code accepts no card, so it goes below the callout', async () => {
      const code = doc.addBlock(
        'affine:code',
        { text: new Text('code') },
        note,
        1
      );
      await wait(200);
      const textSelection = selectText([code, 2, 2], [end, 1]);
      editor.host!.std.command.exec(deleteTextCommand, { textSelection });
      await wait(50);
      expect(doc.getModelById(code)?.text?.toString()).toBe('cocc');
      expect(doc.hasBlock(fallback)).toBe(false);
      expect(doc.hasBlock(end)).toBe(false);
      expect(cards()).toHaveLength(4);
    });
  });

  test('turning the fallback line into an equation puts the card below it', async () => {
    const nested = doc.addBlock(
      'affine:paragraph',
      { text: new Text('nested') },
      fallback
    );
    await caret(fallback, 0);
    editor.host!.std.command.exec(updateBlockType, {
      flavour: 'affine:latex',
      props: {},
    });
    await wait(50);
    const [latex] = doc.getModelsByFlavour('affine:latex');
    expect(note.children.map(child => child.id)).toEqual([
      first,
      latex.id,
      'card',
      nested,
      last,
    ]);
    selectBlocks(latex.id);
    await wait(50);
    await press('{Backspace}');
    expect(doc.hasBlock(latex.id)).toBe(false);
    expect(cards()).toEqual([{ ...saved, parent: undefined }]);
  });

  test.each([
    ['affine:link', 'card', 'https://example.com'],
    ['affine:link', 'embed', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    ['affine:reference', 'card', undefined],
    ['affine:reference', 'embed', undefined],
  ])(
    'turning %s on the fallback line into the %s view puts the card below it',
    async (toolbar, view, link) => {
      doc.workspace.createDoc('other').getStore().load();
      const reference = { type: 'LinkedPage', pageId: 'other' };
      doc.updateBlock(doc.getModelById(fallback)!, {
        text: link
          ? new Text([{ insert: link, attributes: { link } }])
          : new Text([{ insert: ' ', attributes: { reference } as never }]),
      });
      doc.captureSync();
      const { std } = editor.host!;
      const target = await vi.waitFor(() => {
        const found = std.view
          .getBlock(fallback)
          ?.querySelector(link ? 'affine-link' : 'affine-reference');
        expect(found).toBeTruthy();
        return found!;
      });
      std.get(ToolbarRegistryIdentifier).message$.value = {
        flavour: toolbar,
        element: target,
        setFloating: () => {},
      };
      const { config } = std.get(ToolbarModuleIdentifier(toolbar));
      const conversions = config.actions.find(({ id }) =>
        id.endsWith('conversions')
      ) as unknown as {
        actions: { id: string; run(ctx: ToolbarContext): void }[];
      };
      conversions.actions
        .find(({ id }) => id === view)!
        .run(new ToolbarContext(std));

      expect(doc.hasBlock(fallback)).toBe(false);
      const { children } = note;
      expect(children).toHaveLength(4);
      expect(children.map(({ id }) => id).indexOf('card')).toBe(2);
      expect(children[1].flavour).toMatch(/^affine:(bookmark|embed-)/);
      expect(cards()).toEqual([{ ...saved, parent: undefined }]);
      doc.undo();
      expect(doc.getParent('card')?.id).toBe(fallback);
    }
  );

  test('a divider typed on the fallback line does not take the card', async () => {
    const nested = doc.addBlock(
      'affine:paragraph',
      { text: new Text('nested') },
      fallback
    );
    await wait(50);
    await caret(fallback, 0);
    await userEvent.keyboard('--- ');
    await wait(100);
    const [divider] = doc.getModelsByFlavour('affine:divider');
    expect(parentsOf('card')).toEqual([fallback]);
    expect(parentsOf(nested)).toEqual([fallback]);
    selectBlocks(divider.id);
    await wait(50);
    await press('{Backspace}');
    expect(doc.hasBlock(divider.id)).toBe(false);
    expect(lines()).toEqual(['first', 'Front', 'last']);
    expect(doc.hasBlock(nested)).toBe(true);
    expect(cards()).toEqual([saved]);
  });

  test('Backspace on the last visible nested line outdents it', async () => {
    doc.moveBlocks([doc.getModelById(last)!], doc.getModelById(first)!);
    addCards(first);
    await wait(100);
    await caret(last, 0);
    await press('{Backspace}');
    expect(doc.getParent(last)?.id).toBe(note.id);
    expect(lines()).toEqual(['first', 'last', 'Front']);
    expect(doc.getParent('card-0')).not.toBeNull();
  });

  test('a hidden card does not interrupt a numbered list', async () => {
    doc.deleteBlock(first);
    doc.deleteBlock(last);
    const items = ['a', 'b', 'c'].map((text, i) =>
      doc.addBlock(
        'affine:list',
        { type: 'numbered', order: i + 1, text: new Text(text) },
        note
      )
    );
    const [a, b] = items.map(id => doc.getModelById(id)!);
    doc.moveBlocks([doc.getModelById('card')!], note, b);
    doc.deleteBlock(fallback);
    expect(note.children.map(child => child.id)).toEqual([
      items[0],
      'card',
      items[1],
      items[2],
    ]);
    await wait(100);
    await caret(a.id, 1);
    await press('{Enter}');
    const orders = () =>
      note.children
        .filter(child => !child.isUnknown)
        .map(child => (child as ListBlockModel).props.order);
    expect(orders()).toEqual([1, 2, 3, 4]);
    // Correct a list that starts right after the card.
    doc.updateBlock(b, { order: 1 });
    correctNumberedListsOrderToPrev(doc, b);
    expect(orders()).toEqual([1, 2, 3, 4]);
  });

  test('a line whose only child is a hidden card has no collapse arrow', async () => {
    const { std } = editor.host!;
    const arrows = () =>
      editor.host!.querySelectorAll('blocksuite-toggle-button').length;
    await caret(fallback, 0);
    std.command.exec(updateBlockType, {
      flavour: 'affine:list',
      props: { type: 'bulleted' },
    });
    await wait(50);
    const [list] = doc.getModelsByFlavour('affine:list');
    expect(arrows()).toBe(0);
    const nested = doc.addBlock('affine:list', {}, list);
    await wait(50);
    expect(arrows()).toBe(1);
    doc.deleteBlock(nested);

    // The same for the lines below a heading.
    doc.updateBlock(last, { type: 'h1' });
    addCards(note.id);
    await wait(50);
    expect(note.children.at(-1)?.id).toBe('card-0');
    expect(arrows()).toBe(0);
    doc.addBlock('affine:paragraph', {}, note);
    await wait(50);
    expect(arrows()).toBe(1);
  });

  test('cutting many hidden cards does not visit every line for each card', async () => {
    const count = 40;
    const between = Array.from({ length: count }, (_, i) =>
      doc.addBlock('affine:paragraph', { text: new Text(`${i}`) }, note, 1)
    );
    addCards(...between);
    await wait(100);
    await caret(first, 0);
    selectText([first, 2, 3], [last, 2]);
    await wait(100);
    doc.resetHistory();
    const walks = vi.spyOn(doc, 'getParent');
    await toClipboard('cut');
    expect(walks.mock.calls.length).toBeLessThan(count * count);
    walks.mockRestore();
    expect(lines()).toEqual(['fist']);
    expect(cards()).toEqual([]);
    doc.undo();
    expect(lines()).toHaveLength(count + 3);
    expect(cards()).toHaveLength(count + 1);
    const restored = editor.host!.selection.find(TextSelection);
    expect(restored?.from).toEqual({ blockId: first, index: 2, length: 3 });
    expect(restored?.to).toEqual({ blockId: last, index: 0, length: 2 });
    doc.redo();
    expect(lines()).toEqual(['fist']);
    await wait(50);
    await caret(first, 2);
    await paste();
    expect(cards()).toHaveLength(count + 1);
  });

  test('a note that holds only a hidden card can still be written in', async () => {
    doc.moveBlocks([doc.getModelById('card')!], note);
    [first, fallback, last].forEach(id => doc.deleteBlock(id));
    await wait(100);
    const root = editor.host!.querySelector('affine-page-root')!;
    for (const type of ['pointerdown', 'pointerup']) {
      const init = { bubbles: true, isPrimary: true, clientX: 5, clientY: 9 };
      root.dispatchEvent(new PointerEvent(type, init));
    }
    await wait(100);
    expect(note.children.map(child => child.flavour)).toEqual([
      flavour,
      'affine:paragraph',
    ]);
  });

  // The same steps as DocsService.duplicate and duplicateFromTemplate.
  test('duplicating the note, or using it as a template, copies the card', async () => {
    const { workspace } = doc;
    const target = workspace.createDoc('copy').getStore();
    target.load(() => {
      target.addBlock('affine:page', {});
    });
    const transformer = new Transformer({
      schema: new Schema().register(AffineSchemas),
      blobCRUD: workspace.blobSync,
      docCRUD: {
        create: id => workspace.createDoc(id).getStore({ id }),
        get: id => workspace.getDoc(id)?.getStore({ id }) ?? null,
        delete: id => workspace.removeDoc(id),
      },
      middlewares: [
        ...transferHooks.snapshots,
        replaceIdMiddleware(workspace.idGenerator),
      ],
    });
    const snapshot = transformer.sliceToSnapshot(
      Slice.fromModels(doc, [...doc.root!.children])
    )!;
    await transformer.snapshotToSlice(snapshot, target, target.root!.id);
    expect(cards(target)).toEqual([saved]);
    expect(cards()).toEqual([saved]);
  });

  test('a ZIP archive keeps the card and the line below it', async () => {
    doc.moveBlocks([doc.getModelById(last)!], doc.getModelById(fallback)!);
    let archive: Blob | undefined;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
      archive = blob as Blob;
      return 'blob:archive';
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const schema = new Schema().register(AffineSchemas);
    await ZipTransformer.exportDocs(doc.workspace, schema, [doc]);
    vi.mocked(URL.createObjectURL).mockRestore();

    for (const present of [false, true]) {
      const workspace = new TestWorkspace({ id: 'import' });
      workspace.storeExtensions = [
        ...getTestStoreManager().get('store'),
        ...(present ? [BlockSchemaExtension(card)] : []),
      ];
      workspace.meta.initialize();
      const skipped = vi.fn();
      const [imported] = await ZipTransformer.importDocs(
        workspace,
        new Schema().register([...AffineSchemas, ...(present ? [card] : [])]),
        archive!,
        skipped
      );
      expect(skipped).not.toHaveBeenCalled();
      expect(cards(imported)).toEqual([saved]);
      const parent = imported!
        .getModelsByFlavour('affine:paragraph')
        .find(model => (model as ParagraphBlockModel).children.length === 2)!;
      expect(parent.children[1].text?.toString()).toBe('last');
    }
  });
});

// Raw schemas can put a block on the canvas. Its model has no position here.
describe('a canvas block of an absent plugin', () => {
  describe('in a group or at the end of a connector', () => {
    let surface: SurfaceBlockModel;
    let shapes: string[];
    beforeEach(async () => {
      const cleanup = await setupEditor('edgeless');
      doc.getModelsByFlavour('affine:note').forEach(m => doc.deleteBlock(m));
      surface = doc.getModelsByFlavour('affine:surface')[0] as typeof surface;
      const { spaceDoc } = doc;
      spaceDoc.transact(() => {
        const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
        blocks.set(
          'hidden',
          new Y.Map<unknown>([
            ['sys:id', 'hidden'],
            ['sys:flavour', 'org.example.cards:shape'],
            ['sys:version', 1],
            ['sys:children', new Y.Array()],
            ['prop:xywh', '[3000,3300,100,100]'],
            ['prop:index', 'a0'],
          ])
        );
        const parent = blocks.get(surface.id)!;
        (parent.get('sys:children') as Y.Array<string>).push(['hidden']);
      }, 'remote');
      shapes = [3000, 3700].map(x =>
        surface.addElement({ type: 'shape', xywh: `[${x},3000,100,400]` })
      );
      await wait(100);
      doc.resetHistory();
      return cleanup;
    });

    const gfx = () => editor.std.get(GfxControllerIdentifier);
    const element = (id: string) => gfx().getElementById(id) as GfxModel;
    const addGroup = (...ids: string[]) =>
      surface.addElement({
        type: 'group',
        children: new Y.Map(ids.map(id => [id, true])),
      });
    const connect = (source: object, target: object) =>
      surface.addElement({ type: 'connector', source, target });
    const ofType = <T extends GfxPrimitiveElementModel>(type: string) =>
      surface.elementModels.filter(model => model.type === type) as T[];
    const content = [3000, 3000, 800, 400];
    const bounds = () => {
      const { x, y, w, h } = gfx().elementsBound;
      return [x, y, w, h];
    };
    const root = () => editor.std.view.getBlock(doc.root!.id)!;
    const ungroup = (id: string) =>
      editor.std.command.exec(ungroupCommand, {
        group: element(id) as GroupElementModel,
      });

    test('ungrouping removes the group', async () => {
      const group = addGroup(...shapes, 'hidden');
      await wait(50);
      doc.captureSync();
      ungroup(group);
      await wait(50);
      expect(surface.hasElementById(group)).toBe(false);
      expect(bounds()).toEqual(content);
      expect(doc.getParent('hidden')?.id).toBe(surface.id);
      doc.undo();
      await wait(50);
      const restored = element(group) as GroupElementModel;
      expect([...restored.childIds].sort()).toEqual(
        [...shapes, 'hidden'].sort()
      );
    });

    test('ungrouping leaves the block in the group around it', async () => {
      const group = addGroup(...shapes, 'hidden');
      const outer = addGroup(group);
      await wait(50);
      ungroup(group);
      await wait(50);
      expect(surface.hasElementById(group)).toBe(false);
      const { childIds } = element(outer) as GroupElementModel;
      expect([...childIds].sort()).toEqual([...shapes, 'hidden'].sort());
    });

    test('what has no visible place does not move the canvas bounds', async () => {
      const group = addGroup('hidden');
      const connector = connect({ id: shapes[0] }, { id: 'hidden' });
      const outer = addGroup(...shapes, group, connector);
      await wait(100);
      expect(bounds()).toEqual(content);
      expect(element(outer).deserializedXYWH).toEqual(content);
      const line = element(connector) as ConnectorElementModel;
      expect(line.resize([], new DOMMatrix())).toEqual({});

      // The group keeps the block for the time when the plugin is back.
      const other = surface.addElement({
        type: 'shape',
        xywh: '[4000,3000,100,100]',
      });
      const emptied = addGroup(other, 'hidden');
      const far = surface.addElement({
        type: 'shape',
        xywh: '[5000,5000,100,100]',
      });
      [outer, other].forEach(id => surface.deleteElement(id));
      await wait(100);
      expect((element(emptied) as GroupElementModel).childIds).toEqual([
        'hidden',
      ]);
      expect(element(far)).not.toBeNull();
      expect(bounds()).toEqual([5000, 5000, 100, 100]);
    });

    test('a copy of the group holds the copied elements', async () => {
      const group = addGroup(...shapes, 'hidden');
      await wait(50);
      await duplicate(root(), [element(group)]);
      await wait(50);
      const copy = ofType<GroupElementModel>('group').find(
        ({ id }) => id !== group
      )!;
      expect(
        copy.childElements.map(child => 'type' in child && child.type)
      ).toEqual(['shape', 'shape']);
      expect(copy.childIds).toHaveLength(2);
      expect(copy.deserializedXYWH).toEqual([3810, 3000, 800, 400]);
      expect(ofType('shape')).toHaveLength(4);
      expect((element(group) as GroupElementModel).childIds).toContain(
        'hidden'
      );
    });

    test('a copied connector stays attached to the block', async () => {
      const connector = connect({ id: 'hidden' }, { id: shapes[1] });
      await wait(50);
      await duplicate(root(), [element(shapes[1]), element(connector)]);
      await wait(50);
      const copies = ofType<ConnectorElementModel>('connector').filter(
        ({ id }) => id !== connector
      );
      const shape = ofType('shape').find(({ id }) => !shapes.includes(id))!;
      expect(shape.deserializedXYWH).toEqual([3810, 3000, 100, 400]);
      expect(copies.map(({ source, target }) => [source, target])).toEqual([
        [{ id: 'hidden' }, { id: shape.id }],
      ]);
    });

    test('a connector is not copied to a note without the block', async () => {
      const lost = connect({ id: 'hidden' }, { id: shapes[1] });
      const kept = connect({ id: shapes[0] }, { id: shapes[1] });
      await wait(50);
      const elements = [shapes[1], lost, kept].map(element);
      const linked = createLinkedDocFromEdgelessElements(
        editor.host!,
        elements
      );
      const [target] = linked.getModelsByFlavour('affine:surface');
      const connectors = (target as SurfaceBlockModel).elementModels.filter(
        (model): model is ConnectorElementModel => model.type === 'connector'
      );
      expect(connectors).toHaveLength(1);
      expect(connectors[0].source.position?.[0]).toBeGreaterThanOrEqual(3000);
      expect(connectors[0].target.id).toBeTruthy();

      // Pasting data that comes from another note.
      const snapshot = prepareCloneData(elements, editor.std);
      doc.deleteBlock('hidden');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const [, { createdElementsPromise }] = editor.std.command.exec(
        createElementsFromClipboardDataCommand,
        { elementsRawData: snapshot, pasteCenter: [0, 0] }
      );
      const { canvasElements } = await createdElementsPromise!;
      expect(canvasElements.map(({ type }) => type).sort()).toEqual([
        'connector',
        'shape',
      ]);
      vi.restoreAllMocks();
    });

    test('a group stays together where its connector is not copied', async () => {
      const lost = connect({ id: 'hidden' }, { id: shapes[1] });
      const group = addGroup(...shapes, lost);
      await wait(50);
      const snapshot = prepareCloneData([element(group)], editor.std);
      doc.deleteBlock('hidden');
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const [, { createdElementsPromise }] = editor.std.command.exec(
        createElementsFromClipboardDataCommand,
        { elementsRawData: snapshot, pasteCenter: [0, 0] }
      );
      const { canvasElements } = await createdElementsPromise!;
      const copies = canvasElements.filter(({ type }) => type === 'shape');
      const copy = canvasElements.find(({ type }) => type === 'group');
      expect(copies).toHaveLength(2);
      expect(canvasElements).toHaveLength(3);
      expect([...(copy as GroupElementModel).childIds].sort()).toEqual(
        copies.map(({ id }) => id).sort()
      );
    });

    test('a group is copied without a nested group that shows nothing', async () => {
      const inner = addGroup(
        surface.addElement({ type: 'shape', xywh: '[3000,3000,50,50]' }),
        'hidden'
      );
      const outer = addGroup(...shapes, addGroup(inner));
      const [visible] = (element(inner) as GroupElementModel).childElements;
      surface.deleteElement(visible.id);
      await wait(50);
      const old = new Set(surface.elementModels.map(({ id }) => id));
      await duplicate(root(), [element(outer)]);
      const added = surface.elementModels.filter(({ id }) => !old.has(id));
      expect(added.map(({ type }) => type).sort()).toEqual([
        'group',
        'shape',
        'shape',
      ]);
      const copy = added.find(({ type }) => type === 'group')!;
      expect((copy as GroupElementModel).childIds).toHaveLength(2);

      const linked = createLinkedDocFromEdgelessElements(editor.host!, [
        element(outer),
      ]);
      const [target] = linked.getModelsByFlavour('affine:surface');
      const groups = (target as SurfaceBlockModel).elementModels.filter(
        (model): model is GroupElementModel => model.type === 'group'
      );
      expect(groups.map(({ childIds }) => childIds.length)).toEqual([2]);
    });
  });

  test('leaves the canvas and the elements around it working', async () => {
    const cleanup = await setupEditor('page');
    const errors: unknown[] = [];
    const add = (...values: unknown[]) =>
      errors.push(
        // The test machine may have no access to the fonts.
        ...values.filter(value => (value as Error)?.name !== 'NetworkError')
      );
    const onError = (event: ErrorEvent | PromiseRejectionEvent) =>
      add('reason' in event ? event.reason : event.error);
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onError);
    const error = vi
      .spyOn(console, 'error')
      .mockImplementation((...args) => void add(...args));
    try {
      const noteId = addNote(doc);
      const surface = doc.getModelsByFlavour(
        'affine:surface'
      )[0] as SurfaceBlockModel;
      const { spaceDoc } = doc;
      const addShape = (id: string) =>
        spaceDoc.transact(() => {
          const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
          blocks.set(
            id,
            new Y.Map<unknown>([
              ['sys:id', id],
              ['sys:flavour', 'org.example.cards:shape'],
              ['sys:version', 1],
              ['sys:children', new Y.Array()],
              ['prop:xywh', '[0,0,100,100]'],
              ['prop:index', 'a0'],
            ])
          );
          const parent = blocks.get(surface.id)!;
          (parent.get('sys:children') as Y.Array<string>).push([id]);
        }, 'remote');
      addShape('early');
      const frame = doc.addBlock(
        'affine:frame',
        {
          xywh: '[0,0,400,400]',
          childElementIds: { early: true, [noteId]: true },
        },
        surface
      );
      editor.mode = 'edgeless';
      await wait(300);

      const gfx = editor.std.get(GfxControllerIdentifier);
      expect(gfx.tool.currentToolName$.peek()).toBe('default');
      addShape('late');
      const group = surface.addElement({
        type: 'group',
        children: new Y.Map([
          ['late', true],
          [noteId, true],
        ]),
      });
      const connector = surface.addElement({
        type: 'connector',
        source: { id: 'early' },
        target: { id: noteId },
      });
      await wait(100);
      const ids = (id: string) =>
        (
          gfx.getElementById(id) as unknown as {
            childElements: { id: string }[];
          }
        ).childElements.map(child => child.id);
      expect(ids(frame)).toEqual([noteId]);
      expect(ids(group)).toEqual([noteId]);
      expect(gfx.getElementById('late')).toBeNull();
      expect(
        gfx.getElementsByBound(new Bound(-500, -500, 2000, 2000)).length
      ).toBeGreaterThan(0);
      gfx.fitToScreen();
      gfx.selection.set({ elements: [group], editing: false });
      await wait(100);

      surface.deleteElement(connector);
      surface.deleteElement(group);
      expect(doc.getParent('late')?.id).toBe(surface.id);
      doc.deleteBlock('late');
      await wait(100);
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onError);
      error.mockRestore();
      await cleanup();
    }
  });

  test.each([
    ['Backspace', 'joined'],
    ['``` ', 'replaced'],
    ['Turn into code', 'converted'],
    ['Backspace on an empty first line', 'emptied'],
    ['Backspace on an empty line above an image', 'above an image'],
    ['typing over a range', 'deleted'],
  ])('%s in a canvas text block keeps the card', async (_, how) => {
    const cleanup = await setupEditor('edgeless');
    try {
      addNote(doc);
      const [surface] = doc.getModelsByFlavour('affine:surface');
      const text = doc.addBlock(
        'affine:edgeless-text',
        { xywh: '[0,0,300,100]' },
        surface
      );
      const [one, two, three] = ['one', 'two', 'three'].map(value =>
        doc.addBlock('affine:paragraph', { text: new Text(value) }, text)
      );
      const { spaceDoc } = doc;
      spaceDoc.transact(() => {
        const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
        [two, three].forEach(line => {
          const id = `card-of-${line}`;
          blocks.set(
            id,
            new Y.Map<unknown>([
              ['sys:id', id],
              ['sys:flavour', flavour],
              ['sys:version', 1],
              ['sys:children', new Y.Array()],
            ])
          );
          (blocks.get(line)!.get('sys:children') as Y.Array<string>).push([id]);
        });
      }, 'remote');
      await wait(100);
      // Key events only reach a page that has focus.
      await userEvent.click(document.body);
      const { std } = editor.host!;
      const gfx = std.get(GfxControllerIdentifier);
      gfx.selection.set({ elements: [text], editing: true });
      await wait(100);
      const at = async (blockId: string, index: number) => {
        const line = editor.host!.view.getBlock(blockId)!;
        line.querySelector<HTMLElement>('.inline-editor')!.focus();
        await wait(50);
        const from = { blockId, index, length: 0 };
        std.selection.setGroup('note', [
          std.selection.create(TextSelection, { from, to: null }),
        ]);
        await wait(50);
      };
      const tree = () =>
        doc
          .getModelById(text)!
          .children.map(child => `${child.flavour}:${child.text ?? ''}`);
      if (how === 'replaced') {
        await at(two, 0);
        await userEvent.keyboard('``` ');
        await wait(100);
        expect(tree()).toEqual([
          'affine:paragraph:one',
          'affine:code:',
          'affine:paragraph:two',
          'affine:paragraph:three',
        ]);
        const line = doc.getModelById(text)!.children[2];
        expect(doc.getParent(`card-of-${two}`)?.id).toBe(line.id);
        return;
      }
      if (how === 'converted') {
        await at(two, 0);
        std.command.exec(updateBlockType, {
          flavour: 'affine:code',
          props: {},
        });
        await wait(100);
        expect(tree()).toContain('affine:code:two');
        expect(doc.hasBlock(two)).toBe(false);
        expect(doc.getParent(`card-of-${two}`)?.id).toBe(text);
        return;
      }
      if (how === 'emptied' || how === 'above an image') {
        const beside = how === 'above an image';
        if (beside) doc.addBlock('affine:image', {}, text, 2);
        doc.deleteBlock(one);
        doc.updateBlock(two, { text: new Text() });
        await wait(100);
        await at(two, 0);
        await userEvent.keyboard('{Backspace}');
        await wait(100);
        expect(doc.hasBlock(two)).toBe(false);
        expect(tree()).toContain('affine:paragraph:three');
        // An image does not show nested blocks, so it must not take the card.
        expect(doc.getParent(`card-of-${two}`)?.id).toBe(beside ? text : three);
        return;
      }
      if (how === 'deleted') {
        await at(one, 0);
        const range = std.selection.create(TextSelection, {
          from: { blockId: one, index: 1, length: 2 },
          to: { blockId: three, index: 0, length: 1 },
        });
        std.selection.setGroup('note', [range]);
        std.range.syncTextSelectionToRange(range);
        await wait(50);
        await userEvent.keyboard('X');
        await wait(100);
        expect(tree()).toEqual(['affine:paragraph:oXhree']);
        expect(doc.getModelById(one)!.children.map(child => child.id)).toEqual([
          `card-of-${two}`,
          `card-of-${three}`,
        ]);
        return;
      }
      await at(two, 0);
      await userEvent.keyboard('{Backspace}');
      await wait(100);
      expect(doc.getModelById(one)?.text?.toString()).toBe('onetwo');
      expect(doc.getParent(`card-of-${two}`)?.id).toBe(one);
      await at(one, 6);
      await userEvent.keyboard('{Delete}');
      await wait(100);
      expect(doc.getModelById(one)?.text?.toString()).toBe('onetwothree');
      expect(doc.getParent(`card-of-${three}`)?.id).toBe(one);
    } finally {
      await cleanup();
    }
  });
});
