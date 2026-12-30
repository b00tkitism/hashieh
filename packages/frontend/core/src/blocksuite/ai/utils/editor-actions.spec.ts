import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import type { BlockComponent, EditorHost } from '@blocksuite/affine/std';
import {
  type BlockModel,
  BlockSchemaExtension,
  defineBlockSchema,
  type Store,
  Text,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { beforeEach, expect, test, vi } from 'vitest';

import { insertAbove, insertBelow, replace } from './editor-actions';

const id = 'org.example.cards';
const block = (name: string, frames?: 'children'[]) =>
  BlockSchemaExtension(
    defineBlockSchema({
      flavour: `${id}:${name}`,
      metadata: {
        version: 1,
        role: 'content',
        children: [],
        mirror: 'affine:paragraph',
        ...(frames && { frames }),
      },
      props: internal => ({ text: internal.Text() }),
    })
  );
const extensions = [
  ...getStoreManager().config.init().value.get('store'),
  block('card'),
  block('box', ['children']),
];

let store: Store;
let note: string;
beforeEach(() => {
  // The Markdown adapter checks links against the address of the page.
  vi.stubGlobal('location', { origin: 'https://example.com' });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  const collection = new TestWorkspace({ id: 'test' });
  collection.meta.initialize();
  store = collection.createDoc('page0').getStore({ extensions });
  store.load();
  const root = store.addBlock('affine:page', { title: new Text('') });
  note = store.addBlock('affine:note', {}, root);
  return () => vi.unstubAllGlobals();
});

const line = (text: string, parent = note) =>
  store.addBlock('affine:paragraph', { text: new Text(text) }, parent);
/** The view of a block and those around it. */
const view = (model: BlockModel | null): BlockComponent | null =>
  model &&
  ({ model, parentComponent: view(store.getParent(model)) } as BlockComponent);
const tree = (root = note, depth = 0): string[] =>
  store
    .getModelById(root)!
    .children.flatMap(({ id, flavour, yBlock }) => [
      '  '.repeat(depth) +
        (flavour === 'affine:paragraph' ? '' : `${flavour.split(':')[1]}: `) +
        String(yBlock.get('prop:text')),
      ...tree(id, depth + 1),
    ]);

test.each([
  ['card', ['Answer', 'one'], ['head', '  card: head', '  Answer', '  one']],
  ['box', ['Answer'], ['head', '  box: head', '  one', 'Answer']],
])(
  'an answer goes beside a selected %s, not into the line around it',
  async (name, replaced, below) => {
    line('above');
    const mirror = line('head');
    const selected = store.addBlock(
      `${id}:${name}` as never,
      { text: new Text('head') },
      mirror
    );
    line('one', mirror);
    line('below');
    const model = store.getModelById(selected)!;
    const host = {
      store,
      updateComplete: Promise.resolve(true),
    } as EditorHost;
    const element = view(model)!;
    const run = async (action: () => Promise<void>, expected: string[]) => {
      const before = tree();
      store.captureSync();
      await action();
      expect(tree()).toEqual(['above', ...expected, 'below']);
      store.undo();
      expect(tree()).toEqual(before);
    };
    const own = ['head', `  ${name}: head`, '  one'];
    await run(() => insertAbove(host, 'Answer', element), ['Answer', ...own]);
    await run(() => insertBelow(host, 'Answer', element), below);
    await run(() => replace(host, 'Answer', element, [model]), replaced);
  }
);
