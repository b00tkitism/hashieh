/** @vitest-environment happy-dom */
import 'fake-indexeddb/auto';

import { DocFrontend } from '@affine/nbstore/frontend';
import { IndexedDBDocStorage } from '@affine/nbstore/idb';
import {
  RemovedDataClient,
  type RemovedDataState,
} from '@affine/nbstore/worker/client';
import { Framework, LiveData } from '@toeverything/infra';
import { BehaviorSubject } from 'rxjs';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Doc as YDoc, encodeStateAsUpdate } from 'yjs';

import {
  getLocalWorkspaceIds,
  setLocalWorkspaceIds,
} from '../workspace-engine/impls/local';
import { RemovedNotesService } from './service';
import { UnstoredNotesService } from './unstored';

const tabs: { close: () => void }[] = [];

/** A page with its own worker. All pages here share one window. */
function openTab(...open: string[]) {
  const state$ = new BehaviorSubject<RemovedDataState>(null);
  RemovedDataClient.current = {
    state$,
    start: () => {},
  } as unknown as RemovedDataClient;
  const pool = {
    objects: new Map(open.map(id => [id, id])),
    get: (id: string) => ({ obj: { id, flavour: 'local' }, release: () => {} }),
  };
  const revalidate = vi.fn();
  const setUnsavedWork = vi.fn(async (_work: unknown) => {});
  const framework = new Framework();
  framework
    .service(
      RemovedNotesService,
      () =>
        new RemovedNotesService(
          { pool } as never,
          { list: { revalidate } } as never
        )
    )
    .service(
      UnstoredNotesService,
      f =>
        new UnstoredNotesService(f.get(RemovedNotesService), {
          handler: { ui: { setUnsavedWork } },
        } as never)
    );
  const provider = framework.provider();
  const removed = provider.get(RemovedNotesService);
  const unstored = provider.get(UnstoredNotesService);
  removed.start();
  unstored.start();
  const tab = {
    state$,
    revalidate,
    setUnsavedWork,
    unstored,
    close: () => {
      window.dispatchEvent(new Event('pagehide'));
      removed.dispose();
      unstored.dispose();
    },
  };
  tabs.push(tab);
  return tab;
}

async function store(id: string) {
  const storage = new IndexedDBDocStorage({
    id,
    flavour: 'local',
    type: 'workspace',
  });
  storage.connection.connect();
  await storage.connection.waitForConnected();
  const doc = new YDoc({ guid: id });
  doc.getMap('meta').set('name', id);
  await storage.pushDocUpdate({ docId: id, bin: encodeStateAsUpdate(doc) });
  storage.connection.disconnect();
}

/** The browser tells the other pages that the list has changed. */
const listChanged = () => window.dispatchEvent(new Event('storage'));
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

let id = '';
let other = '';
let count = 0;

beforeEach(() => {
  vi.stubGlobal('BUILD_CONFIG', { ...BUILD_CONFIG, isWeb: true });
  localStorage.clear();
  id = `kept-${++count}`;
  other = `other-${count}`;
  setLocalWorkspaceIds([id, other]);
});

afterEach(() => {
  tabs.splice(0).forEach(tab => tab.close());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test('workspaces whose notes are gone leave the list when the next page opens', async () => {
  await store(other);
  const tab = openTab(id);
  tab.state$.next('asking');
  tab.close();
  // A page that leaves does not know what the others do.
  expect(getLocalWorkspaceIds()).toEqual([id, other]);
  const next = openTab();
  await vi.waitFor(() => expect(getLocalWorkspaceIds()).toEqual([other]));
  await vi.waitFor(() => expect(next.revalidate).toHaveBeenCalled());
});

test('a workspace that another tab has kept stays, whatever this one does', async () => {
  for (const leave of ['reload', 'asking'] as const) {
    const first = openTab(id);
    const second = openTab(id);
    first.state$.next('asking');
    second.state$.next('asking');
    first.state$.next('keep');
    await store(id);
    first.state$.next(null);
    second.state$.next(leave);
    second.close();
    openTab();
    await settle();
    expect(getLocalWorkspaceIds()).toContain(id);
  }
});

test('a workspace that is stored while the next page looks stays', async () => {
  openTab(id).state$.next('asking');
  tabs.splice(0).forEach(tab => tab.close());
  // Stored after the look and before the answer, by a tab that then closes.
  const { databases } = indexedDB;
  vi.spyOn(indexedDB, 'databases').mockImplementationOnce(async () => {
    const before = await databases.call(indexedDB);
    await store(id);
    return before;
  });
  openTab();
  await settle();
  expect(getLocalWorkspaceIds()).toEqual([id]);
});

test('a tab that still asks keeps its workspace, and the page after it looks again', async () => {
  const first = openTab(id);
  first.state$.next('asking');
  openTab();
  await vi.waitFor(() => expect(getLocalWorkspaceIds()).toEqual([]));
  listChanged();
  expect(getLocalWorkspaceIds()).toEqual([id]);
  await settle();
  tabs.splice(0).forEach(tab => tab.close());
  openTab();
  await vi.waitFor(() => expect(getLocalWorkspaceIds()).toEqual([]));
});

test('leaving asks only while something is not stored', () => {
  const tab = openTab(id);
  const asks = () => {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  const unstored = (...stores: unknown[]) =>
    DocFrontend.unstored$.next(new Set(stores) as Set<DocFrontend>);
  expect(tab.unstored.unstored$).toBeInstanceOf(LiveData);
  expect(asks()).toBe(false);
  unstored('a');
  expect([asks(), tab.unstored.unstored$.value]).toEqual([true, true]);
  expect(tab.setUnsavedWork).toHaveBeenLastCalledWith({ unstored: true });
  unstored('a', 'b');
  expect(tab.setUnsavedWork).toHaveBeenCalledTimes(1);
  // The other notice asks. Choosing "Reload" there is the answer.
  tab.state$.next('asking');
  expect([asks(), tab.unstored.unstored$.value]).toEqual([true, false]);
  vi.spyOn(location, 'reload').mockImplementation(() => {});
  tab.state$.next('reload');
  expect(asks()).toBe(false);
  tab.state$.next(null);
  unstored();
  expect([asks(), tab.unstored.unstored$.value]).toEqual([false, false]);
  expect(tab.setUnsavedWork).toHaveBeenLastCalledWith({ unstored: false });
});
