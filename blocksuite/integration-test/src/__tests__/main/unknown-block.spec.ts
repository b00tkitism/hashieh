import { snapshotMiddleware } from '@affine-ext/host/snapshot';
import { deleteTextCommand } from '@blocksuite/affine/inlines/preset';
import { AffineSchemas } from '@blocksuite/affine/schemas';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import { updateBlockType } from '@blocksuite/affine-block-note';
import type { ParagraphBlockModel } from '@blocksuite/affine-model';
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
    const { selection, command } = editor.host!;
    const range = selection.create(TextSelection, {
      from: { blockId: first, index: 2, length: 3 },
      to: { blockId: last, index: 0, length: 2 },
    });
    selection.setGroup('note', [range]);
    await wait(50);
    doc.captureSync();
    command.exec(deleteTextCommand, { textSelection: range });
    expect(doc.getModelById(first)!.text?.toString()).toBe('fist');
    expect(doc.getModelById(fallback)).toBeNull();
    expect(cards()).toEqual([{ ...saved, parent: undefined }]);
    doc.undo();
    expect(lines()).toEqual(['first', 'Front', 'last']);
    expect(cards()).toEqual([saved]);
  });

  test('cut and paste carries the card and its records', async () => {
    await caret(fallback, 0);
    const { selection } = editor.host!;
    selection.setGroup('note', [
      selection.create(BlockSelection, { blockId: fallback }),
    ]);
    document.dispatchEvent(
      new ClipboardEvent('cut', { bubbles: true, cancelable: true })
    );
    await vi.waitFor(() => expect(written).toBeDefined());
    await vi.waitFor(() => expect(doc.hasBlock(fallback)).toBe(false));
    expect(cards()).toEqual([]);

    await caret(last, 4);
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
    // Pasting at a caret joins the first pasted line to it.
    const pasted = [{ ...saved, parent: 'lastFront' }];
    await vi.waitFor(() => expect(cards()).toEqual(pasted));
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
