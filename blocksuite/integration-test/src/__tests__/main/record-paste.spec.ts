import {
  BlockComponent,
  BlockSelection,
  BlockViewExtension,
  TextSelection,
} from '@blocksuite/std';
import {
  type BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
  Slice,
  Text,
} from '@blocksuite/store';
import { html } from 'lit';
import { literal } from 'lit/static-html.js';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';

import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { getRecord, installRecords, setRecord } from '../utils/records.js';
import { setupEditor } from '../utils/setup.js';

const flavour = 'org.example.cards:card';
const card = defineBlockSchema({
  flavour,
  metadata: { version: 1, role: 'content', children: [], lazyDefaults: true },
  props: internal => ({ front: '', text: internal.Text() }),
});

class CardView extends BlockComponent {
  override renderBlock() {
    return html`<span contenteditable="false">${this.model.text}</span>`;
  }
}
if (!customElements.get('record-paste-card')) {
  customElements.define('record-paste-card', CardView);
}

// A plugin block is a card inside a paragraph that repeats its text.
describe('pasting the block of a plugin that is present', () => {
  let note: BlockModel;
  let written: ClipboardItem | undefined;

  beforeEach(async () => {
    const cleanup = await setupEditor(
      'page',
      [BlockViewExtension(flavour, literal`record-paste-card`)],
      { storeExtensions: [BlockSchemaExtension(card)] }
    );
    const uninstall = installRecords(editor.std);
    note = doc.getModelById(addNote(doc))!;
    doc.deleteBlock(note.children[0]);
    written = undefined;
    vi.spyOn(navigator.clipboard, 'write').mockImplementation(async items => {
      written = items[0];
    });
    return async () => {
      vi.restoreAllMocks();
      uninstall();
      await cleanup();
    };
  });

  function add(text: string, parent: BlockModel | string = note) {
    return doc.addBlock('affine:paragraph', { text: new Text(text) }, parent);
  }

  function addCard(parent: BlockModel | string = add('Front')) {
    const id = doc.addBlock(
      flavour,
      { front: 'Front', text: new Text('Front') },
      parent
    );
    setRecord(doc, id, 'kept');
    return id;
  }

  async function copy(...ids: string[]) {
    await vi.waitFor(() =>
      ids.forEach(id => expect(editor.std.view.getBlock(id)).toBeTruthy())
    );
    const { selection } = editor.std;
    selection.setGroup(
      'note',
      ids.map(blockId => selection.create(BlockSelection, { blockId }))
    );
    await editor.std.clipboard.copy(
      Slice.fromModels(
        doc,
        ids.map(id => doc.getModelById(id)!)
      )
    );
    await vi.waitFor(() => expect(written).toBeDefined());
  }

  async function paste(id: string, index: number) {
    const rich = await vi.waitFor(() => {
      const found = editor.std.view.getBlock(id)?.querySelector('rich-text');
      expect(found).toBeTruthy();
      return found!;
    });
    await page.elementLocator(rich).click();
    const { selection } = editor.std;
    selection.setGroup('note', [
      selection.create(TextSelection, {
        from: { blockId: id, index, length: 0 },
        to: null,
      }),
    ]);
    await wait(50);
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

  type Line = string | [string, ...Line[]];
  const tree = (model: BlockModel = note): Line[] =>
    model.children.map(child => {
      const name = child.flavour.split(':')[1];
      const text = `${name === 'paragraph' ? '' : `${name}:`}${child.text ?? ''}`;
      return child.children.length ? [text, ...tree(child)] : text;
    });
  const cards = () =>
    doc.getModelsByFlavour(flavour).map(model => ({
      front: (model.props as unknown as { front: string }).front,
      text: model.text?.toString(),
      record: getRecord(doc, model.id),
    }));
  const saved = { front: 'Front', text: 'Front', record: 'kept' };
  const caret = () => editor.std.selection.find(TextSelection)?.from;

  test('inside text keeps that text on the line, and the card whole', async () => {
    const source = doc.getParent(addCard())!;
    const target = add('last');
    await copy(source.id);
    doc.deleteBlock(source);
    doc.captureSync();
    await paste(target, 2);
    expect(tree()).toEqual([['laFrontst', 'card:Front']]);
    expect(cards()).toEqual([saved]);
    expect(caret()).toEqual({ blockId: target, index: 7, length: 0 });
    doc.undo();
    expect(tree()).toEqual(['last']);
    expect(cards()).toEqual([]);
  });

  test('after other lines puts the rest on the line above the card', async () => {
    const above = add('above');
    const source = doc.getParent(addCard())!;
    const target = add('last');
    await copy(above, source.id);
    await paste(target, 2);
    expect(tree()).toEqual([
      'above',
      ['Front', 'card:Front'],
      'laabove',
      ['Frontst', 'card:Front'],
    ]);
    expect(cards()).toEqual([saved, saved]);
  });

  test('on a blank line keeps what is nested there', async () => {
    const source = doc.getParent(addCard())!;
    doc.updateBlock(source, { type: 'h1' });
    const target = add('');
    add('child', target);
    await copy(source.id);
    await paste(target, 0);
    expect(tree()).toEqual([
      ['Front', 'card:Front'],
      ['Front', 'card:Front', 'child'],
    ]);
  });

  test('on its own does not turn into text', async () => {
    const id = addCard();
    const target = add('last');
    await copy(id);
    await paste(target, 2);
    expect(tree()).toEqual([['Front', 'card:Front'], 'last', 'card:Front']);
    expect(cards()).toEqual([saved, saved]);
  });

  test('text selected inside a plugin block is pasted as text', async () => {
    const id = addCard();
    const target = add('last');
    const { std } = editor;
    std.selection.setGroup('note', [
      std.selection.create(TextSelection, {
        from: { blockId: id, index: 1, length: 3 },
        to: null,
      }),
    ]);
    await std.clipboard.copy(Slice.fromModels(doc, [doc.getModelById(id)!]));
    await vi.waitFor(() => expect(written).toBeDefined());
    await paste(target, 2);
    expect(tree()).toEqual([['Front', 'card:Front'], 'laronst']);
    expect(cards()).toEqual([saved]);
  });

  test('a line keeps a nested divider, in order', async () => {
    const source = add('one');
    doc.addBlock('affine:divider', {}, source);
    const target = add('last');
    await copy(source);
    await paste(target, 2);
    expect(tree()).toEqual([
      ['one', 'divider:'],
      ['laonest', 'divider:'],
    ]);

    add('a', source);
    add('b', source);
    await copy(source);
    await paste(target, 0);
    expect(tree()).toEqual([
      ['one', 'divider:', 'a', 'b'],
      // What was nested in the line follows its text.
      ['one', 'divider:', 'a', ['blaonest', 'divider:']],
    ]);
  });

  describe('text of a line with records', () => {
    let source: string;
    beforeEach(() => {
      source = add('Paris is nice');
      setRecord(doc, source, 'kept');
    });

    async function copyText(index: number, length: number) {
      const { std } = editor;
      await vi.waitFor(() => expect(std.view.getBlock(source)).toBeTruthy());
      std.selection.setGroup('note', [
        std.selection.create(TextSelection, {
          from: { blockId: source, index, length },
          to: null,
        }),
      ]);
      const slice = Slice.fromModels(doc, [doc.getModelById(source)!]);
      await std.clipboard.copy(slice);
      await vi.waitFor(() => expect(written).toBeDefined());
    }

    test('takes them along to an empty line, and Undo takes them back', async () => {
      const target = add('');
      await copyText(0, 13);
      doc.captureSync();
      await paste(target, 0);
      expect(tree()).toEqual(['Paris is nice', 'Paris is nice']);
      const [, pasted] = note.children;
      expect(getRecord(doc, pasted.id)).toBe('kept');
      doc.undo();
      expect(tree()).toEqual(['Paris is nice', '']);
      expect(getRecord(doc, note.children[1].id)).toBeUndefined();
      doc.redo();
      expect(getRecord(doc, note.children[1].id)).toBe('kept');
    });

    test('takes nothing along into other text, or as a part', async () => {
      const [target, empty] = [add('last'), add('')];
      await copyText(0, 13);
      await paste(target, 2);
      expect(getRecord(doc, target)).toBeUndefined();
      await copyText(0, 5);
      written = undefined;
      await copyText(0, 5);
      await paste(empty, 0);
      expect(tree()).toEqual(['Paris is nice', 'laParis is nicest', 'Paris']);
      expect(getRecord(doc, note.children[2].id)).toBeUndefined();
    });

    test('takes the place of what an empty line has, until Undo', async () => {
      const target = add('');
      setRecord(doc, target, 'own');
      const pasted = () => getRecord(doc, note.children[1].id);
      await copyText(0, 13);
      doc.captureSync();
      await paste(target, 0);
      expect(pasted()).toBe('kept');
      doc.undo();
      expect(tree()).toEqual(['Paris is nice', '']);
      expect(pasted()).toBe('own');
      doc.redo();
      expect(pasted()).toBe('kept');
    });

    test('without records leaves those of an empty line', async () => {
      const target = add('');
      setRecord(doc, target, 'own');
      source = add('no records');
      await copyText(0, 10);
      await paste(target, 0);
      expect(getRecord(doc, note.children[1].id)).toBe('own');
    });
  });

  test('a table does not receive the text after the caret', async () => {
    const line = add('one');
    const table = doc.addBlock('affine:database', {}, note);
    add('row', table);
    const target = add('last');
    await copy(line, table);
    await paste(target, 2);
    expect(tree()).toEqual([
      'one',
      ['database:', 'row'],
      'laonest',
      ['database:', 'row'],
    ]);
  });
});
