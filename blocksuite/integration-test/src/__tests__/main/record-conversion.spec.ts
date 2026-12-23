import { removeBlockData, replaceBlockData } from '@affine-ext/host/snapshot';
import { EmbedLinkedDocBlockComponent } from '@blocksuite/affine/blocks/embed-doc';
import { listToParagraphCommand } from '@blocksuite/affine/blocks/list';
import { updateBlockType } from '@blocksuite/affine/blocks/note';
import { deleteTextCommand } from '@blocksuite/affine/inlines/preset';
import { BlockSelection, TextSelection } from '@blocksuite/std';
import { type BlockModel, Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { calloutToParagraphCommand } from '../../../../affine/blocks/callout/src/commands/callout-to-paragraph.js';
import { forwardDelete as forwardDeleteInList } from '../../../../affine/blocks/list/src/utils/forward-delete.js';
import { forwardDelete } from '../../../../affine/blocks/paragraph/src/utils/forward-delete.js';
import { mergeWithPrev } from '../../../../affine/blocks/paragraph/src/utils/merge-with-prev.js';
import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import {
  getRecord,
  getRecords,
  installRecords,
  setRecord,
  setRecords,
} from '../utils/records.js';
import { setupEditor } from '../utils/setup.js';

describe('plugin records when a block changes type', () => {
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

  async function add(...texts: string[]) {
    const ids = texts.map(text =>
      doc.addBlock('affine:paragraph', { text: new Text(text) }, note)
    );
    await vi.waitFor(() =>
      ids.forEach(id => expect(editor.std.view.getBlock(id)).toBeTruthy())
    );
    doc.captureSync();
    return ids;
  }

  async function turnInto(
    ids: string[],
    flavour: string,
    props?: Record<string, unknown>
  ) {
    await vi.waitFor(() =>
      ids.forEach(id => expect(editor.std.view.getBlock(id)).toBeTruthy())
    );
    editor.std.selection.setGroup(
      'note',
      ids.map(blockId =>
        editor.std.selection.create(BlockSelection, { blockId })
      )
    );
    editor.std.command.exec(updateBlockType, { flavour, props });
    await wait();
    return note.children.map(({ id }) => id);
  }

  test.each([
    ['affine:list', { type: 'bulleted' }],
    ['affine:list', { type: 'numbered' }],
    ['affine:code', undefined],
    ['affine:latex', undefined],
  ])('Turn into %s %o keeps records', async (flavour, props) => {
    const [id] = await add('text');
    setRecord(doc, id, 'kept');
    doc.captureSync();
    const [converted] = await turnInto([id], flavour, props);
    expect(converted).not.toBe(id);
    expect(note.children.map(child => child.flavour)).toEqual([flavour]);
    expect(getRecord(doc, converted)).toBe('kept');
    expect(getRecord(doc, id)).toBeUndefined();

    doc.undo();
    expect(note.children.map(child => child.id)).toEqual([id]);
    expect(getRecord(doc, id)).toBe('kept');
    expect(getRecord(doc, converted)).toBeUndefined();
    doc.redo();
    expect(getRecord(doc, converted)).toBe('kept');
    expect(getRecord(doc, id)).toBeUndefined();
  });

  test('records survive paragraph, list, code and back, also on another device', async () => {
    const [id] = await add('text');
    setRecord(doc, id, 'kept');
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc.spaceDoc));
    const pending: Uint8Array[] = [];
    doc.spaceDoc.on('update', update => pending.push(update));

    const [list] = await turnInto([id], 'affine:list', { type: 'bulleted' });
    const [code] = await turnInto([list], 'affine:code');
    const [back] = await turnInto([code], 'affine:paragraph', { type: 'text' });
    expect(new Set([id, list, code, back]).size).toBe(4);
    expect(note.children[0].text?.toString()).toBe('text');
    expect(getRecord(doc, back)).toBe('kept');

    // The peer was offline until now.
    pending.forEach(update => Y.applyUpdate(peer, update));
    expect(peer.getMap(`ext:org.example.cards:${back}`).toJSON()).toEqual({
      question: 'kept',
    });
    expect(peer.getMap(`ext:org.example.cards:${id}`).size).toBe(0);
    peer.destroy();
  });

  test('Turn into callout moves records to the paragraph inside it', async () => {
    const [id] = await add('text');
    setRecord(doc, id, 'kept');
    await turnInto([id], 'affine:callout');
    const [callout] = note.children;
    expect(callout.flavour).toBe('affine:callout');
    expect(getRecord(doc, callout.children[0].id)).toBe('kept');
  });

  test('merging blocks into code keeps the records of the first annotated one', async () => {
    const ids = await add('one', 'two', 'three');
    setRecord(doc, ids[1], 'second');
    setRecord(doc, ids[2], 'third');
    const [code] = await turnInto(ids, 'affine:code');
    expect(note.children.map(child => child.text?.toString())).toEqual([
      'one\ntwo\nthree',
    ]);
    expect(getRecord(doc, code)).toBe('second');
  });

  test('the list to paragraph command keeps records and children', async () => {
    const [id] = await add('text');
    const [list] = await turnInto([id], 'affine:list', { type: 'bulleted' });
    const child = doc.addBlock(
      'affine:paragraph',
      { text: new Text('child') },
      list
    );
    setRecord(doc, list, 'kept');
    editor.std.command.exec(listToParagraphCommand, { id: list });
    expect(note.children).toHaveLength(1);
    const [paragraph] = note.children;
    expect(paragraph.flavour).toBe('affine:paragraph');
    expect(paragraph.text?.toString()).toBe('text');
    expect(paragraph.children.map(({ id }) => id)).toEqual([child]);
    expect(getRecord(doc, paragraph.id)).toBe('kept');
  });

  test.each([
    ['- ', 'affine:list', 'bulleted'],
    ['3. ', 'affine:list', 'numbered'],
    ['```js ', 'affine:code', undefined],
  ])('typing "%s" keeps records', async (prefix, flavour, type) => {
    const [id] = await add('text');
    setRecord(doc, id, 'kept');
    await typePrefix(id, prefix);
    const [first, second] = note.children;
    expect(first.flavour).toBe(flavour);
    if (type) expect(first.props).toMatchObject({ type });
    // A code fence leaves the text in a new paragraph below the code block.
    const holder = second ?? first;
    expect(holder.text?.toString()).toBe('text');
    expect(getRecord(doc, holder.id)).toBe('kept');
  });

  test('typing "# " in a list keeps records', async () => {
    const [id] = await add('text');
    const [list] = await turnInto([id], 'affine:list', { type: 'bulleted' });
    setRecord(doc, list, 'kept');
    await typePrefix(list, '# ');
    expect(note.children).toHaveLength(1);
    const [heading] = note.children;
    expect(heading.flavour).toBe('affine:paragraph');
    expect(heading.props).toMatchObject({ type: 'h1' });
    expect(heading.text?.toString()).toBe('text');
    expect(getRecord(doc, heading.id)).toBe('kept');
  });

  test('changing a linked doc card to inline text keeps records', async () => {
    const id = doc.addBlock(
      'affine:embed-linked-doc',
      { pageId: 'doc:home' },
      note
    );
    setRecord(doc, id, 'kept');
    const card = await vi.waitFor(() => {
      const view = editor.std.view.getBlock(id);
      expect(view).toBeInstanceOf(EmbedLinkedDocBlockComponent);
      return view as EmbedLinkedDocBlockComponent;
    });
    card.convertToInline();
    const [paragraph] = note.children;
    expect(paragraph.flavour).toBe('affine:paragraph');
    expect(getRecord(doc, paragraph.id)).toBe('kept');
  });

  function placeCursor(blockId: string, index: number) {
    editor.std.selection.setGroup('note', [
      editor.std.selection.create(TextSelection, {
        from: { blockId, index, length: 0 },
        to: null,
      }),
    ]);
  }

  // Backspace at the start of the lower line, or Delete at the end of the upper.
  const joins: Array<[string, (upper: string, lower: string) => unknown]> = [
    [
      'Backspace',
      (_, lower) => mergeWithPrev(editor.host!, doc.getModelById(lower)!),
    ],
    [
      'Delete',
      upper => {
        placeCursor(upper, doc.getModelById(upper)!.text!.length);
        return forwardDelete(editor.std);
      },
    ],
  ];

  test.each(joins)(
    '%s on a blank line above a block keeps its records',
    async (_, join) => {
      const [blank, id] = await add('', 'text');
      setRecord(doc, id, 'kept');
      doc.captureSync();
      expect(join(blank, id)).toBe(true);
      expect(note.children.map(child => child.text?.toString())).toEqual([
        'text',
      ]);
      expect(getRecord(doc, note.children[0].id)).toBe('kept');
      doc.undo();
      expect(note.children.map(child => child.id)).toEqual([blank, id]);
      expect(getRecord(doc, id)).toBe('kept');
      expect(getRecord(doc, blank)).toBeUndefined();
    }
  );

  test.each(joins)(
    '%s between two annotated blocks keeps the first records',
    async (_, join) => {
      const [first, second] = await add('one', 'two');
      setRecord(doc, first, 'first');
      setRecord(doc, second, 'second');
      join(first, second);
      expect(note.children.map(child => child.text?.toString())).toEqual([
        'onetwo',
      ]);
      expect(getRecord(doc, first)).toBe('first');
      expect(getRecord(doc, second)).toBeUndefined();
    }
  );

  test.each(joins)(
    '%s never mixes in the records that an offline device adds to the first block',
    async (_, join) => {
      const [upper, lower] = await add('', 'text');
      const joined = { question: 'lower Q', answer: 'lower A' };
      doc.transact(() => setRecords(doc, lower, joined));
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc.spaceDoc));
      peer.getMap(`ext:org.example.cards:${upper}`).set('question', 'upper Q');

      join(upper, lower);
      expect(note.children.map(child => child.id)).toEqual([upper]);
      expect(getRecords(doc.spaceDoc, upper)).toEqual(joined);

      const update = Y.encodeStateAsUpdate(peer);
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc.spaceDoc));
      Y.applyUpdate(doc.spaceDoc, update);
      for (const device of [doc.spaceDoc, peer]) {
        expect(getRecords(device, upper)).toEqual({ question: 'upper Q' });
      }
      peer.destroy();
    }
  );

  test.each(joins)(
    'Undo of %s leaves records that another person joined afterwards',
    async (_, join) => {
      const marks = 'ext:org.example.marks';
      const [upper, lower, last] = await add('', 'one', 'two');
      setRecord(doc, lower, 'Q');
      const { spaceDoc } = doc;
      const peer = new Y.Doc();
      const sync = () => {
        const update = Y.encodeStateAsUpdate(peer);
        Y.applyUpdate(peer, Y.encodeStateAsUpdate(spaceDoc));
        Y.applyUpdate(spaceDoc, update);
      };
      sync();
      peer.getMap(`${marks}:${last}`).set('color', 'red');
      sync();
      doc.captureSync();
      join(upper, lower);
      expect(getRecord(doc, upper)).toBe('Q');
      sync();
      // The other person joins the next line. Its text does not matter here.
      peer.transact(() => {
        replaceBlockData(peer, last, upper, true);
        removeBlockData(peer, last);
      });
      sync();

      doc.undo();
      sync();
      expect(note.children.map(child => child.id)).toContain(lower);
      for (const device of [spaceDoc, peer]) {
        expect(getRecords(device, upper)).toEqual({});
        expect(getRecords(device, lower)).toEqual({ question: 'Q' });
        expect(getRecords(device, upper, marks)).toEqual({ color: 'red' });
      }
      peer.destroy();
    }
  );

  test('records of joined text can be copied and joined again', async () => {
    const [first, second, third] = await add('', '', 'text');
    const records = { question: 'Q', answer: 'A' };
    doc.transact(() => setRecords(doc, third, records));
    mergeWithPrev(editor.host!, doc.getModelById(third)!);
    expect(getRecords(doc.spaceDoc, second)).toEqual(records);
    const [list] = await turnInto([second], 'affine:list', {
      type: 'bulleted',
    });
    const back = note.children[1].id;
    expect(list).toBe(first);
    expect(getRecords(doc.spaceDoc, back)).toEqual(records);
    const [paragraph] = (
      await turnInto([back], 'affine:paragraph', { type: 'text' })
    ).slice(1);
    mergeWithPrev(editor.host!, doc.getModelById(paragraph)!);
    expect(note.children.map(child => child.id)).toEqual([first]);
    expect(getRecords(doc.spaceDoc, first)).toEqual(records);
  });

  test.each(joins)(
    '%s on an emptied block drops its records',
    async (_, join) => {
      const [first, emptied] = await add('one', '');
      setRecord(doc, emptied, 'gone');
      join(first, emptied);
      expect(note.children.map(child => child.id)).toEqual([first]);
      expect(getRecord(doc, first)).toBeUndefined();
      expect(getRecord(doc, emptied)).toBeUndefined();
    }
  );

  test('Delete in an empty list item takes over the next item', async () => {
    const [upper, lower] = ['', 'text'].map(text =>
      doc.addBlock('affine:list', { text: new Text(text) }, note)
    );
    setRecord(doc, lower, 'kept');
    placeCursor(upper, 0);
    forwardDeleteInList(editor.std);
    expect(note.children.map(child => child.id)).toEqual([upper]);
    expect(getRecord(doc, upper)).toBe('kept');
  });

  test('Backspace in a callout keeps records', async () => {
    const callout = doc.addBlock('affine:callout', {}, note);
    const [upper, lower] = ['', 'text'].map(text =>
      doc.addBlock('affine:paragraph', { text: new Text(text) }, callout)
    );
    setRecord(doc, lower, 'kept');
    editor.std.command.exec(calloutToParagraphCommand, { id: lower });
    expect(doc.getModelById(callout)!.children.map(({ id }) => id)).toEqual([
      upper,
    ]);
    expect(getRecord(doc, upper)).toBe('kept');
  });

  test('deleting across lines keeps the records of the text that remains', async () => {
    const [upper, middle, lower] = await add('one', 'two', 'three');
    setRecord(doc, middle, 'deleted');
    setRecord(doc, lower, 'kept');
    await wait();
    editor.std.command.exec(deleteTextCommand, {
      textSelection: editor.std.selection.create(TextSelection, {
        from: { blockId: upper, index: 0, length: 3 },
        to: { blockId: lower, index: 0, length: 2 },
      }),
    });
    expect(note.children.map(child => child.text?.toString())).toEqual(['ree']);
    expect(getRecord(doc, note.children[0].id)).toBe('kept');
  });

  test('deleting whole lines deletes their records', async () => {
    const [upper, lower] = await add('one', 'two');
    setRecord(doc, lower, 'deleted');
    await wait();
    editor.std.command.exec(deleteTextCommand, {
      textSelection: editor.std.selection.create(TextSelection, {
        from: { blockId: upper, index: 0, length: 3 },
        to: { blockId: lower, index: 0, length: 3 },
      }),
    });
    expect(note.children.map(child => child.id)).toEqual([upper]);
    expect(getRecord(doc, upper)).toBeUndefined();
  });

  // Type the prefix at the start of the block and run its Markdown shortcut.
  async function typePrefix(id: string, prefix: string) {
    const richText = await vi.waitFor(() => {
      const found = editor.std.view.getBlock(id)?.querySelector('rich-text');
      expect(found?.inlineEditor?.rootElement).toBeTruthy();
      return found!;
    });
    const inlineEditor = richText.inlineEditor!;
    inlineEditor.insertText({ index: 0, length: 0 }, prefix);
    await inlineEditor.waitForUpdate();
    const shortcut = richText.markdownMatches.find(({ pattern }) =>
      pattern.test(prefix)
    )!;
    shortcut.action({
      inlineEditor,
      prefixText: prefix,
      inlineRange: { index: prefix.length, length: 0 },
      pattern: shortcut.pattern,
      undoManager: richText.undoManager,
    });
    await wait();
  }
});
