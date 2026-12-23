import { snapshotMiddleware } from '@affine-ext/host/snapshot';
import {
  convertToDatabase,
  initDatabaseBlock,
} from '@blocksuite/affine/blocks/database';
import { deleteTextCommand } from '@blocksuite/affine/inlines/preset';
import { AffineSchemas } from '@blocksuite/affine/schemas';
import { replaceSelectedTextWithBlocksCommand } from '@blocksuite/affine/shared/commands';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import { updateBlockType } from '@blocksuite/affine-block-note';
import type {
  DatabaseBlockModel,
  ParagraphBlockModel,
} from '@blocksuite/affine-model';
import { replaceIdMiddleware } from '@blocksuite/affine-shared/adapters';
import { BlockSelection, TextSelection } from '@blocksuite/std';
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
