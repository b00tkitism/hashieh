import type { NoteBlockModel } from '@blocksuite/affine/model';
import {
  ToolbarContext,
  ToolbarModuleIdentifier,
  ToolbarRegistryIdentifier,
} from '@blocksuite/affine/shared/services';
import { BlockSelection, SurfaceSelection } from '@blocksuite/std';
import { type BlockModel, Text } from '@blocksuite/store';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { duplicateCodeBlock } from '../../../../affine/blocks/code/src/code-toolbar/utils.js';
import { defaultSlashMenuConfig } from '../../../../affine/widgets/slash-menu/src/config.js';
import { wait } from '../utils/common.js';
import { addNote } from '../utils/edgeless.js';
import { getRecord, installRecords, setRecord } from '../utils/records.js';
import { setupEditor } from '../utils/setup.js';

type Action = {
  id: string;
  run?: (ctx: ToolbarContext) => void;
  actions?: Action[];
};

/** Run a toolbar action as its button does. */
function runAction(toolbar: string, id: string) {
  const { config } = editor.std.get(ToolbarModuleIdentifier(toolbar));
  const find = (actions: Action[]): Action | undefined => {
    for (const action of actions) {
      if (action.run && action.id.split('.').at(-1) === id) return action;
      const found = find(action.actions ?? []);
      if (found) return found;
    }
    return;
  };
  const action = find(config.actions as unknown as Action[]);
  expect(action, `${toolbar} ${id}`).toBeTruthy();
  action!.run!(new ToolbarContext(editor.std));
}

describe('plugin records and page toolbars', () => {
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

  const url = 'https://github.com/toeverything/AFFiNE/pull/1';
  const reference = { reference: { type: 'LinkedPage', pageId: 'other' } };

  const views: Array<[string, string, string, string?]> = [
    ['affine:reference', 'card', 'affine:embed-linked-doc'],
    ['affine:reference', 'embed', 'affine:embed-synced-doc'],
    ['affine:link', 'card', 'affine:bookmark', 'https://example.com'],
    [
      'affine:link',
      'embed',
      'affine:embed-youtube',
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ],
  ];
  test.each(views)(
    '%s to %s view keeps records',
    async (toolbar, view, flavour, link) => {
      collection.createDoc('other').getStore().load();
      const text = link
        ? new Text([{ insert: link, attributes: { link } }])
        : new Text([{ insert: ' ', attributes: reference as never }]);
      const id = doc.addBlock('affine:paragraph', { text }, note);
      setRecord(doc, id, 'kept');
      doc.captureSync();
      const element = await vi.waitFor(() => {
        const found = editor.std.view
          .getBlock(id)
          ?.querySelector(link ? 'affine-link' : 'affine-reference');
        expect(found).toBeTruthy();
        return found!;
      });
      editor.std.get(ToolbarRegistryIdentifier).message$.value = {
        flavour: toolbar,
        element,
        setFloating: () => {},
      };
      runAction(toolbar, view);

      expect(note.children.map(child => child.flavour)).toEqual([flavour]);
      const [card] = note.children;
      expect(getRecord(doc, card.id)).toBe('kept');
      expect(getRecord(doc, id)).toBeUndefined();
      doc.undo();
      expect(note.children.map(child => child.id)).toEqual([id]);
      expect(getRecord(doc, id)).toBe('kept');
      expect(getRecord(doc, card.id)).toBeUndefined();
    }
  );

  test.each(views)(
    '%s to %s view keeps the lines below it',
    async (toolbar, view, flavour, link) => {
      collection.createDoc('other').getStore().load();
      const text = link
        ? new Text([{ insert: link, attributes: { link } }])
        : new Text([{ insert: ' ', attributes: reference as never }]);
      const id = doc.addBlock('affine:paragraph', { text }, note);
      const nested = doc.addBlock('affine:paragraph', {}, id);
      doc.captureSync();
      const element = await vi.waitFor(() => {
        const found = editor.std.view
          .getBlock(id)
          ?.querySelector(link ? 'affine-link' : 'affine-reference');
        expect(found).toBeTruthy();
        return found!;
      });
      editor.std.get(ToolbarRegistryIdentifier).message$.value = {
        flavour: toolbar,
        element,
        setFloating: () => {},
      };
      runAction(toolbar, view);

      expect(note.children.map(child => child.flavour)).toEqual([
        flavour,
        'affine:paragraph',
      ]);
      expect(note.children[1].id).toBe(nested);
      doc.undo();
      expect(note.children.map(child => child.id)).toEqual([id]);
      expect(doc.getParent(nested)?.id).toBe(id);
    }
  );

  test('a link among other text keeps the records on its paragraph', async () => {
    const text = new Text([
      { insert: 'see ' },
      { insert: 'this', attributes: { link: 'https://example.com' } },
    ]);
    const id = doc.addBlock('affine:paragraph', { text }, note);
    setRecord(doc, id, 'kept');
    const element = await vi.waitFor(() => {
      const found = editor.std.view.getBlock(id)?.querySelector('affine-link');
      expect(found).toBeTruthy();
      return found!;
    });
    editor.std.get(ToolbarRegistryIdentifier).message$.value = {
      flavour: 'affine:link',
      element,
      setFloating: () => {},
    };
    runAction('affine:link', 'card');
    const [paragraph, card] = note.children;
    expect(paragraph.id).toBe(id);
    expect(getRecord(doc, id)).toBe('kept');
    expect(getRecord(doc, card.id)).toBeUndefined();
  });

  async function expectCopy(id: string, duplicate: () => void) {
    setRecord(doc, id, 'kept');
    doc.captureSync();
    await vi.waitFor(() =>
      expect(editor.std.view.getBlock(id)?.isConnected).toBe(true)
    );
    editor.std.selection.setGroup('note', [
      editor.std.selection.create(BlockSelection, { blockId: id }),
    ]);
    duplicate();
    const copy = await vi.waitFor(() => {
      const copies = note.children.filter(child => child.id !== id);
      expect(copies).toHaveLength(1);
      return copies[0];
    });
    await vi.waitFor(() => expect(getRecord(doc, copy.id)).toBe('kept'));
    expect(copy.flavour).toBe(doc.getModelById(id)!.flavour);
    setRecord(doc, copy.id, 'edited');
    expect(getRecord(doc, id)).toBe('kept');

    // The copy and its records are one Undo step.
    doc.undo();
    expect(note.children.map(child => child.id)).toEqual([id]);
    expect(getRecord(doc, copy.id)).toBeUndefined();
  }

  test.each([
    ['affine:image', { sourceId: 'x' }],
    ['affine:attachment', { name: 'a.pdf', type: 'application/pdf', size: 1 }],
    ['affine:bookmark', { url: 'https://example.com' }],
    ['affine:embed-github', { url }],
    ['affine:embed-html', { html: '<p></p>' }],
    ['affine:embed-iframe', { url: 'https://example.com' }],
    ['affine:embed-linked-doc', { pageId: 'other' }],
    ['affine:embed-synced-doc', { pageId: 'other' }],
  ])('Duplicate on %s copies records', async (flavour, props) => {
    collection.createDoc('other').getStore().load();
    const id = doc.addBlock(flavour as never, props as never, note);
    await expectCopy(id, () => runAction(flavour, 'duplicate'));
  });

  test('Duplicate on a code block copies records', async () => {
    const id = doc.addBlock('affine:code', { text: new Text('a') }, note);
    await expectCopy(id, () => {
      duplicateCodeBlock(doc.getModelById(id) as never);
    });
  });

  test.each(['toolbar', 'slash menu'])(
    'Duplicate on a paragraph from the %s copies records',
    async menu => {
      const text = new Text('text');
      const id = doc.addBlock('affine:paragraph', { text }, note);
      await expectCopy(id, () => {
        if (menu === 'toolbar') {
          runAction('affine:note', 'duplicate');
          return;
        }
        const model = doc.getModelById(id)!;
        const { items } = defaultSlashMenuConfig;
        const item = (
          typeof items === 'function'
            ? items({ std: editor.std, model })
            : items
        ).find(({ name }) => name === 'Duplicate')!;
        if (!('action' in item)) throw new Error('Duplicate has no action');
        item.action({ std: editor.std, model });
      });
    }
  );
});

