import 'fake-indexeddb/auto';

import { type IndexProvider, listen } from '@affine-ext/host/search';
import { afterEach, expect, test, vi } from 'vitest';
import {
  applyUpdate,
  Array as YArray,
  Doc as YDoc,
  encodeStateAsUpdate,
  Map as YMap,
  Text as YText,
} from 'yjs';

import { DummyConnection } from '../connection';
import { IndexedDBDocStorage } from '../impls/idb';
import {
  type DocIndexedClock,
  type IndexerDocument,
  type IndexerSchema,
  type IndexerStorage,
  IndexerSyncStorageBase,
} from '../storage';
import { DummyIndexerStorage } from '../storage/dummy/indexer';
import { IndexerSyncImpl } from '../sync/indexer';

// Rows and clocks survive a restart of the worker, as they do on a device.
const Storage: new () => IndexerStorage = DummyIndexerStorage;
class Rows extends Storage {
  override readonly isReadonly = false;
  readonly docs = new Map<string, IndexerDocument<any>>();
  readonly blocks = new Map<string, IndexerDocument<any>[]>();

  override async search(): Promise<any> {
    const nodes = [...this.docs].map(([id, row]) => ({
      id,
      score: 1,
      fields: Object.fromEntries(row.fields),
    }));
    return { nodes, pagination: {} };
  }
  override async insert(table: keyof IndexerSchema, row: any) {
    if (table === 'doc') {
      this.docs.set(row.id, row);
      return;
    }
    const docId = row.get('docId');
    this.blocks.set(docId, [...(this.blocks.get(docId) ?? []), row]);
  }
  override async update(_table: keyof IndexerSchema, row: any) {
    this.docs.set(row.id, row);
  }
  override async deleteByQuery(_table: keyof IndexerSchema, query: any) {
    this.blocks.delete(query.match);
  }
  text(docId: string) {
    return (this.blocks.get(docId) ?? []).flatMap(
      row => row.fields.get('content') ?? []
    );
  }
}

