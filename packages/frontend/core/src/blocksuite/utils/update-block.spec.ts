import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import {
  pasteBlockData,
  removeBlockData,
  replaceBlockData,
  restoreBlockData,
  snapshotMiddleware,
} from '@affine-ext/host/snapshot';
import type { TableBlockModel } from '@blocksuite/affine/model';
import {
  type BlockModel,
  type Store,
  Text,
  transferHooks,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockDiffService } from '../ai/services/block-diff';
import { applyPatchToDoc } from '../ai/utils/apply-model/apply-patch-to-doc';
import { parseMarkdownToBlocks } from '../ai/utils/apply-model/markdown-diff';
import { insertFromMarkdown } from './markdown-utils';
import {
  deleteForReplacement,
  getTablePositions,
  MovedBlocks,
} from './update-block';

const extensions = getStoreManager().config.init().value.get('store');
const cards = 'ext:org.example.cards';

describe('AI edits of whole blocks', () => {
  let store: Store;
  let note: BlockModel;

  beforeEach(() => {
    // The Markdown adapter checks links against the address of the page.
    vi.stubGlobal('location', { origin: 'https://example.com' });
    transferHooks.beforeDelete.add(removeBlockData);
    transferHooks.beforeReplace.add(replaceBlockData);
    const collection = new TestWorkspace({ id: 'test' });
    collection.meta.initialize();
    store = collection.createDoc('page0').getStore({ extensions });
    store.load();
    const root = store.addBlock('affine:page', { title: new Text('') });
    note = store.getModelById(store.addBlock('affine:note', {}, root))!;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    transferHooks.beforeDelete.delete(removeBlockData);
    transferHooks.beforeReplace.delete(replaceBlockData);
  });

  function add(text: string, parent: BlockModel | string = note, props = {}) {
    const id = store.addBlock(
      'affine:paragraph',
      { text: new Text(text), ...props },
      parent
    );
    store.spaceDoc.getMap(`${cards}:${id}`).set('question', text);
    store.spaceDoc.getMap(`${cards}:${id}`).observe(() => {});
    store.history.undoManager.addToScope(
      store.spaceDoc.getMap(`${cards}:${id}`)
    );
    store.resetHistory();
    return id;
  }

  // Another client, which has the plugin, writes a card.
  function addHidden(parent: string, id = 'card') {
    const { spaceDoc } = store;
    spaceDoc.transact(() => {
      const blocks = spaceDoc.getMap<Y.Map<unknown>>('blocks');
      blocks.set(
        id,
        new Y.Map<unknown>([
          ['sys:id', id],
          ['sys:flavour', 'org.example.cards:card'],
          ['sys:version', 1],
          ['sys:children', new Y.Array()],
        ])
      );
      (blocks.get(parent)!.get('sys:children') as Y.Array<string>).push([id]);
    }, 'remote');
  }

  const record = (id: string) =>
    store.spaceDoc.getMap(`${cards}:${id}`).get('question');
  const replace = (id: string, content: string) =>
    applyPatchToDoc(store, [{ op: 'replace', id, content }]);
  const lines = (parent: BlockModel = note) =>
    parent.children.map(child => child.text?.toString());

  test.each(['Moved text here', 'Moved word here'])(
    'moving an earlier removal onto %s restores ranges only against the final matching native text',
    nextText => {
      const snapshots = snapshotMiddleware();
      transferHooks.snapshots.add(snapshots);
      transferHooks.afterRebuild.add(pasteBlockData);
      const job = store.getTransformer([]);
      try {
        const before = 'Moved text here';
        const source = store.getModelById(add(before))!;
        const snapshot = job.blockToSnapshot(source)!;
        const key = '1ab6445f-f1ca-4b24-8cef-c290b9db7642';
        const namespace = cards + '$anchors';
        restoreBlockData(store.spaceDoc, source.id, {
          ...snapshot,
          pluginData: {
            [namespace]: {
              [key]: {
                v: 1,
                point: {
                  kind: 'text',
                  offset: 6,
                  length: 4,
                  size: before.length,
                },
              },
            },
          },
        });
        const moved = new MovedBlocks();
        moved.remove(
          [
            {
              shown: { model: source, snapshot, children: [], kept: false },
              home: note,
            },
          ],
          () => false
        );
        expect(store.hasBlock(source.id)).toBe(false);
        const next = store.getModelById(add(nextText))!;
        moved.add(next, job.blockToSnapshot(next)!);
        const data = store.spaceDoc
          .getMap<Y.Map<unknown>>(namespace + ':' + next.id)
          .get(key)
          ?.get('value');
        if (nextText === before) {
          const native = store.spaceDoc
            .getMap<Y.Map<unknown>>('blocks')
            .get(next.id)!
            .get('prop:text') as Y.Text;
          expect(data).toMatchObject({
            point: {
              kind: 'text',
              start: Y.createRelativePositionFromTypeIndex(native, 6).item,
              end: Y.createRelativePositionFromTypeIndex(native, 10, -1).item,
            },
          });
        } else expect(data).toMatchObject({ point: { kind: 'ambiguous' } });
      } finally {
        job[Symbol.dispose]();
        transferHooks.afterRebuild.delete(pasteBlockData);
        transferHooks.snapshots.delete(snapshots);
      }
    }
  );

  test('changed text keeps the block, its records and its hidden card', async () => {
    const id = add('Hello', note, { collapsed: true });
    addHidden(id);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(store.spaceDoc));
    // A device that is offline edits the record.
    peer.getMap(`${cards}:${id}`).set('answer', 'offline');

    await replace(id, '# **New** text');
    const [block] = note.children;
    expect(block.id).toBe(id);
    expect(block.props).toMatchObject({ type: 'h1', collapsed: true });
    expect(block.text!.toDelta()).toEqual([
      { insert: 'New', attributes: { bold: true } },
      { insert: ' text' },
    ]);
    expect(record(id)).toBe('Hello');
    expect(store.getParent('card')?.id).toBe(id);
    Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(peer));
    expect(store.spaceDoc.getMap(`${cards}:${id}`).toJSON()).toEqual({
      question: 'Hello',
      answer: 'offline',
    });

    store.undo();
    expect(lines()).toEqual(['Hello']);
    expect(block.props).toMatchObject({ type: 'text' });
    peer.destroy();
  });

  test('a changed type moves the records and nested blocks to the new block', async () => {
    const id = add('Hello');
    const child = add('child', id);
    addHidden(id);
    const newIds = await replace(id, '* Hello\n  child');
    const [block] = note.children;
    expect(note.children).toHaveLength(1);
    expect(block.flavour).toBe('affine:list');
    expect(newIds).toEqual(new Map([[id, [block.id]]]));
    expect(record(block.id)).toBe('Hello');
    expect(record(id)).toBeUndefined();
    expect(store.getParent('card')?.id).toBe(block.id);
    expect(store.hasBlock(child)).toBe(false);

    store.undo();
    expect(note.children.map(model => model.id)).toEqual([id]);
    expect(note.children[0].flavour).toBe('affine:paragraph');
    expect(record(id)).toBe('Hello');
    expect(store.getParent('card')?.id).toBe(id);
  });

  test('a type without nested blocks leaves them next to it', async () => {
    const id = add('Hello');
    addHidden(id);
    await replace(id, '```js\ncode\n```');
    expect(note.children.map(model => model.flavour)).toEqual([
      'affine:code',
      'org.example.cards:card',
    ]);
    expect(record(note.children[0].id)).toBe('Hello');
  });

  test('nested lines keep their records unless they are removed', async () => {
    const id = add('parent');
    const [a, b, c] = ['a', 'b', 'c'].map(text => add(text, id));
    // Markdown does not show an equation, so no edit can ask to delete it.
    const equation = store.addBlock('affine:latex', { latex: 'x' }, id);
    addHidden(b);
    const parent = store.getModelById(id)!;

    await replace(id, 'Parent\n\na\n\nnew\n\nb\n\nc');
    expect(lines()).toEqual(['Parent']);
    expect(lines(parent)).toEqual(['a', 'new', 'b', 'c', undefined]);
    expect(parent.children[2].id).toBe(b);

    await replace(id, 'Parent\n\na\n\nnew\n\nB\n\nc');
    expect(parent.children.map(child => child.id)).toEqual([
      a,
      parent.children[1].id,
      b,
      c,
      equation,
    ]);
    expect([a, b, c].map(record)).toEqual(['a', 'b', 'c']);
    expect(store.getParent('card')?.id).toBe(b);

    await replace(id, 'Parent\n\na\n\nc');
    expect(lines(parent)).toEqual(['a', 'c', undefined, undefined]);
    expect(store.hasBlock(b)).toBe(false);
    expect(store.getParent('card')?.id).toBe(id);
    expect(store.hasBlock(equation)).toBe(true);
  });

  test('several blocks in place of one are all added', async () => {
    const id = add('one');
    const after = add('after');
    await replace(id, 'one\n\n* two\n\nthree');
    expect(lines()).toEqual(['one', 'two', 'three', 'after']);
    expect(note.children[0].id).toBe(id);
    expect(note.children[3].id).toBe(after);
  });

  test('empty content clears the block and does not fail', async () => {
    const id = add('one');
    await replace(id, '');
    expect(note.children.map(model => model.id)).toEqual([id]);
    expect(lines()).toEqual(['']);
  });

  test('a block deleted during the conversion stays deleted', async () => {
    const id = add('one');
    const done = replace(id, 'two');
    store.deleteBlock(id);
    await done;
    expect(note.children).toEqual([]);
  });

  test('accepting a type change does not offer it again', async () => {
    const id = add('Hello');
    add('last');
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    await service.apply(
      store,
      original.replace('Hello', '* Hello') +
        '\n<!-- block_id=other flavour=affine:paragraph -->\nother\n'
    );
    const { updates } = service.getDiff();
    expect(Object.keys(updates)).toEqual([id]);
    await service.accept(
      { type: 'update', payload: { id, content: updates[id] } },
      store
    );
    expect(service.getDiff().updates).toEqual({});
    expect(service.getDiff().deletes).toEqual([]);
    expect(Object.values(service.getDiff().inserts).flat()).toHaveLength(1);
  });

  test('accepting everything inserts after a block that changed its type', async () => {
    add('first');
    const id = add('Hello');
    add('last');
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    await service.apply(
      store,
      original.replace(
        'Hello\n',
        '* Hello\n\n<!-- block_id=other flavour=affine:paragraph -->\nother\n'
      )
    );
    await service.acceptAll(store);
    expect(lines()).toEqual(['first', 'Hello', 'other', 'last']);
    expect(store.hasBlock(id)).toBe(false);
    expect(record(note.children[1].id)).toBe('Hello');
  });

  test('replacing selected blocks keeps records and hidden cards', () => {
    const old = ['a', 'b', 'c'].map(text => add(text));
    addHidden(old[2]);
    const added = ['A', 'B'].map(text =>
      store.addBlock('affine:paragraph', { text: new Text(text) }, note)
    );
    const models = (ids: string[]) => ids.map(id => store.getModelById(id)!);
    deleteForReplacement(models(old), []);
    expect(note.children).toHaveLength(5);

    deleteForReplacement(models(old), models(added));
    expect(lines()).toEqual(['A', 'B']);
    expect(added.map(record)).toEqual(['a', 'b']);
    expect(store.getParent('card')?.id).toBe(added[1]);
  });

  type Tree = [
    flavour: string,
    text: string,
    props?: object,
    children?: Tree[],
  ];
  function build([flavour, text, props, children]: Tree, parent = note) {
    const id =
      flavour === 'affine:divider'
        ? store.addBlock(flavour, {}, parent)
        : store.addBlock(flavour, { text: new Text(text), ...props }, parent);
    store.spaceDoc.getMap(`${cards}:${id}`).set('question', text);
    children?.forEach(child => build(child, store.getModelById(id)!));
    return id;
  }
  type Read = [string, string | undefined, string | undefined, ...Read[]];
  const read = (model: BlockModel): Read => [
    model.text?.toString() ?? model.flavour,
    (model.props as { type?: string }).type,
    record(model.id) as string,
    ...model.children.map(read),
  ];
  const ids = (model: BlockModel): string[] => [
    model.id,
    ...model.children.flatMap(ids),
  ];
  async function getContent(id: string) {
    const markdown = await new BlockDiffService().getMarkdownFromDoc(store);
    return parseMarkdownToBlocks(markdown).find(block => block.id === id)!
      .content;
  }

  const [text, list, code] = ['paragraph', 'list', 'code'].map(
    name => 'affine:' + name
  );
  const [bulleted, numbered, todo] = ['bulleted', 'numbered', 'todo'].map(
    type => ({ type })
  );
  const line: Tree = ['affine:divider', ''];

  test.each<[string, Tree]>([
    [
      'bullets',
      [
        list,
        'top',
        bulleted,
        [
          [list, 'b', bulleted, [[list, 'c', bulleted]]],
          [list, 'd', bulleted],
        ],
      ],
    ],
    [
      'numbers',
      [
        list,
        'top',
        numbered,
        [
          [list, 'b', numbered, [[list, 'c', numbered]]],
          [list, 'd', numbered],
        ],
      ],
    ],
    [
      'different lists',
      [
        list,
        'top',
        numbered,
        [
          [list, 'b', bulleted],
          [list, 'c', { type: 'todo', checked: true }],
          [list, 'd', numbered],
        ],
      ],
    ],
    [
      'paragraphs in a list',
      [
        list,
        'top',
        bulleted,
        [
          [text, 'one two'],
          [list, 'b', bulleted],
          [text, 'c'],
          [text, ''],
          [text, 'd'],
        ],
      ],
    ],
    [
      'code in a list',
      [
        list,
        'top',
        bulleted,
        [
          [code, 'if x:\n    y\n\n        * z', { language: 'python' }],
          [list, 'b', bulleted],
        ],
      ],
    ],
    [
      'paragraphs and headings',
      [
        text,
        'top',
        {},
        [
          [text, 'one two', {}, [[text, 'c'], line, [text, 'd']]],
          [text, 'e', { type: 'h2' }],
          [text, 'f', { type: 'quote' }],
        ],
      ],
    ],
    [
      'lists and code in a paragraph',
      [
        text,
        'top',
        {},
        [
          [list, 'b', bulleted, [[list, 'c', bulleted]]],
          [text, 'd'],
          [list, 'e', numbered],
          [code, 'x\n  y'],
          [text, 'f'],
        ],
      ],
    ],
    [
      'lines with line breaks',
      [
        list,
        'top\nmore',
        bulleted,
        [
          [list, 'b\nmore', bulleted],
          [text, 'c\nmore'],
        ],
      ],
    ],
  ])('an edit of one line leaves nested %s alone', async (_, tree) => {
    const id = build(tree);
    const before = ids(note);
    const expected = read(note);
    const content = await getContent(id);
    await replace(id, content);
    expect(read(note)).toEqual(expected);

    await replace(id, content.replace('top', 'Top'));
    const top = expected[3] as Read;
    top[0] = top[0].replace('top', 'Top');
    expect(read(note)).toEqual(expected);
    expect(ids(note)).toEqual(before);
  });

  test('changes of nested lines that leave the text alone are applied', async () => {
    const id = build([
      list,
      'Release',
      todo,
      [
        [list, 'write notes', todo],
        [text, 'title'],
        [text, 'loud'],
        [list, 'item', bulleted],
      ],
    ]);
    const before = ids(note);
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    await service.apply(
      store,
      original
        .replace('- [ ] write', '- [x] write')
        .replace('title', '## title')
        .replace('loud', '**loud**')
        .replace('* item', '1. item')
    );
    await service.acceptAll(store);
    const [notes, title, loud, item] = store.getModelById(id)!.children;
    expect(notes.props).toMatchObject({ type: 'todo', checked: true });
    expect(title.props).toMatchObject({ type: 'h2' });
    expect(loud.text!.toDelta()).toEqual([
      { insert: 'loud', attributes: { bold: true } },
    ]);
    expect(item.props).toMatchObject({ type: 'numbered' });
    expect(ids(note)).toEqual(before);
  });

  test('formatting that Markdown cannot show survives an edit elsewhere', async () => {
    const id = add('top');
    const nested = add('', id, {
      text: new Text([
        { insert: 'red', attributes: { color: 'red' } as never },
      ]),
    });
    const content = await getContent(id);
    await replace(id, content.replace('top', '# top'));
    expect(store.getModelById(id)!.props).toMatchObject({ type: 'h1' });
    expect(store.getModelById(nested)!.text!.toDelta()).toEqual([
      { insert: 'red', attributes: { color: 'red' } },
    ]);
  });

  test('an unchanged line that looks like a list stays a paragraph', async () => {
    const id = add('top');
    const nested = add('1. of May', id);
    const content = await getContent(id);
    await replace(id, content.replace('top', 'Top'));
    expect(store.getModelById(nested)?.flavour).toBe('affine:paragraph');
    expect(record(nested)).toBe('1. of May');
  });

  test('a line that moves out of another keeps its records', async () => {
    const id = build([list, 'a', bulleted, [[list, 'b', bulleted]]]);
    await replace(id, '* a\n* b');
    expect(read(note).slice(3)).toEqual([
      ['a', 'bulleted', 'a'],
      ['b', 'bulleted', 'b'],
    ]);
  });

  test('nested items with a small indentation become nested blocks', async () => {
    const id = add('a');
    await replace(id, '* a\n  * b\n    1. c\n  * d');
    expect(read(note)[3]).toEqual([
      'a',
      'bulleted',
      'a',
      ['b', 'bulleted', undefined, ['c', 'numbered', undefined]],
      ['d', 'bulleted', undefined],
    ]);
  });

  test('an empty block takes new content', async () => {
    const id = add('');
    await replace(id, 'text');
    expect(note.children.map(child => child.id)).toEqual([id]);
    expect(lines()).toEqual(['text']);
  });

  test('a block that nothing can be nested in goes after its line', async () => {
    const id = add('a');
    const nested = add('b', id);
    await replace(id, 'a\n\n    b\n\n    | x |\n    | --- |\n    | y |');
    expect(note.children.map(child => child.flavour)).toEqual([
      'affine:paragraph',
      'affine:table',
    ]);
    expect(store.getParent(nested)?.id).toBe(id);
  });

  test('text of a callout below the block is not added again', async () => {
    const id = add('a');
    const callout = store.addBlock('affine:callout', {}, note);
    const inside = add('inside', callout);
    add('last');
    const content = await getContent(id);
    expect(content).toContain('inside');
    await replace(id, content.replace('a', 'A'));
    expect(note.children.map(({ flavour }) => flavour)).toEqual([
      'affine:paragraph',
      'affine:callout',
      'affine:paragraph',
    ]);
    expect(lines()[0]).toBe('A');
    expect(store.getModelById(callout)!.children.map(({ id }) => id)).toEqual([
      inside,
    ]);
    // An answer that leaves the text out does not ask to delete it.
    await replace(id, 'B');
    expect(store.hasBlock(inside)).toBe(true);
  });

  test('a Markdown edit skips partial columns or rows left by concurrent deletion', async () => {
    const [{ id }] = await insertFromMarkdown(
      undefined,
      '| a | b |\n| --- | --- |\n| 1 | 2 |',
      store,
      note.id
    );
    const table = store.getModelById<TableBlockModel>(id)!;
    const before = getTablePositions(table);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(store.spaceDoc));
    const fields = peer.getMap<Y.Map<unknown>>('blocks').get(id)!;
    peer.transact(() => {
      fields.set('prop:columns.resized.width', 213);
      fields.set('prop:rows.moved.order', 'a0');
      fields.set('prop:rows.tinted.backgroundColor', 'blue');
    });
    Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(peer));
    peer.destroy();
    expect(table.props.columns.resized?.width).toBe(213);
    expect(getTablePositions(table)).toEqual(before);
    await replace(id, '| a | b |\n| --- | --- |\n| 1 | 3 |');
    expect(getTablePositions(table)).toEqual(before);
    expect(Object.keys(table.props.cells)).toHaveLength(4);
    const key = `${before.rowIds[1]}:${before.columnIds[1]}`;
    expect(table.props.cells[key]?.text.toString()).toBe('3');
  });

  test('a table keeps its ID and everything the edit does not change', async () => {
    const [{ id }] = await insertFromMarkdown(
      undefined,
      '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 5 | 6 |',
      store,
      note.id
    );
    const table = store.getModelById<TableBlockModel>(id)!;
    const { props } = table;
    const byOrder = <T extends { order: string }>(items: Record<string, T>) =>
      Object.values(items).sort((a, b) => (a.order < b.order ? -1 : 1));
    const cells = () =>
      byOrder(props.rows).map(({ rowId }) =>
        byOrder(props.columns).map(({ columnId }) =>
          props.cells[`${rowId}:${columnId}`].text.toString()
        )
      );
    const rows = byOrder(props.rows).map(({ rowId }) => rowId);
    const columns = byOrder(props.columns).map(({ columnId }) => columnId);
    store.transact(() => {
      props.rows[rows[2]].backgroundColor = 'red';
      props.columns[columns[1]].width = 321;
      props.cells[`${rows[2]}:${columns[0]}`].text.format(0, 1, {
        color: 'red',
      } as never);
    });
    store.captureSync();

    await replace(id, '| a | b |\n| --- | --- |\n| 1 | 3 |\n| 5 | 6 |');
    expect(note.children.map(child => child.id)).toEqual([id]);
    expect(cells()).toEqual([
      ['a', 'b'],
      ['1', '3'],
      ['5', '6'],
    ]);
    expect(byOrder(props.rows).map(({ rowId }) => rowId)).toEqual(rows);

    // A row before and a column after the others.
    await replace(id, '|a|b|c|\n|---|---|---|\n|0|0|0|\n|1|3|x|\n|5|6|y|');
    expect(note.children.map(child => child.id)).toEqual([id]);
    expect(cells()).toEqual([
      ['a', 'b', 'c'],
      ['0', '0', '0'],
      ['1', '3', 'x'],
      ['5', '6', 'y'],
    ]);

    store.captureSync();
    await replace(id, '|b|\n|---|\n|6|');
    expect(cells()).toEqual([['b'], ['6']]);
    expect(props.columns[columns[1]].width).toBe(321);
    expect(props.rows[rows[2]].backgroundColor).toBe('red');
    expect(Object.keys(props.cells)).toHaveLength(2);

    store.undo();
    expect(props.cells[`${rows[2]}:${columns[0]}`].text.toDelta()).toEqual([
      { insert: '5', attributes: { color: 'red' } },
    ]);
  });

  describe('an accepted change is not offered again', () => {
    async function offer(change: (markdown: string) => string) {
      const service = new BlockDiffService();
      const original = await service.getMarkdownFromDoc(store);
      await service.apply(store, change(original));
      // The widget does this after every change of the document.
      const refresh = async () =>
        service.setOriginalMarkdown(await service.getMarkdownFromDoc(store));
      return { service, refresh };
    }

    test('if one update holds several blocks', async () => {
      const id = add('one');
      add('last');
      const { service, refresh } = await offer(markdown =>
        markdown.replace('one', '* one\n* two\n\nthree')
      );
      const { updates } = service.getDiff();
      await service.accept(
        { type: 'update', payload: { id, content: updates[id] } },
        store
      );
      await refresh();
      expect(lines()).toEqual(['one', 'two', 'three', 'last']);
      expect(service.hasDiff()).toBe(false);
    });

    test('if one inserted block holds several, or is written differently', async () => {
      const id = add('one');
      add('last');
      const { service, refresh } = await offer(markdown =>
        markdown.replace(
          'one\n',
          'one\n\n<!-- block_id=new flavour=affine:list -->\n- a\n    - b\n- c\n'
        )
      );
      await service.accept(
        { type: 'insert', payload: { from: id, offset: 0, content: '' } },
        store
      );
      await refresh();
      expect(lines()).toEqual(['one', 'a', 'c', 'last']);
      expect(lines(note.children[1])).toEqual(['b']);
      expect(service.hasDiff()).toBe(false);
    });

    test('and the other changes are still offered', async () => {
      const first = add('one');
      const last = add('last');
      const { service, refresh } = await offer(markdown =>
        markdown.replace('one', 'one\n\ntwo').replace('last', 'Last')
      );
      const { updates } = service.getDiff();
      await service.accept(
        { type: 'update', payload: { id: first, content: updates[first] } },
        store
      );
      await refresh();
      expect(service.getDiff()).toEqual({
        deletes: [],
        inserts: {},
        updates: { [last]: 'Last' },
      });
    });
  });

  test('accepting everything keeps the order of blocks that hold several', async () => {
    add('one');
    add('last');
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    const insert = (id: string, content: string) =>
      `\n<!-- block_id=${id} flavour=affine:paragraph -->\n${content}\n`;
    await service.apply(
      store,
      original.replace(
        'one\n',
        `one\n\ntwo\n${insert('x', 'x1\n\nx2')}${insert('y', 'y')}`
      )
    );
    await service.acceptAll(store);
    expect(lines()).toEqual(['one', 'two', 'x1', 'x2', 'y', 'last']);
  });

  test.each<[string, Tree, Tree[], Read[]]>([
    [
      'with the same structure',
      [text, 'p', {}, [[text, 'c', {}, [[text, 'd']]]]],
      [[text, 'P', {}, [[text, 'C', {}, [[text, 'D']]]]]],
      [['P', 'text', 'p', ['C', 'text', 'c', ['D', 'text', 'd']]]],
    ],
    [
      'by lines that are not nested',
      [text, 'p', {}, [[text, 'c']]],
      [
        [text, 'P'],
        [text, 'C'],
      ],
      [
        ['P', 'text', 'p'],
        ['C', 'text', 'c'],
      ],
    ],
  ])(
    'replacing a block %s keeps the records of nested lines',
    (_, from, to, expected) => {
      const old = store.getModelById(build(from))!;
      const [child] = old.children;
      addHidden(child.id);
      const added = to.map(tree => store.getModelById(build(tree))!);
      added.flatMap(ids).forEach(id => {
        store.spaceDoc.getMap(`${cards}:${id}`).clear();
      });
      // The selection may or may not name the nested line.
      deleteForReplacement(expected.length > 1 ? [old, child] : [old], added);
      expect(note.children.map(read).map(clean)).toEqual(expected);
      expect(store.getParent('card')?.text?.toString()).toBe('C');
    }
  );
  const clean = ([name, type, data, ...children]: Read): Read => [
    name,
    type,
    data,
    ...children.filter(([name]) => !name.startsWith('org.')).map(clean),
  ];
});
