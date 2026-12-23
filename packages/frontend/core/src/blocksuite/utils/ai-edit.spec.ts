import 'fake-indexeddb/auto';

import { getStoreManager } from '@affine/core/blocksuite/manager/store';
import {
  removeBlockData,
  replaceBlockData,
  restoreBlockData,
  snapshotMiddleware,
} from '@affine-ext/host/snapshot';
import type { TableBlockModel } from '@blocksuite/affine/model';
import {
  type BlockModel,
  type DeltaInsert,
  type Store,
  Text,
  transferHooks,
} from '@blocksuite/affine/store';
import { TestWorkspace } from '@blocksuite/affine/store/test';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';

import { BlockDiffService } from '../ai/services/block-diff';

const extensions = getStoreManager().config.init().value.get('store');
const cards = 'ext:org.example.cards';
const middleware = snapshotMiddleware();

type Tree = [
  flavour: string,
  text?: string | DeltaInsert[],
  props?: object,
  children?: Tree[],
];
type Read = [string, ...Read[]];

const bullet = (text: string | DeltaInsert[], ...children: Tree[]): Tree => [
  'list',
  text,
  { type: 'bulleted' },
  children,
];
const line = (text: string | DeltaInsert[], ...children: Tree[]): Tree => [
  'paragraph',
  text,
  {},
  children,
];
const divider: Tree = ['divider'];
const image = (props: object = {}): Tree => [
  'image',
  undefined,
  { sourceId: 'abc=', ...props },
];
const file = (props: object = {}): Tree => [
  'attachment',
  undefined,
  {
    sourceId: 'file=',
    name: 'a.pdf',
    size: 12,
    type: 'application/pdf',
    ...props,
  },
];
const video = file({ name: 'a.mp4', type: 'video/mp4', embed: true });
const youtube: Tree = [
  'embed-youtube',
  undefined,
  { url: 'https://youtu.be/abc', videoId: 'abc' },
];
const bookmark: Tree = [
  'bookmark',
  undefined,
  { url: 'https://example.com/a_b', title: 'Title' },
];
const linkedDoc: Tree = ['embed-linked-doc', undefined, { pageId: 'other' }];