class Clocks extends IndexerSyncStorageBase {
  readonly connection = new DummyConnection();
  readonly clocks = new Map<string, DocIndexedClock>();
  async getDocIndexedClock(id: string) {
    return this.clocks.get(id) ?? null;
  }
  async setDocIndexedClock(clock: DocIndexedClock) {
    this.clocks.set(clock.docId, clock);
  }
  async clearDocIndexedClock(id: string) {
    this.clocks.delete(id);
  }
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

let workspaces = 0;

function block(flavour: string, id: string, text?: string) {
  const value = new YMap();
  value.set('sys:id', id);
  value.set('sys:flavour', flavour);
  value.set('sys:children', []);
  if (text !== undefined) value.set('prop:text', text);
  return value;
}

async function library(
  ids: string[],
  own: () => [string, YMap<unknown>][] = () => [],
  native = true
) {
  vi.stubGlobal('BUILD_CONFIG', { ...BUILD_CONFIG, enablePlugins: true });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const workspace = `plugin-index-${++workspaces}`;
  const docs = new IndexedDBDocStorage({
    id: workspace,
    flavour: 'local',
    type: 'workspace',
  });
  docs.connection.connect();
  await docs.connection.waitForConnected();
  cleanups.push(() => docs.connection.disconnect());
  const root = new YDoc();
  root.getMap('meta').set(
    'pages',
    ids.map(id => ({ id, title: id }))
  );
  await docs.pushDocUpdate({
    docId: workspace,
    bin: encodeStateAsUpdate(root),
  });
  for (const id of ids) {
    const doc = new YDoc();
    doc.getMap('blocks').set('photo', block('affine:image', 'photo'));
    doc.getMap('blocks').set('text', block('affine:paragraph', 'text'));
    doc.getMap('blocks').set('card', block('org.example:card', 'card'));
    for (const [blockId, item] of own()) {
      doc.getMap('blocks').set(blockId, item);
    }
    await docs.pushDocUpdate({ docId: id, bin: encodeStateAsUpdate(doc) });
  }
  const crawled: string[] = [];
  const extra: Record<string, unknown>[] = [];
  // The native apps answer this without decoding the document in JavaScript.
  const crawler = {
    crawlDocData: async (docId: string) => {
      crawled.push(docId);
      return {
        title: docId,
        summary: '',
        blocks: [
          { blockId: 'photo', flavour: 'affine:image', content: ['caption'] },
          { blockId: 'text', flavour: 'affine:paragraph', content: ['words'] },
          ...extra,
        ],
      };
    },
  };
  if (native) Object.assign(docs, crawler);
  const rows = new Rows();
  const clocks = new Clocks();
  return {
    workspace,
    rows,
    clocks,
    /** More blocks that the native crawler passes on. */
    native: extra,
    /** The notes read since the last call. */
    crawled: () => crawled.splice(0).sort(),
    async edit(id: string) {
      const doc = new YDoc();
      const record = await docs.getDoc(id);
      applyUpdate(doc, record!.bin);
      doc.getMap('edits').set('at', Math.random());
      await docs.pushDocUpdate({ docId: id, bin: encodeStateAsUpdate(doc) });
    },
    start() {
      const sync = new IndexerSyncImpl(
        docs,
        { local: rows, remotes: {} },
        clocks
      );
      sync.start();
      let stopped = false;
      const stop = async () => {
        if (!stopped) await sync.stop();
        stopped = true;
      };
      cleanups.push(stop);
      return { sync, stop };
    },
    window(providers: IndexProvider[], options?: Parameters<typeof listen>[2]) {
      const page = listen(
        () => workspace,
        () => providers,
        options
      );
      cleanups.push(page);
      return page;
    },
  };
}

const provider = (
  fn: IndexProvider['fn'],
  extra: Partial<IndexProvider> = {}
): IndexProvider => ({
  owner: { manifest: { id: 'org.example.scan' } },
  id: 'scan',
  version: 1,
  fn,
  ...extra,
});

const settled = async (sync: IndexerSyncImpl) => {
  // Announcements cross threads, so let them arrive before waiting.
  await new Promise(resolve => setTimeout(resolve, 100));
  await sync.waitForCompleted();
};

test(
  'unchanged notes are not read again after a restart or when a window comes or goes',
  { timeout: 120_000 },
  async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `note-${i}`);
    const notes = await library(ids);
    const calls = vi.fn(({ docId }: { docId: string }) => `scan of ${docId}`);
    const timings: Record<string, string> = {};
    const phase = async (name: string, run: () => Promise<unknown>) => {
      const start = performance.now();
      calls.mockClear();
      await run();
      const read = notes.crawled();
      timings[name] =
        `${read.length} notes read, ${calls.mock.calls.length} calls, ` +
        `${Math.round(performance.now() - start)} ms`;
      return read;
    };
    let first = notes.window([provider(calls)]);
    let worker = notes.start();
    await phase('first index', () => settled(worker.sync));
    expect(notes.rows.text('note-7')).toContain('scan of note-7');

    const restart = await phase('restart', async () => {
      await worker.stop();
      first();
      worker = notes.start();
      await settled(worker.sync);
      first = notes.window([provider(calls)]);
      await settled(worker.sync);
    });
    const join = await phase('second window opens', async () => {
      const second = notes.window([provider(calls)]);
      await settled(worker.sync);
      cleanups.push(second);
      (notes as { second?: typeof second }).second = second;
    });
    const leave = await phase('second window closes', async () => {
      (notes as { second?: () => void }).second!();
      await settled(worker.sync);
    });
    console.info('1000 notes', timings);
    expect([restart.length, join.length, leave.length]).toEqual([0, 0, 0]);
    expect(notes.rows.text('note-7')).toContain('scan of note-7');
  }
);

test(
  'an edit or a request reads one note again',
  { timeout: 20_000 },
  async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `note-${i}`);
    const notes = await library(ids);
    let text = 'before';
    const window = notes.window([provider(() => text)]);
    let { sync, stop } = notes.start();
    await settled(sync);
    notes.crawled();

    text = 'after';
    window.invalidate(['note-3', 'unknown']);
    await settled(sync);
    expect(notes.crawled()).toEqual(['note-3']);
    expect(notes.rows.text('note-3')).toContain('after');
    expect(notes.rows.text('note-3')).not.toContain('before');
    expect(notes.rows.text('note-4')).toContain('before');

    await notes.edit('note-5');
    await settled(sync);
    expect(notes.crawled()).toEqual(['note-5']);

    await stop();
    ({ sync, stop } = notes.start());
    await settled(sync);
    expect(notes.crawled()).toEqual([]);

    window.invalidate();
    await settled(sync);
    expect(notes.crawled()).toHaveLength(20);
  }
);

