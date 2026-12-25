import 'fake-indexeddb/auto';

import { OpClient, OpConsumer } from '@toeverything/infra/op';
import { openDB, unwrap } from 'idb';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { applyUpdate, Doc as YDoc } from 'yjs';

import { SocketConnection } from '../impls/cloud/socket';
import {
  idbStorages,
  IndexedDBDocStorage,
  IndexedDBDocSyncStorage,
} from '../impls/idb';
import { IDBConnection } from '../impls/idb/db';
import { migrator } from '../impls/idb/schema';
import type { WorkspaceState } from '../storage';
import { StoreManagerClient, type WorkerInitOptions } from '../worker/client';
import {
  StoreManagerConsumer,
  type WorkerManagerOps,
} from '../worker/consumer';

/** Stands for the server, which has the account of this browser. */
class Remote extends IndexedDBDocStorage {
  static override readonly identifier = 'Remote' as never;
  static online = true;
  readonly workspaceStateScope = 'account-a';

  override async pushDocUpdate(
    ...args: Parameters<IndexedDBDocStorage['pushDocUpdate']>
  ) {
    if (!Remote.online) throw new Error('offline');
    return super.pushDocUpdate(...args);
  }

  async getWorkspaceState(): Promise<WorkspaceState> {
    if (!Remote.online) throw new Error('offline');
    return {
      docs: Object.entries(await this.getDocTimestamps()).map(
        ([docId, timestamp]) => ({
          docId,
          timestamp: timestamp.getTime(),
          lifecycle: null,
          lifecycleChangedAt: null,
        })
      ),
      clocks: {},
    };
  }
}

let test_ = 0;
let id = '';
const local = () => ({ id, flavour: 'local', type: 'workspace' as const });
const server = () => ({ id, flavour: 'remote', type: 'workspace' as const });
const dbName = () => `local:workspace:${id}`;
const ended: (() => void)[] = [];
const listen = vi.spyOn(IDBDatabase.prototype, 'addEventListener');

beforeEach(() => {
  id = `removed-${++test_}`;
  Remote.online = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  ended.splice(0).forEach(end => end());
  // The one question of a worker must not reach the next test.
  await new Promise(resolve => setTimeout(resolve, 50));
});

function startWorker() {
  const worker = new StoreManagerConsumer([...idbStorages, Remote]);
  const openTab = (withServer = true) => {
    const { port1, port2 } = new MessageChannel();
    worker.bindConsumer(new OpConsumer<WorkerManagerOps>(port2));
    const manager = new StoreManagerClient(new OpClient(port1));
    /** Whether the database was there when files were stored. */
    const files: boolean[] = [];
    manager.removedData.start(async () => {
      files.push((await names()).includes(dbName()));
    });
    const states: unknown[] = [];
    manager.removedData.state$.subscribe(state => states.push(state));
    const options = {
      local: {
        doc: { name: 'IndexedDBDocStorage', opts: local() },
        docSync: { name: 'IndexedDBDocSyncStorage', opts: local() },
      },
      remotes: withServer
        ? { cloud: { doc: { name: 'Remote', opts: server() } } }
        : {},
    } as unknown as WorkerInitOptions;
    const docs = manager.open(id, options).store.docFrontend;
    docs.start();
    ended.push(() => {
      docs.stop();
      manager.dispose();
    });
    const note = (guid: string) => {
      const doc = new YDoc({ guid });
      docs.connectDoc(doc);
      return doc;
    };
    return { manager, docs, note, states, files, removed: manager.removedData };
  };
  return { worker, openTab };
}

const names = async () => (await indexedDB.databases()).map(db => db.name);

async function read(options: ReturnType<typeof local>, docId: string) {
  const storage = new IndexedDBDocStorage(options);
  storage.connection.connect();
  try {
    await storage.connection.waitForConnected();
    const record = await storage.getDoc(docId);
    if (!record) return null;
    const doc = new YDoc();
    applyUpdate(doc, record.bin);
    expect(doc.store.pendingStructs).toBeNull();
    return doc.getMap('test').toJSON();
  } finally {
    storage.connection.disconnect();
  }
}

/** The browser closes the database, after removing its data or not. */
async function drop(name = dbName(), removes = true) {
  const last = listen.mock.contexts
    .map((raw, i) => ({ raw: raw as IDBDatabase, args: listen.mock.calls[i] }))
    .findLast(({ raw, args }) => raw.name === name && args[0] === 'close')!;
  last.raw.close();
  if (removes) {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = resolve;
      request.onerror = reject;
    });
  }
  // fake-indexeddb cannot dispatch this event.
  (last.args[1] as EventListener).call(last.raw, new Event('close'));
}

