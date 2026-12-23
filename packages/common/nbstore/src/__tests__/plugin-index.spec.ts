import 'fake-indexeddb/auto';

import { type IndexProvider, listen } from '@affine-ext/host/search';
import { afterEach, expect, test, vi } from 'vitest';
import {
  applyUpdate,
  Doc as YDoc,
  encodeStateAsUpdate,
  Map as YMap,
} from 'yjs';

import { DummyConnection } from '../connection';
import { IndexedDBDocStorage } from '../impls/idb';
import {
  type DocIndexedClock,
  type IndexerDocument,
  type IndexerSchema,
  IndexerSyncStorageBase,
} from '../storage';
import { DummyIndexerStorage } from '../storage/dummy/indexer';
import { IndexerSyncImpl } from '../sync/indexer';

// Rows and clocks survive a restart of the worker, as they do on a device.
class Rows extends DummyIndexerStorage {
  override readonly isReadonly: boolean = false;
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

async function library(ids: string[]) {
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
    await docs.pushDocUpdate({ docId: id, bin: encodeStateAsUpdate(doc) });
  }
  const crawled: string[] = [];
  // The native apps answer this without decoding the document in JavaScript.
  Object.assign(docs, {
    crawlDocData: async (docId: string) => {
      crawled.push(docId);
      return {
        title: docId,
        summary: '',
        blocks: [
          { blockId: 'photo', flavour: 'affine:image', content: ['caption'] },
          { blockId: 'text', flavour: 'affine:paragraph', content: ['words'] },
        ],
      };
    },
  });
  const rows = new Rows();
  const clocks = new Clocks();
  return {
    rows,
    clocks,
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