test('custom blocks become searchable while their plugin adds text', async () => {
  const notes = await library(['note']);
  const cards = provider(({ blockId }) => `answer in ${blockId}`, {
    flavours: ['org.example:card'],
  });
  const providers = [cards];
  const window = notes.window(providers);
  const { sync } = notes.start();
  await settled(sync);
  const rows = () =>
    notes.rows.blocks
      .get('note')!
      .map(row => [row.get('blockId'), row.get('flavour'), row.get('content')]);
  const own = [
    ['photo', 'affine:image', 'caption'],
    ['text', 'affine:paragraph', 'words'],
  ];
  expect(rows()).toEqual([
    ...own,
    ['card', 'org.example:card', 'answer in card'],
  ]);

  providers.length = 0;
  window.announce();
  await settled(sync);
  expect(rows()).toEqual(own);
});

test('text that arrives late or not at all is right after a restart', async () => {
  const notes = await library(['late', 'empty', 'failing']);
  const late = async ({ docId }: { docId: string }) => {
    await new Promise(resolve => setTimeout(resolve, 150));
    if (docId === 'failing') throw new Error('offline');
    return docId === 'late' ? 'late text' : '';
  };
  const item = provider(late, { flavours: ['affine:image'] });
  notes.window([item]);
  let { sync, stop } = notes.start();
  await settled(sync);
  await new Promise(resolve => setTimeout(resolve, 500));
  await settled(sync);
  expect(notes.rows.text('late')).toContain('late text');
  // Late text needs a second pass, but a late empty answer does not.
  expect(notes.crawled()).toEqual(['empty', 'failing', 'late', 'late']);

  await stop();
  ({ sync, stop } = notes.start());
  await settled(sync);
  expect(notes.crawled()).toEqual(['failing']);
});

test.each([
  ['all notes', undefined],
  ['this note', ['note-0']],
])(
  'text withdrawn while its note is being written is replaced (%s)',
  async (_, docIds) => {
    const notes = await library(['note-0', 'note-1', 'note-2']);
    let text = 'before';
    const window = notes.window([provider(() => text)]);
    const writing = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const remove = notes.rows.deleteByQuery.bind(notes.rows);
    vi.spyOn(notes.rows, 'deleteByQuery').mockImplementation(
      async (table, query: any) => {
        if (query.match === 'note-0') {
          writing.resolve();
          await held.promise;
        }
        await remove(table, query);
      }
    );
    const versions: number[] = [];
    const save = notes.clocks.setDocIndexedClock.bind(notes.clocks);
    vi.spyOn(notes.clocks, 'setDocIndexedClock').mockImplementation(
      async clock => {
        if (clock.docId === 'note-0') versions.push(clock.indexerVersion);
        await save(clock);
      }
    );
    // Clocks are saved after each note, as in a browser.
    Object.assign(notes.rows, { recommendRefreshInterval: 0 });
    const { sync } = notes.start();
    await writing.promise;
    text = 'after';
    window.invalidate(docIds);
    await new Promise(resolve => setTimeout(resolve, 100));
    held.resolve();
    await settled(sync);
    expect(notes.rows.text('note-0')).toEqual([
      'caption',
      'after',
      'words',
      'after',
    ]);
    // The old text never counts as final, even if the worker stops here.
    expect(versions.map(version => version > 0)).toEqual([false, true]);
  }
);