const stateOf = (tab: { removed: StoreManagerClient['removedData'] }) =>
  firstValueFrom(tab.removed.state$);

test('one question for all tabs, and nothing is stored or sent before the answer', async () => {
  const { openTab } = startWorker();
  const tabs = [openTab(), openTab()];
  const [first, second] = tabs;
  for (const docId of ['read', 'typed']) await first.docs.createDoc(docId);
  const read1 = first.note('read');
  const typed = second.note('typed');
  read1.getMap('test').set('before', true);
  typed.getMap('test').set('before', true);
  await vi.waitFor(async () => {
    expect(await read(server(), 'read')).toEqual({ before: true });
    expect(await read(server(), 'typed')).toEqual({ before: true });
  });

  Remote.online = false;
  await first.docs.createDoc('offline');
  const offline = first.note('offline');
  offline.getMap('test').set('before', true);
  await first.docs.waitForUpdated('offline');

  const signIn = vi.spyOn(SocketConnection, 'resetAllConnections');
  await drop();
  await vi.waitFor(async () => {
    for (const tab of tabs) expect(await stateOf(tab)).toBe('asking');
  });
  Remote.online = true;
  typed.getMap('test').set('after', true);
  offline.getMap('test').set('after', true);
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(await names()).not.toContain(dbName());
  expect(await read(server(), 'typed')).toEqual({ before: true });
  expect(await read(server(), 'offline')).toBeNull();
  expect(second.docs.updating).toBe(true);
  expect(signIn).not.toHaveBeenCalled();

  await second.removed.answer('keep');
  // A second click, or one in the other tab, changes nothing.
  await first.removed.answer('reload');
  expect(signIn).toHaveBeenCalled();
  await Promise.all(tabs.map(tab => tab.removed.settled()));
  expect(await read(local(), 'read')).toEqual({ before: true });
  for (const docId of ['typed', 'offline']) {
    expect(await read(local(), docId)).toEqual({ before: true, after: true });
  }
  await vi.waitFor(
    async () => {
      for (const docId of ['typed', 'offline']) {
        expect(await read(server(), docId)).toEqual({
          before: true,
          after: true,
        });
      }
    },
    { timeout: 12_000 }
  );
  typed.getMap('test').set('later', true);
  await vi.waitFor(async () => {
    expect(await read(server(), 'typed')).toHaveProperty('later');
  });
  for (const { states } of tabs) {
    expect(states.filter(state => state === 'asking')).toHaveLength(1);
    expect(states).not.toContain('reload');
  }
}, 30_000);

test('a kept note that the server never got is still known as such', async () => {
  const { openTab } = startWorker();
  const tab = openTab();
  await tab.docs.createDoc('sent');
  tab.note('sent').getMap('test').set('text', 1);
  await vi.waitFor(async () =>
    expect(await read(server(), 'sent')).toEqual({ text: 1 })
  );
  Remote.online = false;
  await tab.docs.createDoc('unsent');
  tab.note('unsent').getMap('test').set('text', 2);
  await tab.docs.waitForUpdated('unsent');
  await drop();
  await vi.waitFor(async () => expect(await stateOf(tab)).toBe('asking'));
  await tab.removed.answer('keep');
  await tab.removed.settled();

  const metadata = new IndexedDBDocSyncStorage(local());
  metadata.connection.connect();
  await metadata.connection.waitForConnected();
  const state = await metadata.getPeerWorkspaceState('account-a', id);
  metadata.connection.disconnect();
  expect(state.ready).toBe(true);
  expect(
    Object.fromEntries(state.docs.map(doc => [doc.docId, doc.pendingCreate]))
  ).toEqual({ sent: false, unsent: true });
});

test('after "Reload" nothing of the open pages comes back', async () => {
  const { openTab } = startWorker();
  const tabs = [openTab(false), openTab(false)];
  const note = tabs[0].note('note');
  note.getMap('test').set('before', true);
  await tabs[0].docs.waitForUpdated('note');
  await drop();
  await vi.waitFor(async () => {
    for (const tab of tabs) expect(await stateOf(tab)).toBe('asking');
  });
  await tabs[1].removed.answer('reload');
  await vi.waitFor(async () => {
    for (const tab of tabs) expect(await stateOf(tab)).toBe('reload');
  });
  note.getMap('test').set('after', true);

  const fresh = openTab(false);
  await fresh.docs.waitForUpdated();
  const again = fresh.note('note');
  await fresh.docs.waitForDocLoaded('note');
  expect(again.getMap('test').toJSON()).toEqual({});
  again.getMap('test').set('new', true);
  await fresh.docs.waitForUpdated('note');
  expect(await read(local(), 'note')).toEqual({ new: true });
  expect(fresh.states).toEqual([null]);
  // Who stayed because of other unsaved work must not hear that all is well.
  expect(await stateOf(tabs[0])).toBe('reload');
});

