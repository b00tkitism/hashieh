import { MemoryMemento } from '@toeverything/infra';
import { ipcRenderer } from 'electron';

import { AFFINE_API_CHANNEL_NAME } from '../shared/type';
import { events } from './electron-api';

// Unique id for this renderer instance, used to ignore self-originated broadcasts
const CLIENT_ID: string = Math.random().toString(36).slice(2);

function invokeWithCatch(key: string, ...args: any[]) {
  ipcRenderer.invoke(AFFINE_API_CHANNEL_NAME, key, ...args).catch(err => {
    console.error(`Failed to invoke ${key}`, err);
  });
}

function createSharedStorageApi(
  init: Record<string, any>,
  event: 'onGlobalStateChanged' | 'onGlobalCacheChanged',
  api: {
    del: string;
    clear: string;
    set: string;
  }
) {
  const memory = new MemoryMemento();
  const revisions = new Map<string, number>();
  const updateQueue: Record<string, any>[] = [];
  let loaded = false;
  // Keep the LiveData objects to which the renderer is subscribed.
  const clearValues = () => {
    for (const key of memory.keys()) memory.set(key, undefined);
  };

  const applyUpdates = (updates: Record<string, any>) => {
    for (const [key, raw] of Object.entries(updates)) {
      // '*' means "reset everything" coming from a clear operation
      if (key === '*') {
        clearValues();
        revisions.clear();
        continue;
      }

      // support both legacy plain value and new { v, r, s } structure
      let value: any;
      let source: string | undefined;
      let rev: number | undefined;

      if (raw && typeof raw === 'object' && 'v' in raw) {
        value = raw.v;
        source = raw.s;
        rev = typeof raw.r === 'number' ? raw.r : undefined;
      } else {
        value = raw;
      }

      // Ignore our own broadcasts
      if (source && source === CLIENT_ID) {
        continue;
      }

      if (rev !== undefined) {
        const current = revisions.get(key) ?? -1;
        if (rev <= current) {
          continue;
        }
        revisions.set(key, rev);
      }

      memory.set(key, value);
    }
  };

  // The main process broadcasts only to registered views. Subscribe before
  // taking the initial snapshot so changes made during setup are retained.
  events.sharedStorage[event]((updates: Record<string, unknown>) => {
    if (loaded) applyUpdates(updates);
    else updateQueue.push(updates);
  });

  // Load initial state synchronously so consumers can read values during early
  // bootstrap without awaiting `ready`. This prevents feature config races
  // (e.g. folder sync remote options) on first app load.
  try {
    memory.setAll(init);
    const latest = ipcRenderer.sendSync(
      AFFINE_API_CHANNEL_NAME,
      event === 'onGlobalStateChanged'
        ? 'sharedStorage:getAllGlobalState'
        : 'sharedStorage:getAllGlobalCache'
    );
    if (latest && typeof latest === 'object') {
      memory.setAll(latest);
    }
  } catch (err) {
    console.error('Failed to load initial shared storage (sync)', err);
  } finally {
    loaded = true;
    while (updateQueue.length) {
      const updates = updateQueue.shift();
      if (updates) {
        applyUpdates(updates);
      }
    }
  }

  const initPromise = Promise.resolve();

  const editorKey = 'editor-setting';
  type EditorSnapshot = {
    v?: Record<string, string>;
    r: number;
    applied?: boolean;
  };
  const acceptSnapshot = (snapshot: EditorSnapshot) => {
    if (!Number.isSafeInteger(snapshot?.r))
      throw new Error('Editor settings unavailable');
    applyUpdates({ [editorKey]: snapshot });
    return revisions.get(editorKey) ?? snapshot.r;
  };
  const editorSettings = {
    async refresh(): Promise<number> {
      const latest = await ipcRenderer.invoke(
        AFFINE_API_CHANNEL_NAME,
        'sharedStorage:readEditorSettings'
      );
      return acceptSnapshot(latest);
    },
    async set(key: string, value: string, expected?: number): Promise<boolean> {
      const patch = { key, value, expected };
      // Native controls require a synchronous read after a write. Their
      // main-process handler only updates memory. Reviewed writes wait
      // asynchronously for the storage acknowledgement.
      const channel = 'sharedStorage:patchEditorSetting';
      const result: EditorSnapshot =
        expected === undefined
          ? ipcRenderer.sendSync(AFFINE_API_CHANNEL_NAME, channel, patch)
          : await ipcRenderer.invoke(AFFINE_API_CHANNEL_NAME, channel, patch);
      acceptSnapshot(result);
      return result.applied === true && revisions.get(editorKey) === result.r;
    },
  };
  return {
    editorSettings:
      event === 'onGlobalStateChanged' ? editorSettings : undefined,
    ready: initPromise,
    del(key: string) {
      memory.set(key, undefined);
      invokeWithCatch(`sharedStorage:${api.del}`, key, CLIENT_ID);
    },
    clear() {
      clearValues();
      revisions.clear();
      invokeWithCatch(`sharedStorage:${api.clear}`, CLIENT_ID);
    },
    get<T>(key: string): T | undefined {
      return memory.get(key);
    },
    keys() {
      return memory.keys();
    },
    set(key: string, value: unknown) {
      memory.set(key, value);
      invokeWithCatch(`sharedStorage:${api.set}`, key, value, CLIENT_ID);
    },
    watch<T>(key: string, cb: (i: T | undefined) => void): () => void {
      const subscription = memory.watch(key).subscribe(i => cb(i as T));
      return () => subscription.unsubscribe();
    },
  };
}

export const globalState = createSharedStorageApi({}, 'onGlobalStateChanged', {
  clear: 'clearGlobalState',
  del: 'delGlobalState',
  set: 'setGlobalState',
});

export const globalCache = createSharedStorageApi({}, 'onGlobalCacheChanged', {
  clear: 'clearGlobalCache',
  del: 'delGlobalCache',
  set: 'setGlobalCache',
});

export const sharedStorage = {
  globalState,
  globalCache,
};

export type SharedStorage = typeof sharedStorage;