test.each([
  ['all notes', undefined],
  ['this note', ['note-2']],
])(
  'text withdrawn while clocks are being stored is not current later (%s)',
  async (_, docIds) => {
    const notes = await library(['note-0', 'note-1', 'note-2']);
    let text = 'before';
    const window = notes.window([provider(() => text)]);
    // As in the native apps, where all clocks are stored at once, and a
    // removal can overtake them.
    Object.assign(notes.clocks, { commitsIndexAtomically: true });
    Object.assign(notes.rows, { recommendRefreshInterval: 60_000 });
    const { sync } = notes.start();
    await settled(sync);
    expect(notes.clocks.clocks.size).toBe(0);
    const storing = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const save = notes.clocks.setDocIndexedClocks.bind(notes.clocks);
    vi.spyOn(notes.clocks, 'setDocIndexedClocks').mockImplementationOnce(
      async clocks => {
        storing.resolve();
        await held.promise;
        await save(clocks);
      }
    );
    const observer = new BroadcastChannel('affine-ext:index:4');
    cleanups.push(() => observer.close());
    let confirmed = 0;
    observer.onmessage = ({ data }) => {
      if (data.ack) confirmed++;
    };
    // A change of the note list stores all clocks that are pending.
    await notes.edit(notes.workspace);
    await storing.promise;
    text = 'after';
    window.invalidate(docIds);
    await new Promise(resolve => setTimeout(resolve, 100));
    const early = confirmed;
    held.resolve();
    await settled(sync);
    expect([early, confirmed]).toEqual([0, 1]);
    // The new text is not stored yet. If the app ends here, no clock may say
    // that the stored text is current.
    const stored = [...notes.clocks.clocks.keys()].sort();
    expect(stored).toEqual(docIds ? ['note-0', 'note-1'] : []);
    expect(notes.rows.text('note-2')).toContain('after');
    expect(notes.rows.text('note-2')).not.toContain('before');
  }
);

test('text from the providers of another account goes with that account', async () => {
  const notes = await library(['note']);
  const storage = () => {
    const values = new Map<string, string>();
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    };
  };
  const window = notes.window([provider(() => 'text of account A')], {
    storage: storage(),
  });
  let { sync, stop } = notes.start();
  await settled(sync);
  expect(notes.rows.text('note')).toContain('text of account A');
  await stop();
  window();

  notes.crawled();
  notes.window([], { storage: storage() });
  ({ sync, stop } = notes.start());
  await settled(sync);
  expect(notes.rows.text('note')).toEqual(['caption', 'words']);
  // Without providers there is nothing to read the next time.
  notes.crawled();
  await stop();
  ({ sync, stop } = notes.start());
  await settled(sync);
  expect(notes.crawled()).toEqual([]);
});

test('a provider is asked for every block type that it names', async () => {
  const text = (value: string) => {
    const content = new YText();
    content.insert(0, value);
    return content;
  };
  const crawled = [
    'page',
    'paragraph',
    'list',
    'code',
    'embed-linked-doc',
    'embed-synced-doc',
    'attachment',
    'image',
    'surface',
    'database',
    'latex',
    'table',
    'bookmark',
    'embed-youtube',
    'embed-figma',
    'embed-github',
    'embed-loom',
  ];
  const others = [
    'note',
    'callout',
    'divider',
    'edgeless-text',
    'embed-html',
    'embed-iframe',
    'frame',
    'surface-ref',
  ];
  const types = [...crawled, ...others];
  const notes = await library(
    ['note'],
    () =>
      types.map(type => {
        const item = block(`affine:${type}`, type);
        item.set('prop:title', text('title'));
        item.set('prop:text', text('text'));
        item.set('prop:pageId', 'note');
        item.set('prop:sourceId', 'file');
        const elements = new YMap();
        elements.set('type', '$blocksuite:internal:native$');
        elements.set('value', new YMap());
        item.set('prop:elements', elements);
        if (type === 'page') {
          item.set('sys:children', YArray.from(types.slice(1)));
        }
        return [type, item];
      }),
    false
  );
  const asked: string[] = [];
  const flavours = types.map(type => `affine:${type}`);
  notes.window([
    provider(
      ({ blockId, flavour }) => {
        asked.push(flavour);
        return `from ${blockId}`;
      },
      { flavours }
    ),
  ]);
  const { sync } = notes.start();
  await settled(sync);
  // Each block once: neither missing nor passed on by both crawlers.
  const rows = notes.rows.blocks
    .get('note')!
    .map(row => String(row.get('blockId')));
  expect(rows.sort()).toEqual([...types].sort());
  expect([...new Set(asked)].sort()).toEqual(flavours.sort());
  expect(notes.rows.text('note')).toContain('from callout');
});