describe('AI edits of a whole document', () => {
  let store: Store;
  let note: BlockModel;

  beforeEach(() => {
    vi.stubGlobal('location', { origin: 'https://example.com' });
    transferHooks.beforeDelete.add(removeBlockData);
    transferHooks.beforeReplace.add(replaceBlockData);
    transferHooks.afterRebuild.add(restoreBlockData);
    transferHooks.snapshots.add(middleware);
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
    transferHooks.afterRebuild.delete(restoreBlockData);
    transferHooks.snapshots.delete(middleware);
  });

  const name = (model: BlockModel) =>
    model.text?.toString() ?? model.flavour.replace('affine:', '');

  function build([flavour, text, props, children]: Tree, parent = note) {
    const id = store.addBlock(
      `affine:${flavour}`,
      text === undefined
        ? { ...props }
        : { text: new Text(text as string), ...props },
      parent
    );
    const model = store.getModelById(id)!;
    store.spaceDoc.getMap(`${cards}:${id}`).set('question', name(model));
    children?.forEach(child => build(child, model));
    return model;
  }

  // Another client, which has the plugin, writes a card.
  function addHidden(parent: BlockModel, id = 'card') {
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
      (blocks.get(parent.id)!.get('sys:children') as Y.Array<string>).push([
        id,
      ]);
    }, 'remote');
  }

  const record = ({ id }: BlockModel) =>
    store.spaceDoc.getMap(`${cards}:${id}`).get('question');
  const read = (model: BlockModel): Read => [
    name(model),
    ...model.children.map(read),
  ];
  const content = () => note.children.map(read);
  const all = (model: BlockModel = note): BlockModel[] =>
    model.children.flatMap(child => [child, ...all(child)]);
  const ids = () => all().map(({ id }) => id);
  const find = (text: string) => all().find(model => name(model) === text)!;

  async function offer(change: (markdown: string) => string) {
    const service = new BlockDiffService();
    const original = await service.getMarkdownFromDoc(store);
    const changed = change(original);
    expect(changed).not.toBe(original);
    await service.apply(store, changed);
    return service;
  }
  const edit = async (change: (markdown: string) => string) =>
    (await offer(change)).acceptAll(store);

  const media: [string, Tree][] = [
    ['image', image()],
    ['image with a caption', image({ caption: 'A cat' })],
    ['image with a size', image({ width: 300, height: 200 })],
    ['file', file()],
    ['video', video],
    ['YouTube video', youtube],
    ['bookmark', bookmark],
    ['linked document', linkedDoc],
  ];

  describe.each(media)('an edit around the block of a %s', (_, tree) => {
    test.each([
      ['right below it', '\nFigure 1'],
      ['in a new paragraph', '\n\nFigure 1'],
    ])('adds a line %s', async (_, added) => {
      const model = build(tree);
      const props = JSON.stringify(model.props);
      await edit(markdown => markdown.trimEnd() + added);
      expect(content()).toEqual([[name(model)], ['Figure 1']]);
      expect(note.children[0]).toBe(model);
      expect(JSON.stringify(model.props)).toBe(props);
      expect(record(model)).toBe(name(model));
    });

    test.each<[string, Tree[]]>([
      ['alone', [tree]],
      ['after a line', [line('before'), tree, line('after')]],
      ['between lists', [bullet('b', tree, bullet('c')), tree, bullet('d')]],
    ])('leaves it alone if it is nested %s', async (_, children) => {
      for (const parent of [bullet, line]) {
        note.children.forEach(child => store.deleteBlock(child));
        build(parent('top', ...children));
        const [before, structure] = [ids(), content()];
        for (const [from, to] of [
          ['top', 'Top'],
          ['Top', 'TOP'],
        ]) {
          await edit(markdown => markdown.replace(from, to));
          structure[0][0] = to;
          expect(content()).toEqual(structure);
          expect(ids()).toEqual(before);
        }
      }
    });

    test('moves it with its data', async () => {
      const top = build(bullet('top', bullet('one', tree), line('two')));
      const model = all()[2];
      const { id: _id, ...props } = model.props as { id?: string };
      const markdown = await new BlockDiffService().getMarkdownFromDoc(store);
      const [, chunk] = markdown.match(/one\n([\s\S]*?)\n {4}two/)!;
      const inner = chunk
        .replace(/^ {8}/gm, '')
        .replace(/^ {8}(<iframe)/m, '$1');
      await edit(
        markdown =>
          markdown.replace(chunk, '') +
          `\n<!-- block_id=new flavour=affine:image -->\n${inner.trim()}\n`
      );
      expect(content()).toEqual([['top', ['one'], ['two']], [name(model)]]);
      expect(top.children).toHaveLength(2);
      const moved = note.children[1];
      expect(JSON.parse(JSON.stringify(moved.props))).toMatchObject(
        JSON.parse(
          JSON.stringify(props, (key, value) =>
            key.startsWith('meta:') ? undefined : value
          )
        )
      );
      expect(record(moved)).toBe(name(model));
    });
  });

  test('a new caption or size of a picture is applied', async () => {
    const plain = build(image());
    const sized = build(
      image({ sourceId: 'def=', caption: 'Old', width: 300, height: 200 })
    );
    const attached = build(file());
    await edit(markdown =>
      markdown
        .replace('![abc=]', '![A cat]')
        .replace('![file=]', '![A file]')
        .replace('alt="Old"', 'alt="New"')
        .replace('width="300"', 'width="400"')
    );
    expect(note.children).toEqual([plain, sized, attached]);
    expect(plain.props).toMatchObject({ sourceId: 'abc=', caption: 'A cat' });
    expect(sized.props).toMatchObject({
      sourceId: 'def=',
      caption: 'New',
      width: 400,
      height: 200,
    });
    expect(attached.props).toMatchObject({
      sourceId: 'file=',
      caption: 'A file',
      name: 'a.pdf',
    });
  });

  test('a picture that takes the place of another keeps its address', async () => {
    build(bullet('top', image(), image({ sourceId: 'def=', caption: 'Mine' })));
    await edit(markdown => markdown.replace(/ {4}!\[.*?\]\(.*?\)\n/, ''));
    expect(content()).toEqual([['top', ['image']]]);
    expect(all()[1].props).toMatchObject({ sourceId: 'def=', caption: 'Mine' });
  });

  test('a picture is known by its ID, whatever the rest of the address is', async () => {
    const model = build(image());
    await edit(markdown =>
      markdown
        .replace(/\(\/api\S*\)/, '(blob://abc=)')
        .replace('-->\n', '-->\nAbove\n')
    );
    expect(content()).toEqual([['Above'], ['image']]);
    expect(note.children[1]).toBe(model);
    expect(model.props).toMatchObject({ sourceId: 'abc=' });
  });

  test.each<[string, Tree]>([
    ['divider', divider],
    ['line in an empty line', line('', line('deep'))],
    ['image', image()],
    ['YouTube video', youtube],
    ['bookmark', bookmark],
  ])(
    'a nested %s after an indented blank line stays nested',
    async (_, tree) => {
      for (const parent of [line, bullet]) {
        note.children.forEach(child => store.deleteBlock(child));
        build(parent('top', tree, line('one'), bullet('two')));
        const [before, [structure]] = [ids(), content()];
        await edit(markdown => markdown.replace('top', 'Top'));
        expect(content()).toEqual([['Top', ...structure.slice(1)]]);
        expect(ids()).toEqual(before);
      }
    }
  );

  test('a deleted nested line may leave its blank line behind', async () => {
    build([
      'list',
      'top',
      { type: 'todo' },
      [['paragraph', 'gone', { type: 'h2' }], line('next')],
    ]);
    await edit(markdown => markdown.replace('    ## gone\n', ''));
    expect(content()).toEqual([['top', ['next']]]);
  });

  test('a line that starts with a space keeps what is nested in it', async () => {
    build(bullet('top', line(' lead', bullet('x', bullet('y')), bullet('z'))));
    const [before, structure] = [ids(), content()];
    await edit(markdown => markdown.replace('top', 'Top'));
    structure[0][0] = 'Top';
    expect(content()).toEqual(structure);
    expect(ids()).toEqual(before);
    // The line itself can change too.
    await edit(markdown => markdown.replace(' lead', ' Lead'));
    expect(ids()).toEqual(before);
    expect(content()).toEqual([
      ['Top', [expect.stringMatching(/^ ?Lead$/), ['x', ['y']], ['z']]],
    ]);
  });

  describe('a line that moves between blocks keeps its data', () => {
    const indent = (markdown: string) =>
      markdown.replace(/\n*<!-- [^\n]* -->\n\* c/, '\n    * c');
    const outdent = (markdown: string) =>
      markdown.replace(
        '\n    * b',
        '\n\n<!-- block_id=new flavour=affine:list -->\n* b'
      );
    // Text that Markdown shows incompletely has to move too.
    const text: DeltaInsert[] = [
      { insert: 'c' },
      { insert: ' ', attributes: { latex: 'x^2' } as never },
      { insert: 'end', attributes: { color: 'red' } as never },
    ];

    test('indented', async () => {
      const [a, c] = [
        build(bullet('a')),
        build(bullet(text, ['latex', undefined, { latex: 'x' }])),
      ];
      addHidden(c);
      await edit(indent);
      expect(note.children).toEqual([a]);
      expect(record(a)).toBe('a');
      const [moved] = a.children;
      expect(moved.text!.toDelta()).toEqual(text);
      expect(record(moved)).toBe('c end');
      expect(store.getParent('card')).toBe(moved);
      expect(moved.children.map(name)).toEqual([
        'latex',
        'org.example.cards:card',
      ]);
    });

    test('outdented', async () => {
      const a = build(bullet('a', bullet('b')));
      build(bullet('c'));
      addHidden(a.children[0]);
      await edit(outdent);
      expect(content()).toEqual([
        ['a'],
        ['b', ['org.example.cards:card']],
        ['c'],
      ]);
      expect(note.children.map(record)).toEqual(['a', 'b', 'c']);
    });

    test.each<['indent' | 'outdent', string[]]>([
      ['indent', ['update', 'delete']],
      ['indent', ['delete', 'update']],
      ['outdent', ['update', 'insert']],
      ['outdent', ['insert', 'update']],
    ])('%sed, and accepted one by one: %s', async (kind, order) => {
      const a = build(
        bullet('a', ...(kind === 'outdent' ? [bullet('b')] : []))
      );
      const c = build(bullet('c'));
      const line = kind === 'indent' ? c : a.children[0];
      const text = name(line);
      addHidden(line);
      const service = await offer(kind === 'indent' ? indent : outdent);
      for (const type of order) {
        const { updates } = service.getDiff();
        if (type === 'update') {
          await service.accept(
            { type, payload: { id: a.id, content: updates[a.id] } },
            store
          );
        } else if (type === 'delete') {
          await service.accept({ type, payload: { id: line.id } }, store);
        } else {
          await service.accept(
            { type: 'insert', payload: { from: a.id, offset: 0, content: '' } },
            store
          );
        }
        service.setOriginalMarkdown(await service.getMarkdownFromDoc(store));
      }
      expect(service.hasDiff()).toBe(false);
      expect(all().filter(model => name(model) === text)).toHaveLength(1);
      const moved = find(text);
      expect(moved).not.toBe(line);
      expect(record(moved)).toBe(text);
      expect(store.getParent('card')).toBe(moved);
    });

    test('even if it changes a little', async () => {
      const text = 'write the release notes';
      build(bullet('a'));
      addHidden(build(bullet(text)));
      await edit(markdown =>
        markdown.replace(/\n*<!-- [^\n]* -->\n\* write/, '\n    * Write')
      );
      expect(content()).toEqual([
        ['a', ['Write the release notes', ['org.example.cards:card']]],
      ]);
      expect(record(all()[1])).toBe(text);
    });

    test('but not if the user took the deletion back', async () => {
      const a = build(bullet('a', bullet('b')));
      const [b] = a.children;
      store.captureSync();
      const service = await offer(outdent);
      const { updates } = service.getDiff();
      await service.accept(
        { type: 'update', payload: { id: a.id, content: updates[a.id] } },
        store
      );
      expect(store.hasBlock(b.id)).toBe(false);
      store.undo();
      expect(store.hasBlock(b.id)).toBe(true);
      await service.accept(
        { type: 'insert', payload: { from: a.id, offset: 0, content: '' } },
        store
      );
      expect(record(note.children[1])).toBeUndefined();
    });

    test('a deleted line leaves the hidden card of an absent plugin', async () => {
      build(bullet('a'));
      const c = build(bullet('c'));
      addHidden(c);
      await edit(markdown => markdown.replace(/<!-- [^\n]* -->\n\* c/, ''));
      expect(store.hasBlock(c.id)).toBe(false);
      expect(store.hasBlock('card')).toBe(true);
    });

    test('blocks that Markdown cannot show stay', async () => {
      const a = build(
        bullet('a', bullet('b', ['latex', undefined, { latex: 'x' }]))
      );
      await edit(markdown => markdown.replace('    * b\n', ''));
      expect(content()).toEqual([['a', ['latex']]]);
      expect(note.children[0]).toBe(a);
    });
  });

  describe('a reworded line keeps its own records', () => {
    test.each<[string, Tree[], (markdown: string) => string, string[]]>([
      [
        'after a deleted one',
        [bullet('one'), bullet('two things'), bullet('three')],
        markdown =>
          markdown
            .replace('    * one\n', '')
            .replace('two things', 'two nice things'),
        ['two things', 'three'],
      ],
      [
        'after a new one',
        [bullet('two things'), bullet('three')],
        markdown =>
          markdown.replace(
            '    * two things',
            '    * one\n    * two nice things'
          ),
        [undefined as never, 'two things', 'three'],
      ],
      [
        'of the same type after another type',
        [['paragraph', 'said', { type: 'quote' }], bullet('w'), line('end')],
        markdown => markdown.replace(/ {4}> said\s+\* w/, '    * vvv'),
        ['w', 'end'],
      ],
      [
        'between a deleted and a new one',
        [bullet('one'), bullet('two things')],
        markdown =>
          markdown.replace(
            /\* one\n {4}\* two things/,
            '* two nice things\n    * brand new'
          ),
        ['two things', undefined as never],
      ],
    ])('%s', async (_, children, change, expected) => {
      const top = build(bullet('top', ...children));
      await edit(change);
      expect(top.children.map(record)).toEqual(expected);
      top.children.forEach(child => {
        const text = record(child);
        if (text === 'two things') expect(name(child)).toBe('two nice things');
      });
    });
  });

  describe('a changed word leaves the rest of the text alone', () => {
    const reference = {
      insert: ' ',
      attributes: {
        reference: { type: 'LinkedPage', pageId: 'pg', title: 'Mine' },
      } as never,
    };
    const text: DeltaInsert[] = [
      { insert: 'see ' },
      reference,
      { insert: ' and ' },
      { insert: ' ', attributes: { latex: 'x^2' } as never },
      { insert: ' in ' },
      { insert: 'red', attributes: { color: 'red' } as never },
      { insert: ' last' },
    ];
    const changed = [...text.slice(0, -1), { insert: ' LAST' }];

    test('in a line', async () => {
      const top = build(line(text, bullet(text)));
      await edit(markdown => markdown.replace('last', 'LAST'));
      expect(top.text!.toDelta()).toEqual(changed);
      expect(top.children[0].text!.toDelta()).toEqual(text);
      await edit(markdown => markdown.replace(/( {4}\* .*)last/, '$1LAST'));
      expect(top.children[0].text!.toDelta()).toEqual(changed);
    });

    test('that changes its type', async () => {
      build(line(text));
      await edit(markdown => markdown.replace('see', '* see'));
      expect(note.children[0].flavour).toBe('affine:list');
      expect(note.children[0].text!.toDelta()).toEqual(text);
    });

    test('and formatting changes only where the edit asks for it', async () => {
      const top = build(line(text));
      await edit(markdown => markdown.replace('red', '**red**'));
      expect(top.text!.toDelta()[5]).toEqual({
        insert: 'red',
        attributes: { color: 'red', bold: true },
      });
      await edit(markdown => markdown.replace('**red**', 'red'));
      expect(top.text!.toDelta()).toEqual(text);
    });

    test('but a link that the edit removes is removed', async () => {
      const top = build(line(text));
      await edit(markdown => markdown.replace(/ \[.*?\]\(.*?\)/, ''));
      expect(top.text!.toDelta()).toEqual([
        { insert: 'see and ' },
        ...text.slice(3),
      ]);
    });

    test('in a text with several paragraphs', async () => {
      const top = build(line('one two\n\nthree four'));
      await edit(markdown => markdown.replace('two', 'TWO'));
      expect(content()).toEqual([['one TWO\n\nthree four']]);
      expect(note.children[0]).toBe(top);
    });

    test('with characters that Markdown reads as formatting', async () => {
      const top = build(line('5 *x* 3 and last'));
      await edit(markdown => markdown.replace('last', 'LAST'));
      expect(name(top)).toBe('5 *x* 3 and LAST');
    });
  });

  describe('a line stays one block', () => {
    const todo = (text: string, ...children: Tree[]): Tree => [
      'list',
      text,
      { type: 'todo' },
      children,
    ];
    const typed =
      (type: string) =>
      (text: string, ...children: Tree[]): Tree => [
        'paragraph',
        text,
        { type },
        children,
      ];
    const kinds: [string, (text: string, ...children: Tree[]) => Tree][] = [
      ['bullet', bullet as never],
      ['to-do', todo],
      ['paragraph', line as never],
      ['heading', typed('h2')],
      ['quote', typed('quote')],
    ];
    const texts = [
      'First part\n\nSecond part',
      'Buy milk\nfrom the shop',
      'a\n\n\nb\nc\n\nd',
      '2024. A great year',
      '1. foo bar',
      '- foo bar',
      '* foo\n* bar',
      '+ 5 points',
      '# foo bar',
      '> foo bar',
      '---',
      '```\nfoo\n```',
      ' lead\n    deep\nend',
      'Title\n===',
      '| a | b |\n| --- | --- |\n| c | d |',
      '[a]: b',
      '<div>\n\ntext',
      '    code',
    ];
    const cases = kinds.flatMap(([kind, make]) =>
      texts.map(text => [kind, text, make] as const)
    );

    test.each(cases)(
      '%s %j, if a nested line changes',
      async (_, text, make) => {
        for (const parent of [undefined, bullet, line]) {
          note.children.forEach(child => store.deleteBlock(child));
          const tree = make(text, todo('kid', line('deep')), bullet(text));
          build(parent ? parent('top', bullet('x'), tree, line('y')) : tree);
          const [before, structure] = [ids(), JSON.stringify(content())];
          const types = all().map(({ flavour, props }) => [
            flavour,
            (props as { type?: string }).type,
          ]);
          await edit(markdown => markdown.replace('[ ] kid', '[x] KID'));
          expect(JSON.stringify(content())).toBe(
            structure.replace('kid', 'KID')
          );
          expect(ids()).toEqual(before);
          expect(
            all().map(({ flavour, props }) => [
              flavour,
              (props as { type?: string }).type,
            ])
          ).toEqual(types);
          expect(find('KID').props).toMatchObject({ checked: true });
        }
      }
    );

    const own: [text: string, from: string, to: string][] = [
      ['First part\n\nSecond part', 'First', 'Another'],
      ['First part\n\nSecond part', 'Second part', 'Zweiter Teil'],
      ['Buy milk\nfrom the shop', 'shop', 'store'],
      ['Buy milk\nfrom the shop', 'from the shop', 'im Laden'],
      ['Buy milk\nfrom the shop', 'milk', 'bread'],
      ['one\ntwo words', 'two', 'TWO'],
      ['2024. A great year', 'great', 'GREAT'],
      ['2024. A great year', '2024', '2025'],
      ['1. foo bar', 'foo', 'FOO'],
      ['- foo bar', 'foo', 'FOO'],
      ['# foo bar', 'foo', 'FOO'],
      ['> foo bar', 'foo', 'FOO'],
      ['+ 5 points', '5 points', '6 points'],
      [' lead', 'lead', 'LEAD'],
    ];
    test.each(
      kinds.flatMap(([kind, make]) =>
        own.map(([text, from, to]) => [kind, text, from, to, make] as const)
      )
    )('%s %j, if %j becomes %j', async (_, text, from, to, make) => {
      for (const parent of [undefined, bullet, line]) {
        note.children.forEach(child => store.deleteBlock(child));
        const tree = make(text, bullet('kid', line('deep')));
        const tail = [bullet('b'), line('y')];
        build(parent ? parent('top', bullet('x'), tree, ...tail) : tree);
        const before = ids();
        const model = find(text);
        const { flavour } = model;
        const { type } = model.props as { type?: string };
        const expected = JSON.stringify(content()).replace(from, to);
        await edit(markdown => markdown.replace(from, to));
        // Markdown has no space at the start of a line that changes.
        const clean = (text: string) => text.replace('" LEAD', '"LEAD');
        expect(clean(JSON.stringify(content()))).toBe(clean(expected));
        expect(ids()).toEqual(before);
        expect(model.flavour).toBe(flavour);
        expect(model.props).toMatchObject({ type });
        expect(record(model)).toBe(text);
      }
    });

    test('and still becomes what the edit makes of it', async () => {
      build(bullet('a\nb', bullet('kid')));
      build(line('c\nd', bullet('kid')));
      build(typed('h2')('e\nf'));
      build(line('2024. g'));
      const { id } = build(todo('h\ni'));
      await edit(markdown =>
        markdown
          .replace('* a', '1. A')
          .replace('c\n', '# c\n')
          .replace('## e', '### e')
          .replace('2024. g', '- g')
          .replace('[ ] h', '[x] h')
      );
      expect(content()).toEqual([
        ['A\nb', ['kid']],
        ['c'],
        ['d', ['kid']],
        ['e\nf'],
        ['g'],
        ['h\ni'],
      ]);
      expect(
        note.children.map(({ props }) => (props as { type: string }).type)
      ).toEqual(['numbered', 'h1', 'text', 'h3', 'bulleted', 'todo']);
      expect(note.children[5].id).toBe(id);
      expect(note.children[5].props).toMatchObject({ checked: true });
    });

    describe('unless the edit makes blocks of its lines', () => {
      const list = (type: string, ...texts: string[]) =>
        texts.map(text => ['list', type, text]);
      const table = ['table', undefined, 'table'];
      const text = (text: string) => ['paragraph', 'text', text];
      const h2 = (text: string) => ['paragraph', 'h2', text];
      const people = '| name | age |\n| --- | --- |\n| bob | 3 |\n| ann | 4 |';

      test.each<[string, string, unknown[]]>([
        [
          'milk\neggs\nbread',
          '* milk\n* eggs\n* bread',
          list('bulleted', 'milk', 'eggs', 'bread'),
        ],
        [
          'milk\neggs\nbread',
          '- milk\n- eggs\n- bread',
          list('bulleted', 'milk', 'eggs', 'bread'),
        ],
        [
          'milk\neggs\nbread',
          '1. milk\n2. eggs\n3. bread',
          list('numbered', 'milk', 'eggs', 'bread'),
        ],
        [
          'milk\neggs\nbread',
          '- [ ] milk\n- [ ] eggs\n- [ ] bread',
          list('todo', 'milk', 'eggs', 'bread'),
        ],
        [
          'milk\neggs',
          'Buy these:\n\n* milk\n* eggs',
          [text('Buy these:'), ...list('bulleted', 'milk', 'eggs')],
        ],
        [
          'Buy these:\nmilk\neggs',
          'Buy these:\n\n* milk\n* eggs',
          [text('Buy these:'), ...list('bulleted', 'milk', 'eggs')],
        ],
        [
          'Buy these:\nmilk\neggs',
          'Buy these:\n* milk\n* eggs',
          [text('Buy these:'), ...list('bulleted', 'milk', 'eggs')],
        ],
        // The dashes were only text.
        ['- milk\n- eggs', '* milk\n* eggs', list('bulleted', 'milk', 'eggs')],
        ['name age\nbob 3\nann 4', people, [table]],
        [
          'name age\nbob 3\nann 4',
          people.replaceAll(/^\| | \|$/gm, ''),
          [table],
        ],
        // The header is new.
        ['bob 3\nann 4', people, [table]],
        [
          'People here\nbob 3\nann 4',
          `People here\n\n${people}`,
          [text('People here'), table],
        ],
        [
          'Shopping\nWe need milk',
          '## Shopping\n\nWe need milk',
          [h2('Shopping'), text('We need milk')],
        ],
        [
          'Shopping\nWe need milk\nand eggs',
          'Shopping\n\n## We need milk\n\nand eggs',
          [text('Shopping'), h2('We need milk'), text('and eggs')],
        ],
      ])('%j becomes %j', async (from, to, expected) => {
        const read = (models: BlockModel[]) =>
          models.map(model => [
            model.flavour.replace('affine:', ''),
            (model.props as { type?: string }).type,
            name(model),
          ]);
        build(line(from));
        await edit(markdown => markdown.replace(from, to));
        expect(read(note.children)).toEqual(expected);

        // And between other blocks, nested in one.
        note.children.forEach(child => store.deleteBlock(child));
        build(bullet('top', bullet('x'), line(from), bullet('y')));
        const indent = (text: string) => text.replace(/\n(?=.)/g, '\n    ');
        await edit(markdown => markdown.replace(indent(from), indent(to)));
        const all = read(note.children.flatMap(top => [top, ...top.children]));
        expect(all).toEqual(
          // Nothing but the page can hold a table.
          expected.includes(table)
            ? expect.arrayContaining(expected)
            : [
                ['list', 'bulleted', 'top'],
                ...list('bulleted', 'x'),
                ...expected,
                ...list('bulleted', 'y'),
              ]
        );
        expect(JSON.stringify(all)).not.toMatch(/[*#|]|\d\. /);
      });

      test('in a list item', async () => {
        const top = build(bullet('Plan\nfirst do this\nthen do that'));
        await edit(markdown =>
          markdown.replace('first', '    * first').replace('then', '    * then')
        );
        expect(content()).toEqual([
          ['Plan', ['first do this'], ['then do that']],
        ]);
        expect(note.children).toEqual([top]);
        expect(record(top)).toBe('Plan\nfirst do this\nthen do that');
      });

      test('but not if every line of a quote gets a marker', async () => {
        build(line('one\ntwo'));
        build(typed('quote')('three\nfour'));
        await edit(markdown =>
          markdown
            .replace('one\ntwo', '> one\n> two')
            .replace(/^(?:> )?four/m, '> FOUR')
        );
        expect(content()).toEqual([['one\ntwo'], ['three\nFOUR']]);
        expect(
          note.children.map(({ props }) => (props as { type: string }).type)
        ).toEqual(['quote', 'quote']);
      });
    });

    test('while its first, last or middle line goes', async () => {
      const top = build(bullet('top', bullet('one\ntwo\nthree', line('kid'))));
      const [before, record1] = [ids(), record(top.children[0])];
      await edit(markdown => markdown.replace(/ *two\n/, ''));
      expect(content()).toEqual([['top', ['one\nthree', ['kid']]]]);
      await edit(markdown => markdown.replace(/ *three\n/, ''));
      expect(content()).toEqual([['top', ['one', ['kid']]]]);
      expect(ids()).toEqual(before);
      expect(record(top.children[0])).toBe(record1);
    });

    test('while other lines come and go around it', async () => {
      build(bullet('top', bullet('one'), bullet('two\nmore', line('kid'))));
      const model = find('two\nmore');
      await edit(markdown =>
        markdown
          .replace('    * one\n', '    * new\n    * newer\n')
          .replace('more', 'less')
          .replace(/$/, '\n    * last\n')
      );
      expect(content()).toEqual([
        ['top', ['new'], ['newer'], ['two\nless', ['kid']], ['last']],
      ]);
      expect(find('two\nless')).toBe(model);
    });

    test('even if its first or last line is hard to recognize', async () => {
      build(bullet('top', line('q'), bullet('a b\n\nriver'), bullet('c\nd e')));
      const before = ids();
      await edit(markdown =>
        markdown
          .replace('* a b', '* new\n    * xxxx')
          .replace('d e', 'yyyy\n    * newer')
      );
      expect(content()).toEqual([
        ['top', ['q'], ['new'], ['xxxx\n\nriver'], ['c\nyyyy'], ['newer']],
      ]);
      expect(ids().filter(id => before.includes(id))).toEqual(before);
    });

    test.each(
      [line('2024. A year', bullet('kid')), line('- x', line('kid'))].map(
        tree => ({ tree })
      )
    )('that starts like a list and moves: $tree.1', async ({ tree }) => {
      build(bullet('a'));
      build(tree);
      const text = tree[1] as string;
      await edit(markdown =>
        markdown.replace(
          new RegExp(`\\n*<!-- [^\\n]* -->\\n${text}([^]*)$`),
          (_, rest: string) =>
            '\n    ' + text + rest.replace(/\n(?=.)/g, '\n    ')
        )
      );
      expect(content()).toEqual([['a', [text, ['kid']]]]);
      expect(all()[1].flavour).toBe('affine:paragraph');
      expect(record(all()[1])).toBe(text);
    });

    test('that moves into or out of another block', async () => {
      build(bullet('a'));
      build(bullet('c\nmore\n\nend', bullet('kid')));
      await edit(markdown =>
        markdown.replace(
          /\n*<!-- [^\n]* -->\n\* c([^]*)$/,
          (_, rest: string) => '\n    * c' + rest.replace(/\n(?=.)/g, '\n    ')
        )
      );
      expect(content()).toEqual([['a', ['c\nmore\n\nend', ['kid']]]]);
      expect(record(find('c\nmore\n\nend'))).toBe('c\nmore\n\nend');
      await edit(markdown =>
        markdown.replace(
          /\n {4}\* c([^]*)$/,
          (_, rest: string) =>
            '\n\n<!-- block_id=new flavour=affine:list -->\n* c' +
            rest.replace(/\n {4}/g, '\n')
        )
      );
      expect(content()).toEqual([['a'], ['c\nmore\n\nend', ['kid']]]);
      expect(record(note.children[1])).toBe('c\nmore\n\nend');
    });

    test('of code that contains a fence', async () => {
      const text = 'a\n```\nb\n```\nc';
      const top = build(bullet('top', ['code', text], line('kid')));
      const before = ids();
      await edit(markdown => markdown.replace('kid', 'KID'));
      expect(content()).toEqual([['top', [text], ['KID']]]);
      await edit(markdown => markdown.replace('\n    c\n', '\n    C\n'));
      expect(content()).toEqual([['top', [text.replace('c', 'C')], ['KID']]]);
      expect(ids()).toEqual(before);
      expect(top.children[0].flavour).toBe('affine:code');
    });

    test('of such code that moves', async () => {
      const text = 'a\n```\nb\n```\nc';
      build(bullet('top', bullet('one', ['code', text]), bullet('two')));
      const chunk = /\* one\n([^]*?)( {4}\* two\n)/;
      await edit(markdown => markdown.replace(chunk, '* one\n$2$1'));
      expect(content()).toEqual([['top', ['one'], ['two', [text]]]]);
      expect(record(find(text))).toBe(text);
    });

    test('that moves and changes a little', async () => {
      const text = 'a line\n\nwith a second part';
      const code = 'some code\n```\nmore of it';
      build(
        bullet(
          'top',
          bullet('one', bullet(text), ['code', code]),
          bullet('two')
        )
      );
      const chunk = /\* one\n([^]*?)( {4}\* two\n)/;
      await edit(markdown =>
        markdown
          .replace(chunk, '* one\n$2$1')
          .replace('second', '2nd')
          .replace('some code', 'some CODE')
      );
      const [now, nowCode] = [
        text.replace('second', '2nd'),
        code.replace('code', 'CODE'),
      ];
      expect(content()).toEqual([['top', ['one'], ['two', [now], [nowCode]]]]);
      expect(record(find(now))).toBe(text);
      expect(record(find(nowCode))).toBe(code);
    });

    test('next to code that nobody closed', async () => {
      build(bullet('top', ['code', 'x\ny'], line('kid')));
      const before = ids();
      await edit(markdown => markdown.replace('* top\n', '* top\n    ```\n'));
      expect(ids().filter(id => before.includes(id))).toEqual(before);
      expect(find('x\ny').flavour).toBe('affine:code');
    });

    test('and makes room for a block of another kind', async () => {
      build(bullet('top', todo('2024. x'), line(' lead')));
      build(bookmark);
      build(image());
      await edit(markdown => {
        const [link] = markdown.match(/\[\]\(Bookmark\S*\)/)!;
        const [picture] = markdown.match(/!\[.*?\]\(.*?\)/)!;
        return markdown
          .replace('- [ ] 2024. x', link)
          .replace('     lead', '    ' + picture)
          .replace(/<!-- [^\n]*bookmark[^]*$/, '');
      });
      expect(content()).toEqual([['top', ['bookmark'], ['image']]]);
    });

    test('of a new list whose text looks like something else', async () => {
      build(bullet('A great year'));
      await edit(markdown =>
        markdown.replace('* A great year', '* 2024. A great year\n* # tag')
      );
      expect(content()).toEqual([['2024. A great year'], ['# tag']]);
      expect(record(note.children[0])).toBe('A great year');
    });
  });

  describe('a nested block without text', () => {
    test.each([...media, ['divider', divider] as [string, Tree]])(
      '%s is deleted if the edit removes it',
      async (_, tree) => {
        for (const parent of [bullet, line]) {
          note.children.forEach(child => store.deleteBlock(child));
          build(parent('top', bullet('one'), tree, bullet('two')));
          const [, , model] = all();
          store.captureSync();
          const service = await offer(markdown =>
            markdown.replace(/(\* one\n)[^]*?(\n {4}\* two)/, '$1$2')
          );
          const [[id, change]] = Object.entries(service.getDiff().updates);
          await service.accept(
            { type: 'update', payload: { id, content: change } },
            store
          );
          expect(content()).toEqual([['top', ['one'], ['two']]]);
          expect(service.hasDiff()).toBe(false);
          store.undo();
          expect(all()[2].id).toBe(model.id);
        }
      }
    );

    test('makes room for the text that replaces it', async () => {
      build(bullet('top', image()));
      await edit(markdown =>
        markdown.replace(/!\[.*?\]\(.*?\)/, 'A picture was here')
      );
      expect(content()).toEqual([['top', ['A picture was here']]]);
    });

    test('stays if Markdown does not show it', async () => {
      const top = build(
        bullet('top', ['latex', undefined, { latex: 'x' }], line('gone'))
      );
      addHidden(top);
      await edit(markdown => markdown.replace('    gone\n', ''));
      expect(content()).toEqual([
        ['top', ['latex'], ['org.example.cards:card']],
      ]);
    });
  });

  test('a long outline that changes completely does not block the page', async () => {
    const texts = Array.from({ length: 1200 }, (_, i) => `line ${i} of many`);
    const top = build(bullet('top', ...texts.map(text => bullet(text))));
    const before = ids();
    const service = await offer(
      markdown =>
        markdown.replace(/line (\d+) of many/g, 'Zeile $1 von vielen') +
        '\n<!-- block_id=new flavour=affine:list -->\n* new\n'
    );
    let turns = 0;
    const timer = setInterval(() => turns++);
    // Somebody writes meanwhile.
    setTimeout(() => {
      store.addBlock('affine:paragraph', { text: new Text('first') }, note, 0);
    });
    await service.acceptAll(store);
    clearInterval(timer);
    expect(turns).toBeGreaterThan(2);
    expect(note.children.map(name)).toEqual(['first', 'top', 'new']);
    expect([top, ...top.children].map(({ id }) => id)).toEqual(before);
    expect(top.children.map(name)).toEqual(
      texts.map((_, i) => `Zeile ${i} von vielen`)
    );
  }, 10_000);

  describe('a table with "|" in its cells', () => {
    function table(rows: string[][]) {
      const order = (i: number) => 'a' + i;
      const model = build([
        'table',
        undefined,
        {
          rows: Object.fromEntries(
            rows.map((_, i) => ['r' + i, { rowId: 'r' + i, order: order(i) }])
          ),
          columns: Object.fromEntries(
            rows[0].map((_, i) => [
              'c' + i,
              { columnId: 'c' + i, order: order(i) },
            ])
          ),
          cells: Object.fromEntries(
            rows.flatMap((row, i) =>
              row.map((text, j) => [`r${i}:c${j}`, { text: new Text(text) }])
            )
          ),
        },
      ]) as TableBlockModel;
      const read = () => {
        const { props } = model;
        const sort = <T extends { order: string }>(items: Record<string, T>) =>
          Object.values(items).sort((a, b) => (a.order < b.order ? -1 : 1));
        return sort(props.rows).map(({ rowId }) =>
          sort(props.columns).map(({ columnId }) =>
            props.cells[`${rowId}:${columnId}`].text.toString()
          )
        );
      };
      return { model, read };
    }

    test.each<[string, string[][], string, string, string[][]]>([
      [
        'another cell',
        [
          ['cmd', 'note'],
          ['cat a | grep b', 'keep me'],
          ['x', 'edit'],
        ],
        'edit',
        'EDIT',
        [
          ['cmd', 'note'],
          ['cat a | grep b', 'keep me'],
          ['x', 'EDIT'],
        ],
      ],
      [
        'the cell itself',
        [
          ['cmd', 'note'],
          ['cat a | grep b', 'keep me'],
        ],
        'grep b',
        'grep c',
        [
          ['cmd', 'note'],
          ['cat a | grep c', 'keep me'],
        ],
      ],
      [
        'a cell in the same row',
        [
          ['cmd', 'note'],
          ['x', 'a | b | c'],
        ],
        '|x|',
        '|y|',
        [
          ['cmd', 'note'],
          ['y', 'a | b | c'],
        ],
      ],
      [
        'a cell below such a header',
        [
          ['a|b', 'c'],
          ['x', 'edit'],
        ],
        'edit',
        'EDIT',
        [
          ['a|b', 'c'],
          ['x', 'EDIT'],
        ],
      ],
      [
        'the header',
        [
          ['a|b', 'c'],
          ['x', 'y'],
        ],
        '|c|',
        '|C|',
        [
          ['a|b', 'C'],
          ['x', 'y'],
        ],
      ],
    ])('changes %s only', async (_, before, from, to, after) => {
      const { model, read } = table(before);
      const keys = Object.keys(model.props.cells);
      await edit(markdown => markdown.replace(from, to));
      expect(note.children).toEqual([model]);
      expect(read()).toEqual(after);
      expect(Object.keys(model.props.cells)).toEqual(keys);
    });

    test('takes a new column', async () => {
      const { read } = table([
        ['a|b', 'c'],
        ['x | y', 'z'],
      ]);
      await edit(markdown =>
        markdown
          .replace('|a|b|c|', '|a|b|c|new|')
          .replace('|---|---|', '|---|---|---|')
          .replace('|x | y|z|', '|x | y|z|1|')
      );
      expect(read()).toEqual([
        ['a|b', 'c', 'new'],
        ['x | y', 'z', '1'],
      ]);
    });

    test('and one that ends with a backslash changes alone', async () => {
      const { read } = table([
        ['p', 'q', 'r'],
        ['C:\\', 'edit', 'a|b'],
        ['x', 'D:\\\\', 'E:\\'],
      ]);
      await edit(markdown => markdown.replace('edit', 'EDIT'));
      const expected = [
        ['p', 'q', 'r'],
        ['C:\\', 'EDIT', 'a|b'],
        ['x', 'D:\\\\', 'E:\\'],
      ];
      expect(read()).toEqual(expected);
      await edit(markdown => markdown.replace('|x|', '|y|'));
      expected[2][0] = 'y';
      expect(read()).toEqual(expected);
      await edit(markdown => markdown.replace('C:', 'F:'));
      expected[1][0] = 'F:\\';
      expect(read()).toEqual(expected);
    });

    test('keeps what somebody else does during the conversion', async () => {
      const { model, read } = table([
        ['p', 'q'],
        ['a', 'b'],
        ['c', 'd'],
        ['e', 'f'],
      ]);
      const peer = new Y.Doc();
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(store.spaceDoc));
      const state = Y.encodeStateVector(peer);
      peer.transact(() => {
        const block = peer.getMap<Y.Map<unknown>>('blocks').get(model.id)!;
        const add = (id: string, kind: 'row' | 'column', order: string) => {
          block.set(`prop:${kind}s.${id}.${kind}Id`, id);
          block.set(`prop:${kind}s.${id}.order`, order);
        };
        add('peer', 'row', 'a0V');
        add('side', 'column', 'a0V');
        for (const row of ['r0', 'r1', 'r2', 'r3', 'peer']) {
          for (const column of ['c0', 'c1', 'side']) {
            const key = `prop:cells.${row}:${column}.text`;
            if (!block.has(key)) block.set(key, new Y.Text('new'));
          }
        }
      });
      const service = await offer(markdown =>
        markdown.replace('|c|d|', '|g|h|\n|c|D|').replace('|e|f|\n', '')
      );
      const done = service.acceptAll(store);
      Y.applyUpdate(store.spaceDoc, Y.encodeStateAsUpdate(peer, state));
      await done;
      peer.destroy();
      expect(read()).toEqual([
        ['p', 'new', 'q'],
        ['new', 'new', 'new'],
        ['a', 'new', 'b'],
        ['g', '', 'h'],
        ['c', 'new', 'D'],
      ]);
    });
  });

  test('new text around unchanged lines reads as in any Markdown', async () => {
    build(line('one'));
    build(line('two'));
    build(bullet('three', line('four')));
    await edit(markdown =>
      markdown
        .replace('one', 'one\nmore')
        .replace('two', '```\ntwo\n```')
        .replace('    four', '    four\n    more\n\n    > five')
    );
    expect(content()).toEqual([
      ['one\nmore'],
      ['two'],
      ['three', ['four\nmore'], ['five']],
    ]);
    expect(note.children[1].flavour).toBe('affine:code');
  });

  describe('random documents', () => {
    // A small generator with a seed, so that a failure can be repeated.
    function random(seed: number) {
      let state = seed;
      return (limit: number) => {
        state = (state * 48271) % 2147483647;
        return state % limit;
      };
    }
    function make(pick: (limit: number) => number) {
      let count = 0;
      const blocks = (depth: number): Tree[] =>
        Array.from({ length: pick(depth ? 4 : 1) + (depth ? 0 : 1) }, () => {
          const word = `w${count++}x`;
          const children = depth < 3 ? blocks(depth + 1) : [];
          const kind = depth ? pick(14) : pick(5);
          const text =
            [
              `${word}\nmore`,
              `2024. ${word}`,
              `# ${word}`,
              `> a\n- ${word}`,
              `a\n\n${word}`,
            ][pick(15)] ?? word;
          const leaves = [image(), youtube, bookmark, divider, video, file()];
          if (kind >= 14 - leaves.length) return leaves[14 - 1 - kind];
          const type = ['bulleted', 'numbered', 'todo'][kind];
          if (type) return ['list', text, { type }, children];
          if (kind === 5) return ['code', `${text}\n\n    y`, {}];
          if (kind === 6) return ['paragraph', text, { type: 'h2' }, children];
          if (kind === 7) return ['paragraph', ' ' + text, {}, children];
          return ['paragraph', text, {}, children];
        });
      return { tree: blocks(0)[0], words: () => count };
    }

    test('one changed word changes nothing else', async () => {
      for (let seed = 1; seed <= 60; seed++) {
        note.children.forEach(child => store.deleteBlock(child));
        const pick = random(seed * 7919);
        const { tree } = make(pick);
        build(tree);
        const before = ids();
        const words = all().filter(model => /w\d+x/.test(name(model)));
        const word = name(words[pick(words.length)]).match(/w\d+x/)![0];
        const expected = JSON.stringify(content()).replace(word, word + 'E');
        await edit(markdown => markdown.replace(word, word + 'E'));
        // Markdown has no space at the start of a line that changes.
        const clean = (text: string) => text.replaceAll('" w', '"w');
        expect(clean(JSON.stringify(content())), `seed ${seed}`).toBe(
          clean(expected)
        );
        expect(ids(), `seed ${seed}`).toEqual(before);
      }
    });

    test('a deleted line takes only itself along', async () => {
      for (let seed = 1; seed <= 60; seed++) {
        note.children.forEach(child => store.deleteBlock(child));
        const pick = random(seed * 104729);
        build(make(pick).tree);
        const lines = all().filter(
          model =>
            model !== note.children[0] &&
            /^w\d+x$/.test(name(model)) &&
            !model.children.length
        );
        if (!lines.length) continue;
        const gone = lines[pick(lines.length)];
        const parent = store.getParent(gone)!;
        const before = all().filter(model => model !== gone);
        const structure = before.map(model => [model.id, name(model)]);
        await edit(markdown =>
          markdown.replace(new RegExp(`\\n[^\\n]*${name(gone)}\\n`), '\n')
        );
        expect(store.hasBlock(gone.id), `seed ${seed}`).toBe(false);
        expect(
          all().map(model => [model.id, name(model)]),
          `seed ${seed}`
        ).toEqual(structure);
        expect(store.hasBlock(parent.id)).toBe(true);
      }
    });
  });
});
