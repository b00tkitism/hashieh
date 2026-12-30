import { insertLatexBlockCommand } from '@blocksuite/affine/blocks/latex';
import { NoteDisplayMode } from '@blocksuite/affine/model';
import { replaceSelectedTextWithBlocksCommand } from '@blocksuite/affine/shared/commands';
import type { SlashMenuActionItem } from '@blocksuite/affine/widgets/slash-menu';
import { TextSelection } from '@blocksuite/std';
import { type BlockModel, Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';

import { BookmarkSlashMenuConfigIdentifier } from '../../../../affine/blocks/bookmark/src/configs/slash-menu.js';
import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { getRecord, installRecords, setRecord } from '../utils/records.js';
import { setupEditor } from '../utils/setup.js';

describe('plugin records while editing text', () => {
  let note: BlockModel;

  beforeEach(async () => {
    const cleanup = await setupEditor('page');
    const uninstall = installRecords(editor.std);
    note = doc.getModelById(addNote(doc))!;
    doc.deleteBlock(note.children[0]);
    return async () => {
      uninstall();
      await cleanup();
    };
  });

  async function add(
    text: string,
    props: object = {},
    parent: BlockModel | string = note,
    flavour = 'affine:paragraph'
  ) {
    const id = doc.addBlock(
      flavour,
      { text: new Text(text), ...props },
      parent
    );
    await vi.waitFor(() =>
      expect(
        editor.std.view.getBlock(id)?.querySelector('rich-text')
      ).toBeTruthy()
    );
    doc.resetHistory();
    return id;
  }

  async function select(
    from: [id: string, index: number, length?: number],
    to?: [id: string, length: number]
  ) {
    const block = editor.std.view.getBlock(from[0])!;
    // Key events only reach an editor that has focus.
    await page.elementLocator(block.querySelector('rich-text')!).click();
    const { selection } = editor.std;
    const range = selection.create(TextSelection, {
      from: { blockId: from[0], index: from[1], length: from[2] ?? 0 },
      to: to ? { blockId: to[0], index: 0, length: to[1] } : null,
    });
    selection.setGroup('note', [range]);
    editor.host!.range.syncTextSelectionToRange(range);
    await wait(50);
    return range;
  }

  async function press(keys: string) {
    await userEvent.keyboard(keys);
    await wait(50);
  }

  const lines = (parent: BlockModel = note) =>
    parent.children.map(child => child.text?.toString());

  describe('Enter at the start of a line', () => {
    test('keeps records with the text', async () => {
      const id = await add('text');
      setRecord(doc, id, 'kept');
      doc.resetHistory();
      await select([id, 0]);
      await press('{Enter}');
      expect(lines()).toEqual(['', 'text']);
      const [blank, moved] = note.children;
      expect(getRecord(doc, moved.id)).toBe('kept');
      expect(getRecord(doc, blank.id)).toBeUndefined();
      // The block keeps its identity, so links and other devices still find it.
      expect(moved.id).toBe(id);

      await press('X');
      expect(lines()).toEqual(['', 'Xtext']);
      while (doc.canUndo) doc.undo();
      expect(note.children.map(child => child.id)).toEqual([id]);
      expect(lines()).toEqual(['text']);
      expect(getRecord(doc, id)).toBe('kept');
    });

    test('Backspace on the blank line above deletes nothing else', async () => {
      const above = await add('above');
      const id = await add('text');
      setRecord(doc, id, 'kept');
      await select([id, 0]);
      await press('{Enter}');
      await select([note.children[1].id, 0]);
      await press('{Backspace}');
      expect(note.children.map(child => child.id)).toEqual([above, id]);
      expect(getRecord(doc, id)).toBe('kept');
    });

    test('replaces selected text at the start', async () => {
      const id = await add('old text', { type: 'h2' });
      setRecord(doc, id, 'kept');
      await select([id, 0, 4]);
      await press('{Enter}');
      expect(lines()).toEqual(['', 'text']);
      expect(note.children.map(child => child.props)).toMatchObject([
        { type: 'h2' },
        { type: 'h2' },
      ]);
      expect(getRecord(doc, note.children[1].id)).toBe('kept');
      await press('X');
      expect(lines()).toEqual(['', 'Xtext']);
    });

    test('keeps nested lines below the text', async () => {
      const id = await add('text');
      const child = await add('child', {}, id);
      setRecord(doc, id, 'kept');
      await select([id, 0]);
      await press('{Enter}');
      expect(lines()).toEqual(['', 'text']);
      expect(note.children[1].children.map(({ id }) => id)).toEqual([child]);
      expect(getRecord(doc, note.children[1].id)).toBe('kept');
    });

    test('keeps a collapsed heading with its section', async () => {
      const id = await add('title', { type: 'h1', collapsed: true });
      await add('body');
      setRecord(doc, id, 'kept');
      await select([id, 0]);
      await press('{Enter}');
      expect(lines()).toEqual(['', 'title', 'body']);
      expect(note.children[1].props).toMatchObject({ collapsed: true });
      expect(getRecord(doc, note.children[1].id)).toBe('kept');
    });

    test.each([
      ['without children', false, false],
      ['with children', true, false],
      ['with collapsed children', true, true],
    ])('keeps records of a list item %s', async (_, nested, collapsed) => {
      const props = { type: 'todo', checked: true, collapsed };
      const id = await add('text', props, note, 'affine:list');
      const child =
        nested && doc.addBlock('affine:list', { text: new Text('child') }, id);
      setRecord(doc, id, 'kept');
      await wait(50);
      await select([id, 0]);
      await press('{Enter}');
      expect(lines()).toEqual(['', 'text']);
      const [blank, moved] = note.children;
      expect(blank.props).toMatchObject({ type: 'todo', checked: false });
      expect(blank.children).toEqual([]);
      expect(moved.props).toMatchObject(props);
      expect(moved.children.map(({ id }) => id)).toEqual(child ? [child] : []);
      expect(getRecord(doc, moved.id)).toBe('kept');
      expect(getRecord(doc, blank.id)).toBeUndefined();
      await press('X');
      expect(lines()).toEqual(['', 'Xtext']);
    });

    test('keeps records of a line in a callout', async () => {
      const callout = doc.addBlock('affine:callout', {}, note);
      const id = await add('text', {}, callout);
      setRecord(doc, id, 'kept');
      doc.captureSync();
      await select([id, 0]);
      await press('{Enter}');
      const parent = doc.getModelById(callout)!;
      expect(lines(parent)).toEqual(['', 'text']);
      expect(getRecord(doc, parent.children[1].id)).toBe('kept');
      expect(getRecord(doc, parent.children[0].id)).toBeUndefined();
      await press('X');
      expect(lines(parent)).toEqual(['', 'Xtext']);
    });

    test('keeps numbered items in order', async () => {
      const ids: string[] = [];
      for (const order of [4, 5, 6]) {
        const props = { type: 'numbered', order };
        ids.push(await add(`item ${order}`, props, note, 'affine:list'));
      }
      setRecord(doc, ids[1], 'kept');
      await select([ids[1], 0]);
      await press('{Enter}');
      expect(lines()).toEqual(['item 4', '', 'item 5', 'item 6']);
      expect(
        note.children.map(child => (child.props as { order?: number }).order)
      ).toEqual([4, 5, 6, 7]);
      expect(getRecord(doc, note.children[2].id)).toBe('kept');

      await select([ids[0], 0]);
      await press('{Enter}');
      expect(
        note.children.map(child => (child.props as { order?: number }).order)
      ).toEqual([4, 5, 6, 7, 8]);
    });

    test('in the middle leaves records on the first part', async () => {
      const id = await add('text');
      setRecord(doc, id, 'kept');
      await select([id, 2]);
      await press('{Enter}');
      expect(lines()).toEqual(['te', 'xt']);
      expect(getRecord(doc, note.children[0].id)).toBe('kept');
    });
  });

  test('typing over several lines keeps the records of the text that remains', async () => {
    const upper = await add('one');
    const middle = await add('two');
    const lower = await add('three');
    setRecord(doc, middle, 'deleted');
    setRecord(doc, lower, 'kept');
    doc.captureSync();
    await select([upper, 0, 3], [lower, 2]);
    await press('X');
    expect(lines()).toEqual(['Xree']);
    expect(getRecord(doc, note.children[0].id)).toBe('kept');
    doc.undo();
    expect(lines()).toEqual(['one', 'two', 'three']);
    expect(getRecord(doc, lower)).toBe('kept');
    expect(getRecord(doc, upper)).toBeUndefined();
  });

  test('typing over text that runs into another note keeps both notes whole', async () => {
    const upper = await add('one');
    await add('two');
    const other = doc.getModelById(addNote(doc))!;
    const lower = other.children[0].id;
    doc.updateBlock(lower, { text: new Text('three') });
    const rest = await add('four', {}, other);
    setRecord(doc, lower, 'kept');
    doc.captureSync();
    await select([upper, 1, 2], [lower, 2]);
    await press('X');
    expect(lines()).toEqual(['oXree']);
    expect(other.children.map(child => child.id)).toEqual([rest]);
    expect(getRecord(doc, upper)).toBe('kept');
    doc.undo();
    expect(lines()).toEqual(['one', 'two']);
    expect(lines(other)).toEqual(['three', 'four']);

    await wait(50);

    // Delete goes through another command.
    await select([upper, 1, 2], [lower, 2]);
    await press('{Backspace}');
    expect(lines()).toEqual(['oree']);
    expect(other.children.map(child => child.id)).toEqual([rest]);
  });

  test('typing over text up to the only line of another note removes that note', async () => {
    const upper = await add('Hello');
    const other = doc.getModelById(addNote(doc))!;
    const lower = other.children[0].id;
    doc.updateBlock(lower, { text: new Text('World') });
    const nested = await add('nested', {}, lower);
    doc.captureSync();

    // A nested line was not selected, so the note still has something to show.
    await select([upper, 3, 2], [lower, 3]);
    await press('X');
    expect(lines()).toEqual(['HelXld']);
    expect(other.children.map(child => child.id)).toEqual([nested]);
    doc.undo();
    await wait(50);

    doc.deleteBlock(nested);
    doc.captureSync();
    await select([upper, 3, 2], [lower, 3]);
    await press('X');
    expect(lines()).toEqual(['HelXld']);
    expect(doc.hasBlock(other.id)).toBe(false);
    doc.undo();
    expect(doc.getModelById(other.id)!.children.map(({ id }) => id)).toEqual([
      lower,
    ]);
  });

  describe('inserting a block on a blank line', () => {
    // One command, and one item that asks for a link first.
    const inserts: Array<[string, (model: BlockModel) => Promise<void>]> = [
      [
        'an equation',
        async model => {
          editor.std.command.exec(insertLatexBlockCommand, {
            selectedModels: [model],
            place: 'after',
            removeEmptyLine: true,
            latex: 'x',
          });
        },
      ],
      [
        'a link',
        async model => {
          const { items } = editor.std.get(BookmarkSlashMenuConfigIdentifier);
          const [item] = items as SlashMenuActionItem[];
          item.action({ std: editor.std, model });
          const modal = document.querySelector('embed-card-create-modal')!;
          await modal.updateComplete;
          modal.input.value = 'https://example.com';
          modal
            .querySelector<HTMLElement>('.save')!
            .removeAttribute('disabled');
          modal.querySelector<HTMLElement>('.save')!.click();
        },
      ],
    ];

    test.each(inserts)('%s takes over its records', async (_, insert) => {
      await add('above');
      const id = await add('');
      setRecord(doc, id, 'kept');
      doc.captureSync();
      await insert(doc.getModelById(id)!);
      await wait(50);
      expect(doc.hasBlock(id)).toBe(false);
      expect(note.children).toHaveLength(2);
      expect(getRecord(doc, note.children[1].id)).toBe('kept');
      doc.undo();
      expect(note.children.at(-1)!.id).toBe(id);
      expect(getRecord(doc, id)).toBe('kept');
    });

    test.each(inserts)(
      '%s keeps the lines nested under it',
      async (_, insert) => {
        const id = await add('');
        const child = await add('child', {}, id);
        await insert(doc.getModelById(id)!);
        await wait(50);
        expect(note.children).toHaveLength(2);
        expect(note.children[0].children.map(({ id }) => id)).toEqual([child]);
      }
    );

    test.each(inserts)('%s leaves a line with text', async (_, insert) => {
      const id = await add('text');
      setRecord(doc, id, 'kept');
      await insert(doc.getModelById(id)!);
      await wait(50);
      expect(note.children).toHaveLength(2);
      expect(getRecord(doc, id)).toBe('kept');
      expect(getRecord(doc, note.children[1].id)).toBeUndefined();
    });
  });

  describe('an AI answer that replaces selected text', () => {
    function answer(...parts: Array<[flavour: string, text: string]>) {
      const fragment = collection.createDoc().getStore();
      fragment.load();
      const root = fragment.addBlock('affine:page', {});
      const target = fragment.addBlock('affine:note', {}, root);
      return parts.map(([flavour, text]) =>
        fragment.getModelById(
          fragment.addBlock(flavour, { text: new Text(text) }, target)
        )!
      );
    }

    function replace(textSelection: TextSelection, blocks: BlockModel[]) {
      editor.std.command.exec(replaceSelectedTextWithBlocksCommand, {
        textSelection,
        blocks,
      });
    }

    test('of one line joins the ends and keeps the records of the first', async () => {
      const [upper, middle, lower] = [
        await add('Hello'),
        await add('two'),
        await add('World'),
      ];
      setRecord(doc, upper, 'upper');
      setRecord(doc, middle, 'deleted');
      setRecord(doc, lower, 'lower');
      doc.captureSync();
      const range = await select([upper, 3, 2], [lower, 3]);
      replace(range, answer(['affine:paragraph', '111']));
      expect(lines()).toEqual(['Hel111ld']);
      expect(getRecord(doc, upper)).toBe('upper');
      doc.undo();
      expect(lines()).toEqual(['Hello', 'two', 'World']);
      expect(getRecord(doc, lower)).toBe('lower');
    });

    test('of several lines keeps records and format of the last one', async () => {
      const upper = await add('Hello');
      const lower = await add('', {
        type: 'h2',
        text: new Text([
          { insert: 'Wor' },
          { insert: 'ld', attributes: { bold: true } as never },
        ]),
      });
      setRecord(doc, lower, 'lower');
      const range = await select([upper, 3, 2], [lower, 3]);
      replace(
        range,
        answer(
          ['affine:paragraph', '111'],
          ['affine:code', 'code'],
          ['affine:paragraph', '222']
        )
      );
      expect(lines()).toEqual(['Hel111', 'code', '222ld']);
      const last = note.children[2];
      expect(last.props).toMatchObject({ type: 'h2' });
      expect(last.text!.toDelta()).toEqual([
        { insert: '222' },
        { insert: 'ld', attributes: { bold: true } },
      ]);
      expect(getRecord(doc, last.id)).toBe('lower');
      expect(getRecord(doc, upper)).toBeUndefined();
    });

    test('leaves the lines outside the selection alone', async () => {
      const upper = await add('Hello');
      const parent = await add('parent');
      const lower = await add('World', {}, parent);
      const below = await add('below', {}, lower);
      const after = await add('after');
      const range = await select([upper, 3, 2], [lower, 3]);
      replace(
        range,
        answer(['affine:paragraph', '111'], ['affine:code', 'code'])
      );
      expect(lines()).toEqual(['Hel111', 'code', 'ld', 'after']);
      expect(note.children[3].id).toBe(after);
      expect(doc.getParent(below)?.text?.toString()).toBe('ld');
    });

    test('in a nested line comes before the rest of that line', async () => {
      const upper = await add('Hello');
      const lower = await add('World', {}, upper);
      setRecord(doc, lower, 'lower');
      const range = await select([upper, 3, 2], [lower, 3]);
      replace(
        range,
        answer(['affine:paragraph', '111'], ['affine:code', 'code'])
      );
      expect(lines()).toEqual(['Hel111', 'code', 'ld']);
      expect(getRecord(doc, note.children[2].id)).toBe('lower');
    });

    test('in a nested line keeps the lines below it in order', async () => {
      const upper = await add('Hello');
      await add('one', {}, upper);
      const lower = await add('two end', {}, upper);
      const nested = await add('nested', {}, lower);
      const below = await add('three', {}, upper);
      const after = await add('after');
      setRecord(doc, below, 'below');
      doc.captureSync();
      replace(
        await select([upper, 3, 2], [lower, 3]),
        answer(['affine:paragraph', '111'], ['affine:paragraph', '222'])
      );
      expect(lines()).toEqual(['Hel111', '222 end', 'three', 'after']);
      expect(lines(note.children[0])).toEqual([]);
      expect(lines(note.children[1])).toEqual(['nested']);
      expect(note.children[2].id).toBe(below);
      expect(getRecord(doc, below)).toBe('below');
      doc.undo();
      expect(lines()).toEqual(['Hello', 'after']);

      // One line joins both ends, so nothing has to move.
      replace(
        await select([upper, 3, 2], [lower, 3]),
        answer(['affine:paragraph', '111'])
      );
      expect(note.children.map(({ id }) => id)).toEqual([upper, after]);
      expect(lines()).toEqual(['Hel111 end', 'after']);
      expect(note.children[0].children.map(({ id }) => id)).toEqual([
        nested,
        below,
      ]);
    });

    test.each([
      ['one line', ['111'], ['Hel111ld']],
      ['two lines', ['111', '222'], ['Hel111', '222ld']],
    ])(
      'of two notes with %s keeps the canvas between them',
      async (_, parts, expected) => {
        const upper = await add('Hello');
        const root = doc.root!;
        const canvas = doc.getModelById(
          addNote(doc, { displayMode: NoteDisplayMode.EdgelessOnly })
        )!;
        doc.updateBlock(canvas.children[0], { text: new Text('canvas only') });
        const middle = doc.getModelById(addNote(doc))!;
        const other = doc.getModelById(addNote(doc))!;
        const lower = other.children[0].id;
        doc.updateBlock(lower, { text: new Text('World') });
        const surface = doc.getModelsByFlavour('affine:surface')[0];
        const frame = doc.addBlock('affine:frame', {}, surface);
        doc.moveBlocks([surface], root, canvas);
        doc.captureSync();
        await wait(50);

        replace(
          await select([upper, 3, 2], [lower, 3]),
          answer(
            ...parts.map((text): [string, string] => ['affine:paragraph', text])
          )
        );
        expect(
          root.children.flatMap(({ flavour, children }) =>
            flavour === 'affine:note'
              ? children.map(child => child.text?.toString())
              : []
          )
        ).toEqual(
          parts.length === 1
            ? [...expected, 'canvas only']
            : [expected[0], 'canvas only', expected[1]]
        );
        expect(doc.hasBlock(middle.id)).toBe(false);
        expect(root.children.map(({ id }) => id)).toEqual(
          expect.arrayContaining([surface.id, canvas.id])
        );
        expect(doc.hasBlock(frame)).toBe(true);
        doc.undo();
        expect(doc.hasBlock(middle.id)).toBe(true);
        expect(lines(doc.getModelById(other.id)!)).toEqual(['World']);
      }
    );
  });
});