test('Duplicate as note copies the records of the other document', async () => {
  const cleanup = await setupEditor('edgeless');
  const uninstall = installRecords(editor.std);
  try {
    const other = collection.createDoc('other').getStore();
    let source = '';
    other.load(() => {
      const root = other.addBlock('affine:page', { title: new Text() });
      other.addBlock('affine:surface', {}, root);
      const page = other.addBlock('affine:note', {}, root);
      const text = new Text('text');
      source = other.addBlock('affine:paragraph', { text }, page);
    });
    setRecord(other, source, 'kept');
    const [surface] = doc.getModelsByFlavour('affine:surface');
    const id = doc.addBlock(
      'affine:embed-synced-doc',
      { pageId: 'other', xywh: '[0,0,400,200]' },
      surface
    );
    await wait();
    editor.std.selection.setGroup('gfx', [
      editor.std.selection.create(SurfaceSelection, id, [id], false),
    ]);
    const registry = editor.std.get(ToolbarRegistryIdentifier);
    registry.flavour$.value = 'affine:surface:embed-synced-doc';
    registry.elementsMap$.value = new Map([
      [registry.flavour$.value, [doc.getModelById(id) as never]],
    ]);
    runAction('affine:surface:embed-synced-doc', 'duplicate-as-note');
    const copy = await vi.waitFor(() => {
      const [copied] = doc.getModelsByFlavour(
        'affine:note'
      ) as NoteBlockModel[];
      const paragraph = copied?.children.find(
        child => child.text?.toString() === 'text'
      );
      expect(paragraph).toBeTruthy();
      return paragraph!;
    });
    await vi.waitFor(() => expect(getRecord(doc, copy.id)).toBe('kept'));
  } finally {
    uninstall();
    await cleanup();
  }
});