test('kept notes are stored as soon as the database is open', async () => {
  const { openTab } = startWorker();
  const tab = openTab(false);
  const note = tab.note('note');
  note.getMap('test').set('before', true);
  await tab.docs.waitForUpdated('note');
  await drop();
  await vi.waitFor(async () => expect(await stateOf(tab)).toBe('asking'));
  note.getMap('test').set('after', true);
  // By then the next attempt of the page itself is seconds away.
  await new Promise(resolve => setTimeout(resolve, 4000));
  const database = IDBConnection.prototype as unknown as {
    open(anyway?: true): Promise<unknown>;
  };
  const { open } = database;
  vi.spyOn(database, 'open').mockImplementationOnce(async function (
    this: typeof database,
    ...args
  ) {
    await new Promise(resolve => setTimeout(resolve, 300));
    return open.apply(this, args);
  });
  await tab.removed.answer('keep');
  const start = Date.now();
  await tab.removed.settled();
  expect(Date.now() - start).toBeLessThan(1500);
  expect(tab.files).toEqual([true]);
  expect(await read(local(), 'note')).toEqual({ before: true, after: true });
}, 10_000);

test('no question while the notes are still there', async () => {
  const { openTab } = startWorker();
  const tab = openTab(false);
  const note = tab.note('note');
  note.getMap('test').set('before', true);
  await tab.docs.waitForUpdated('note');
  await drop(dbName(), false);
  note.getMap('test').set('after', true);
  await vi.waitFor(
    async () =>
      expect(await read(local(), 'note')).toEqual({
        before: true,
        after: true,
      }),
    { timeout: 3000 }
  );
  await tab.removed.settled();
  expect(tab.states).not.toContain('asking');
});

test('an empty database that something else has made is lost data too, and each loss asks once', async () => {
  const { openTab } = startWorker();
  const tab = openTab(false);
  const note = tab.note('note');
  note.getMap('test').set('before', true);
  await tab.docs.waitForUpdated('note');
  const other = new IndexedDBDocStorage({ ...local(), flavour: 'other' });
  ended.push(() => other.connection.disconnect());
  other.connection.connect();
  await other.connection.waitForConnected();
  await other.pushDocUpdate({ docId: 'x', bin: new Uint8Array([0, 0]) });

  for (const loss of [1, 2]) {
    await drop();
    // As the list of workspaces does to read a name.
    (
      await openDB(dbName(), migrator.version, {
        upgrade: migrator.migrate as never,
      })
    ).close();
    await vi.waitFor(async () => expect(await stateOf(tab)).toBe('asking'));
    if (loss === 1) {
      // Lost with the other one, but found after the answer.
      other.connection.retryDelay = 10;
      const raw = unwrap(other.connection.inner.db);
      expect(raw.name).toContain('other');
      const reopen = vi
        .spyOn(
          other.connection as unknown as { getRetryDelay(): number },
          'getRetryDelay'
        )
        .mockReturnValue(1000);
      await drop(raw.name);
      reopen.mockRestore();
    }
    await tab.removed.answer('keep');
    await tab.removed.settled();
    expect(await read(local(), 'note')).toEqual({ before: true });
    expect(tab.states.filter(state => state === 'asking')).toHaveLength(loss);
  }
  await other.connection.waitForConnected();
}, 15_000);

test('the storage of a page closes once when the page is gone without a word', async () => {
  const { worker, openTab } = startWorker();
  const tab = openTab(false);
  await tab.docs.waitForUpdated();
  const { storePool, storeDisposers } = worker as unknown as {
    storePool: Map<string, { refCount: number }>;
    storeDisposers: Map<string, unknown>;
  };
  // What a browser does to the ports of a page that it unloads.
  const other = openTab(false);
  await other.docs.waitForUpdated();
  expect(storePool.get(id)?.refCount).toBe(2);
  const client = (
    tab.manager as unknown as {
      connections: Map<string, { store: { client: { port: MessagePort } } }>;
    }
  ).connections
    .values()
    .next().value!;
  client.store.client.port.close();
  await vi.waitFor(() => expect(storePool.get(id)?.refCount).toBe(1));
  expect(storeDisposers.size).toBe(1);
  tab.manager.dispose();
  await other.note('note').whenSynced;
  other.manager.dispose();
  await vi.waitFor(() => expect(storePool.size).toBe(0));
});
