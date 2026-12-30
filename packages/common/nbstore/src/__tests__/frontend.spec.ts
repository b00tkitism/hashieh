import 'fake-indexeddb/auto';

import { firstValueFrom } from 'rxjs';
import { expect, test, vitest } from 'vitest';
import { Awareness } from 'y-protocols/awareness.js';
import { Doc as YDoc, encodeStateAsUpdate, mergeUpdates } from 'yjs';

import { AwarenessFrontend } from '../frontend/awareness';
import { DocFrontend } from '../frontend/doc';
import { BroadcastChannelAwarenessStorage } from '../impls/broadcast-channel/awareness';
import { IndexedDBDocStorage } from '../impls/idb';
import type { DocStorage } from '../storage';
import { AwarenessSyncImpl } from '../sync/awareness';
import { DocSyncImpl } from '../sync/doc';
import { StoreManagerClient } from '../worker/client';
import { expectYjsEqual } from './utils';

test.each([false, true])(
  'document merge and permanent deletion: %s',
  async customMerge => {
    const merge = customMerge
      ? vitest.fn(async (updates: Uint8Array[]) => mergeUpdates(updates))
      : undefined;
    const doc1 = new YDoc({
      guid: 'test-doc',
    });
    doc1.getMap('test').set('hello', 'world');

    const docStorage = new IndexedDBDocStorage({
      id: 'ws1',
      flavour: `a-${customMerge}`,
      type: 'workspace',
      mergeUpdates: merge,
    });

    docStorage.connection.connect();

    await docStorage.connection.waitForConnected();

    const frontend1 = new DocFrontend(docStorage, DocSyncImpl.dummy, {
      mergeUpdates: merge,
    });
    frontend1.start();
    frontend1.connectDoc(doc1);
    await vitest.waitFor(async () => {
      const doc = await docStorage.getDoc('test-doc');
      expectYjsEqual(doc!.bin, {
        test: {
          hello: 'world',
        },
      });
    });

    const doc2 = new YDoc({
      guid: 'test-doc',
    });
    const frontend2 = new DocFrontend(docStorage, DocSyncImpl.dummy, {
      mergeUpdates: merge,
    });
    frontend2.start();
    frontend2.connectDoc(doc2);

    await vitest.waitFor(async () => {
      expectYjsEqual(doc2, {
        test: {
          hello: 'world',
        },
      });
    });
    await frontend1.waitForUpdated('test-doc');
    await frontend2.waitForUpdated('test-doc');
    doc2.destroy();
    frontend2.stop();
    const lifecycle = vitest.fn(async (_id: string, action: string) => {
      if (action === 'delete') {
        doc1.destroy();
        await frontend1.waitForUpdated('test-doc');
        await docStorage.deleteDoc('test-doc');
      }
      return { timestamp: new Date(1000) };
    });
    Object.assign(docStorage, { applyDocLifecycle: lifecycle });
    await frontend1.applyDocLifecycle('test-doc', 'trash');
    expect(await docStorage.getDoc('test-doc')).not.toBeNull();
    lifecycle.mockRejectedValueOnce(new Error('Delete denied'));
    await expect(
      frontend1.applyDocLifecycle('test-doc', 'delete')
    ).rejects.toThrow('Delete denied');
    expect(await docStorage.getDoc('test-doc')).not.toBeNull();

    if (merge) {
      expect(merge).toHaveBeenCalled();
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      merge.mockImplementationOnce(async updates => {
        entered.resolve();
        await release.promise;
        return mergeUpdates(updates);
      });
      doc1.getMap('test').set('late', 'save');
      await entered.promise;
      const deleted = vitest.spyOn(docStorage, 'deleteDoc');
      const removing = frontend1.applyDocLifecycle('test-doc', 'delete');
      await vitest.waitFor(() => expect(lifecycle).toHaveBeenCalledTimes(3));
      expect(deleted).not.toHaveBeenCalled();
      release.resolve();
      await removing;
    } else {
      await frontend1.applyDocLifecycle('test-doc', 'delete');
    }
    expect(await docStorage.getDoc('test-doc')).toBeNull();
    frontend1.stop();
    if (merge) {
      const otherStorage = new IndexedDBDocStorage({
        id: 'ws1',
        flavour: `a-${customMerge}`,
        type: 'workspace',
      });
      otherStorage.connection.connect();
      await otherStorage.connection.waitForConnected();
      for (const action of ['append', 'compact', 'delete', 'recreate']) {
        const body = new YDoc({ guid: `compaction-${action}` });
        body.getMap('test').set('value', 'original');
        const first = await docStorage.pushDocUpdate({
          docId: body.guid,
          bin: encodeStateAsUpdate(body),
        });
        if (action === 'compact' || action === 'delete')
          await docStorage.getDoc(body.guid);
        body.getMap('test').set('second', true);
        const second = await docStorage.pushDocUpdate({
          docId: body.guid,
          bin: encodeStateAsUpdate(body),
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        merge.mockImplementationOnce(async updates => {
          entered.resolve();
          await release.promise;
          return mergeUpdates(updates);
        });
        const reading = docStorage.getDoc(body.guid);
        await entered.promise;
        try {
          if (action === 'append' || action === 'compact') {
            if (action === 'compact') await otherStorage.getDoc(body.guid);
            body.getMap('test').set('late', true);
            await otherStorage.pushDocUpdate({
              docId: body.guid,
              bin: encodeStateAsUpdate(body),
            });
          } else {
            await otherStorage.deleteDoc(body.guid);
            expect(await otherStorage.getDoc(body.guid)).toBeNull();
            if (action === 'recreate') {
              const replacement = new YDoc({ guid: body.guid });
              replacement.getMap('replacement').set('value', 'new document');
              for (const clock of [first, second]) {
                const now = vitest
                  .spyOn(Date, 'now')
                  .mockReturnValue(clock.timestamp.getTime());
                try {
                  await otherStorage.pushDocUpdate({
                    docId: body.guid,
                    bin: encodeStateAsUpdate(replacement),
                  });
                } finally {
                  now.mockRestore();
                }
              }
              replacement.destroy();
            }
          }
        } finally {
          release.resolve();
        }
        const captured = await reading;
        expectYjsEqual(captured!.bin, {
          test: { value: 'original', second: true },
        });
        const snapshot = await otherStorage.db.get('snapshots', body.guid);
        const pending = await otherStorage.db.getAllFromIndex(
          'updates',
          'docId',
          body.guid
        );
        if (action === 'append' || action === 'compact') {
          expectYjsEqual(snapshot!.bin, {
            test: { value: 'original', second: true },
          });
          expect(pending).toHaveLength(1);
        } else {
          expect(snapshot).toBeUndefined();
          expect(pending).toHaveLength(action === 'recreate' ? 2 : 0);
        }
        if (action === 'delete') {
          expect(await otherStorage.getDoc(body.guid)).toBeNull();
          expect(await otherStorage.getDocTimestamp(body.guid)).toBeNull();
        } else {
          const current = await otherStorage.getDoc(body.guid);
          expectYjsEqual(
            current!.bin,
            action === 'recreate'
              ? { test: {}, replacement: { value: 'new document' } }
              : { test: { value: 'original', second: true, late: true } }
          );
        }
        body.destroy();
      }
      otherStorage.connection.disconnect();
    }
  }
);

test('awareness', async () => {
  const storage1 = new BroadcastChannelAwarenessStorage({
    id: 'ws1:a',
  });

  const storage2 = new BroadcastChannelAwarenessStorage({
    id: 'ws1:b',
  });

  storage1.connection.connect();
  storage2.connection.connect();

  await storage1.connection.waitForConnected();
  await storage2.connection.waitForConnected();

  // peer a
  const docA = new YDoc({ guid: 'test-doc' });
  docA.clientID = 1;
  const awarenessA = new Awareness(docA);

  // peer b
  const docB = new YDoc({ guid: 'test-doc' });
  docB.clientID = 2;
  const awarenessB = new Awareness(docB);

  // peer c
  const docC = new YDoc({ guid: 'test-doc' });
  docC.clientID = 3;
  const awarenessC = new Awareness(docC);

  {
    const sync = new AwarenessSyncImpl({
      local: storage1,
      remotes: {
        b: storage2,
      },
    });
    const frontend = new AwarenessFrontend(sync);
    frontend.connectAwareness(awarenessA);
    frontend.connectAwareness(awarenessB);
  }
  {
    const sync = new AwarenessSyncImpl({
      local: storage2,
      remotes: {
        a: storage1,
      },
    });
    const frontend = new AwarenessFrontend(sync);
    frontend.connectAwareness(awarenessC);
  }

  awarenessA.setLocalState({
    hello: 'world',
  });

  await vitest.waitFor(() => {
    expect(awarenessB.getStates().get(1)).toEqual({
      hello: 'world',
    });
    expect(awarenessC.getStates().get(1)).toEqual({
      hello: 'world',
    });
  });

  awarenessB.setLocalState({
    foo: 'bar',
  });

  await vitest.waitFor(() => {
    expect(awarenessA.getStates().get(2)).toEqual({
      foo: 'bar',
    });
    expect(awarenessC.getStates().get(2)).toEqual({
      foo: 'bar',
    });
  });

  awarenessC.setLocalState({
    baz: 'qux',
  });

  await vitest.waitFor(() => {
    expect(awarenessA.getStates().get(3)).toEqual({
      baz: 'qux',
    });
    expect(awarenessB.getStates().get(3)).toEqual({
      baz: 'qux',
    });
  });
});

test('doc priority requests accumulate and deletion discards a late load', async () => {
  const docStorage = new IndexedDBDocStorage({
    id: 'ws-priority',
    flavour: 'a',
    type: 'workspace',
  });

  docStorage.connection.connect();

  await docStorage.connection.waitForConnected();

  const frontend = new DocFrontend(docStorage, DocSyncImpl.dummy);

  // two holders prioritize the same doc, then one of them goes away
  frontend.addPriority('high', 10);
  const releaseSecondHolder = frontend.addPriority('high', 10);
  releaseSecondHolder();

  frontend.addPriority('low', 5);

  const loadOrder: string[] = [];
  const releaseLoad = Promise.withResolvers<void>();
  vitest.spyOn(docStorage, 'getDoc').mockImplementation(async docId => {
    loadOrder.push(docId);
    if (docId === 'low') await releaseLoad.promise;
    return null;
  });

  // both load jobs are queued before the main loop starts, so the queue
  // priority alone decides which doc is loaded first
  frontend.connectDoc(new YDoc({ guid: 'low' }));
  frontend.connectDoc(new YDoc({ guid: 'high' }));

  frontend.start();

  await vitest.waitFor(
    () => {
      expect(loadOrder).toEqual(['high', 'low']);
    },
    { timeout: 2000 }
  );

  await docStorage.deleteDoc('low');
  releaseLoad.resolve();
  await frontend.waitForUpdated('low');
  expect((await firstValueFrom(frontend.docState$('low'))).loaded).toBe(false);
  frontend.stop();
});

test('a doc that this device cannot load or save is kept and tried again, while others go on', async () => {
  const options = {
    id: 'ws-held',
    flavour: 'held',
    type: 'workspace' as const,
  };
  const storage = new IndexedDBDocStorage(options);
  storage.connection.connect();
  await storage.connection.waitForConnected();
  const stored = new YDoc();
  stored.getMap('test').set('stored', 1);
  await storage.pushDocUpdate({
    docId: 'held',
    bin: encodeStateAsUpdate(stored),
  });
  const full = Object.assign(new Error('Disk full'), {
    name: 'QuotaExceededError',
  });
  let broken: string | undefined = 'load';
  const getDoc = storage.getDoc.bind(storage);
  vitest.spyOn(storage, 'getDoc').mockImplementation(async docId => {
    if (docId === 'held' && broken === 'load') throw full;
    return getDoc(docId);
  });
  const push = storage.pushDocUpdate.bind(storage);
  const pushes = vitest
    .spyOn(storage, 'pushDocUpdate')
    .mockImplementation(async (update, origin) => {
      if (update.docId === 'held' && broken === 'save') throw full;
      return push(update, origin);
    });
  const logged = vitest.spyOn(console, 'error').mockImplementation(() => {});
  const frontend = new DocFrontend(storage, DocSyncImpl.dummy);
  const state = () => firstValueFrom(frontend.docState$('held'));
  const held = new YDoc({ guid: 'held' });
  const other = new YDoc({ guid: 'other' });
  try {
    frontend.start();
    frontend.connectDoc(held);
    await vitest.waitFor(async () =>
      expect((await state()).localError?.name).toBe('QuotaExceededError')
    );
    // An edit before the content is there must not get lost.
    held.getMap('test').set('early', 2);
    frontend.connectDoc(other);
    other.getMap('test').set('hello', 'world');
    await frontend.waitForUpdated('other');
    expectYjsEqual((await getDoc('other'))!.bin, { test: { hello: 'world' } });
    expect(await state()).toMatchObject({ loaded: false, updating: true });
    broken = undefined;
    await frontend.waitForUpdated('held');
    expect(await state()).toMatchObject({
      loaded: true,
      updating: false,
      localError: null,
    });
    expectYjsEqual(held, { test: { stored: 1, early: 2 } });

    broken = 'save';
    held.getMap('test').set('late', 3);
    await vitest.waitFor(async () =>
      expect((await state()).localError).toEqual({
        name: 'QuotaExceededError',
        message: 'Disk full',
      })
    );
    const attempts = pushes.mock.calls.length;
    // Typing on does not try a full disk with every key.
    for (let i = 0; i < 5; i++) {
      held.getMap('test').set('late', i);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(pushes.mock.calls.length).toBe(attempts);
    expect(logged).toHaveBeenCalledTimes(2);
    broken = undefined;
    await frontend.waitForUpdated('held');
    expectYjsEqual((await getDoc('held'))!.bin, {
      test: { stored: 1, early: 2, late: 4 },
    });

    broken = 'save';
    held.getMap('test').set('late', 5);
    await vitest.waitFor(async () =>
      expect((await state()).localError).not.toBeNull()
    );
    held.destroy();
    expect(await state()).toMatchObject({ updating: false, localError: null });
  } finally {
    logged.mockRestore();
    frontend.stop();
    held.destroy();
    other.destroy();
    storage.connection.disconnect();
  }
});

test('changes that this device refuses or does not answer are reported, slow ones are not', async () => {
  vitest.useFakeTimers();
  const logged = vitest.spyOn(console, 'error').mockImplementation(() => {});
  let store: () => Promise<unknown> = async () => {};
  const storage = {
    connection: { waitForConnected: async () => {} },
    subscribeDocUpdate: () => () => {},
    getDoc: async () => null,
    pushDocUpdate: () => store(),
  } as unknown as DocStorage;
  const frontend = new DocFrontend(storage, DocSyncImpl.dummy);
  const other = new DocFrontend(storage, DocSyncImpl.dummy);
  const unstored = () => [...DocFrontend.unstored$.value];
  const seen: boolean[] = [];
  const watching = DocFrontend.unstored$.subscribe(all =>
    seen.push(all.has(frontend))
  );
  const doc = new YDoc({ guid: 'typed' });
  let count = 0;
  const type = () => doc.getMap('test').set('typed', count++);
  const pass = (seconds: number) =>
    vitest.advanceTimersByTimeAsync(seconds * 1000);
  const slow = (seconds: number) => () =>
    new Promise(resolve => setTimeout(resolve, seconds * 1000));
  const refuse = async () => {
    throw Object.assign(new Error(), { name: 'QuotaExceededError' });
  };
  try {
    frontend.start();
    other.start();
    frontend.connectDoc(doc);
    await pass(1);

    // Much is waiting for a long time, but the answers come.
    store = slow(12);
    for (let i = 0; i < 60; i++) {
      type();
      await pass(1);
    }
    await pass(30);
    // One failure is no refusal.
    store = refuse;
    type();
    await pass(0.5);
    store = async () => {};
    await pass(5);
    expect(frontend.updating).toBe(false);
    expect(seen).toEqual([false]);

    store = refuse;
    type();
    await pass(5);
    expect(unstored()).toEqual([frontend]);
    // It stays during each new attempt.
    store = slow(3);
    await pass(4);
    expect(seen).toEqual([false, true]);
    await pass(20);
    expect(unstored()).toEqual([]);

    let answer = () => {};
    store = () => new Promise<void>(resolve => (answer = resolve));
    type();
    // The computer sleeps, which is no time without an answer.
    vitest.setSystemTime(Date.now() + 3_600_000);
    await pass(13);
    expect(unstored()).toEqual([]);
    await pass(5);
    expect(unstored()).toEqual([frontend]);
    store = async () => {};
    answer();
    await pass(0);
    expect(unstored()).toEqual([]);

    store = refuse;
    type();
    await pass(5);
    expect(unstored()).toEqual([frontend]);
    frontend.stop();
    expect(unstored()).toEqual([]);
    other.stop();
    expect(vitest.getTimerCount()).toBe(0);
  } finally {
    frontend.stop();
    other.stop();
    doc.destroy();
    watching.unsubscribe();
    logged.mockRestore();
    vitest.useRealTimers();
  }
});

test('storing goes on after "Stay" and in a page that the browser keeps', () => {
  const call = vitest.fn(async (_op: string, ..._args: unknown[]) => {});
  const manager = new StoreManagerClient({
    call,
  } as unknown as ConstructorParameters<typeof StoreManagerClient>[0]);
  manager.open('store', {} as Parameters<StoreManagerClient['open']>[1]);
  const page = new EventTarget();
  const closed = () => call.mock.calls.filter(([op]) => op === 'close').length;
  manager.disposeWithPage(page);
  page.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  page.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }));
  expect(closed()).toBe(0);
  page.dispatchEvent(
    Object.assign(new Event('pagehide'), { persisted: false })
  );
  expect(closed()).toBe(1);
});
test('retrying one paused save keeps later edits and never drains an unrelated note', async () => {
  vitest.useFakeTimers();
  const logged = vitest.spyOn(console, 'error').mockImplementation(() => {});
  const stored = new Map<string, Uint8Array>();
  let failing = true;
  const storage = {
    connection: { waitForConnected: async () => {} },
    subscribeDocUpdate: () => () => {},
    getDoc: async () => null,
    async pushDocUpdate({ docId, bin }: { docId: string; bin: Uint8Array }) {
      if (failing)
        throw Object.assign(new Error('Full'), { name: 'QuotaExceededError' });
      stored.set(docId, bin);
    },
  } as unknown as DocStorage;
  const frontend = new DocFrontend(storage, DocSyncImpl.dummy);
  const a = new YDoc({ guid: 'a' });
  const b = new YDoc({ guid: 'b' });
  const flush = () => vitest.advanceTimersByTimeAsync(0);
  try {
    frontend.start();
    frontend.connectDoc(a);
    frontend.connectDoc(b);
    await flush();
    a.getMap('body').set('first', 1);
    b.getMap('body').set('unrelated', 1);
    await flush();
    const refused = frontend.localState('a').localError!;
    expect(refused.name).toBe('QuotaExceededError');
    expect(frontend.canRetryHeldDoc('a')).toBe(true);
    expect(frontend.retryHeldDoc('b', refused)).toBe(false);
    expect(frontend.retryHeldDoc('a', refused)).toBe(true);
    expect(frontend.retryHeldDoc('a', refused)).toBe(false);
    await flush();
    const newer = frontend.localState('a').localError!;
    expect(newer).not.toBe(refused);
    expect(frontend.retryHeldDoc('a', refused)).toBe(false);
    a.getMap('body').set('later', 2);
    await flush();
    failing = false;
    expect(frontend.retryHeldDoc('a', newer)).toBe(true);
    await flush();
    expect(frontend.canRetryHeldDoc('a')).toBe(false);
    expect(frontend.canRetryHeldDoc('b')).toBe(true);
    expect([...stored.keys()]).toEqual(['a']);
    expectYjsEqual(stored.get('a')!, { body: { first: 1, later: 2 } });
    expectYjsEqual(a, { body: { first: 1, later: 2 } });
    expectYjsEqual(b, { body: { unrelated: 1 } });
  } finally {
    frontend.stop();
    a.destroy();
    b.destroy();
    logged.mockRestore();
    vitest.useRealTimers();
  }
});