test('native tables with text only in the native projection keep cell references', async () => {
  const notes = await library(['note'], () => {
    const page = block('affine:page', 'page');
    page.set('prop:title', new YText('Schedule'));
    page.set('sys:children', YArray.from(['body']));
    const body = block('affine:note', 'body');
    body.set('sys:children', YArray.from(['table']));
    const table = block('affine:table', 'table');
    const text = new YText();
    text.insert(0, ' ', {
      reference: { type: 'LinkedPage', pageId: 'visible' },
    });
    table.set('prop:cells.r:c.text', text);
    return [
      ['page', page],
      ['body', body],
      ['table', table],
    ];
  });
  notes.native.push({
    blockId: 'table',
    flavour: 'affine:table',
    content: [' '],
  });
  const { sync } = notes.start();
  await settled(sync);
  const item = notes.rows.blocks
    .get('note')
    ?.find(row => row.get('blockId') === 'table');
  expect(item?.fields.get('refDocId')).toEqual(['visible']);
  expect(item?.fields.get('ref')).toEqual(['{"docId":"visible"}']);
});

test('native database links exclude the cells of removed columns when the native parser retained them', async () => {
  const notes = await library(['note'], () => {
    const page = block('affine:page', 'page');
    page.set('prop:title', new YText('Schedule'));
    page.set('sys:children', YArray.from(['body']));
    const body = block('affine:note', 'body');
    body.set('sys:children', YArray.from(['db']));
    const database = block('affine:database', 'db');
    database.set('sys:children', YArray.from(['row']));
    database.set('prop:title', new YText('Info'));
    database.set(
      'prop:columns',
      YArray.from([
        new YMap([
          ['id', 'live'],
          ['type', 'rich-text'],
        ]),
      ])
    );
    const cell = (pageId: string) => {
      const text = new YText();
      text.insert(0, ' ', { reference: { type: 'LinkedPage', pageId } });
      return new YMap([['value', text]]);
    };
    const row = block('affine:paragraph', 'row');
    row.set('prop:text', new YText('source'));
    database.set(
      'prop:cells',
      new YMap([
        [
          'row',
          new YMap([
            ['live', cell('visible')],
            ['removed', cell('old')],
          ]),
        ],
      ])
    );
    return [
      ['page', page],
      ['body', body],
      ['db', database],
      ['row', row],
    ];
  });
  notes.native.push({
    blockId: 'db',
    flavour: 'affine:database',
    refDocId: ['visible', 'old'],
    refInfo: ['{"docId":"visible"}', '{"docId":"old"}'],
  });
  const { sync } = notes.start();
  await settled(sync);
  const item = notes.rows.blocks
    .get('note')
    ?.find(row => row.get('blockId') === 'db');
  expect(item?.fields.get('refDocId')).toEqual(['visible']);
  expect(item?.fields.get('ref')).toEqual(['{"docId":"visible"}']);
});

test('a block that only the native crawler passes on is not added again', async () => {
  const flavour = 'affine:embed-iframe';
  const notes = await library(['note'], () => [
    ['page', block(flavour, 'page')],
    ['other', block('affine:callout', 'other')],
  ]);
  notes.native.push({ blockId: 'page', flavour, additional: '{"kept":true}' });
  const asked: string[] = [];
  notes.window([
    provider(
      ({ blockId }) => {
        asked.push(blockId);
        return `from ${blockId}`;
      },
      { flavours: [flavour, 'affine:callout'] }
    ),
  ]);
  const { sync } = notes.start();
  await settled(sync);
  expect(asked.sort()).toEqual(['other', 'page']);
  const rows = notes.rows.blocks
    .get('note')!
    .filter(row => /page|other/.test(String(row.get('blockId'))))
    .map(row => [
      row.get('blockId'),
      row.get('content'),
      row.get('additional'),
    ]);
  expect(rows).toEqual([
    ['page', 'from page', '{"kept":true}'],
    ['other', 'from other', undefined],
  ]);
});
