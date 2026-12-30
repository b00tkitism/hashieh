import { beforeEach, expect, test, vi } from 'vitest';

const state = new Map<string, unknown>();
const flush = vi.fn(async () => {});
const event = {} as Electron.IpcMainInvokeEvent;
const entry = 'editor-setting';

beforeEach(() => {
  vi.resetModules();
  state.clear();
  flush.mockClear();
  vi.doMock('../../src/main/shared-storage/storage', () => ({
    globalStateStorage: {
      get: (key: string) => state.get(key),
      set: (key: string, value: unknown) => state.set(key, value),
      del: (key: string) => state.delete(key),
      clear: () => state.clear(),
      flush,
    },
    globalCacheStorage: {},
  }));
});

async function setup() {
  const { sharedStorageHandlers: handlers, globalStateUpdates$ } =
    await import('../../src/main/shared-storage/handlers');
  const get = () => handlers.readEditorSettings(event);
  const set = (key: string, value: string, expected?: number) =>
    handlers.patchEditorSetting(event, { key, value, expected });
  const events: unknown[] = [];
  globalStateUpdates$.subscribe(value => events.push(value));
  return { handlers, get, set, events };
}

test('two windows patch individual fields and a delayed approval cannot replace a newer choice', async () => {
  const { get, set, events } = await setup();
  const first = await get();
  const update = await set('fontSize', '20');
  expect(update.applied).toBe(true);
  await set('fullWidthLayout', 'true');
  const old = await set('fontSize', '18', first.r);
  expect(old.applied).toBe(false);
  expect(old.v).toEqual({ fontSize: '20', fullWidthLayout: 'true' });
  expect(state.get(entry)).toEqual(old.v);
  expect(events).toHaveLength(2);
  const next = await set('fontSize', '18', old.r);
  expect(next.applied).toBe(true);
  expect(next.v).toEqual({ fontSize: '18', fullWidthLayout: 'true' });
  expect(next.r).toBeGreaterThan(old.r);
  expect(events.at(-1)).toEqual({ [entry]: { v: next.v, r: next.r } });
});

test('native replace, delete and clear invalidate a pending approval even when values coincide', async () => {
  const { get, set, handlers } = await setup();
  await set('fontSize', '20');
  const original = await get();
  await handlers.setGlobalState(event, entry, original.v);
  expect((await set('fontSize', '16', original.r)).applied).toBe(false);
  const second = await get();
  await handlers.delGlobalState(event, entry);
  expect((await set('fontSize', '16', second.r)).applied).toBe(false);
  const third = await get();
  await handlers.clearGlobalState(event);
  expect((await set('fontSize', '16', third.r)).applied).toBe(false);
  expect(state.has(entry)).toBe(false);
});

test('reviewed saves wait for disk and expose a storage failure without claiming success', async () => {
  const { get, set } = await setup();
  const { r } = await get();
  const barrier = Promise.withResolvers<void>();
  flush.mockImplementationOnce(() => barrier.promise);
  let acknowledged = false;
  const result = set('fontSize', '17', r).then(() => (acknowledged = true));
  await vi.waitFor(() => expect(flush).toHaveBeenCalled());
  expect(acknowledged).toBe(false);
  barrier.reject(new Error('disk error'));
  await expect(result).rejects.toThrow();
  expect(acknowledged).toBe(false);
  expect(state.has(entry)).toBe(false);
});

test('preload keeps its initial editor observer through empty and cleared snapshots and ignores old responses', async () => {
  let next = { v: undefined as Record<string, string> | undefined, r: 0 };
  const invoke = vi.fn(async () => next);
  const sendSync = vi.fn(() => ({}));
  let broadcast: (updates: unknown) => void = () => {};
  const observe = vi.fn((callback: typeof broadcast) => {
    broadcast = callback;
  });
  vi.doMock('../../src/preload/electron-api', () => ({
    events: {
      sharedStorage: {
        onGlobalStateChanged: observe,
        onGlobalCacheChanged: vi.fn(),
      },
    },
  }));
  vi.doMock('electron', () => ({
    ipcRenderer: { sendSync, invoke, on: vi.fn() },
  }));
  const { globalState } = await import('../../src/preload/shared-storage');
  expect(observe).toHaveBeenCalledOnce();
  expect(observe.mock.invocationCallOrder[0]).toBeLessThan(
    sendSync.mock.invocationCallOrder[0]
  );
  const storage = globalState.editorSettings!;
  const seen: unknown[] = [];
  const unsubscribe = globalState.watch(entry, value => seen.push(value));
  expect(await storage.refresh()).toEqual(0);
  next = { v: { fontSize: '18' }, r: 1 };
  expect(await storage.refresh()).toEqual(1);
  expect(seen.at(-1)).toEqual({ fontSize: '18' });
  const send = broadcast;
  send({ '*': { r: 0, v: undefined }, [entry]: { v: undefined, r: 2 } });
  expect(seen.at(-1)).toBeUndefined();
  send({ [entry]: { v: { fontSize: '21' }, r: 3 } });
  expect(seen.at(-1)).toEqual({ fontSize: '21' });
  expect(await storage.refresh()).toEqual(3);
  expect(seen.at(-1)).toEqual({ fontSize: '21' });
  sendSync.mockReturnValueOnce({ applied: true, r: 4, v: { fontSize: '17' } });
  const native = storage.set('fontSize', '17');
  expect(seen.at(-1)).toEqual({ fontSize: '17' });
  expect(await native).toBe(true);
  invoke.mockRejectedValueOnce(new Error('simulated dropped request'));
  await expect(storage.set('fontSize', '21', 4)).rejects.toThrow();
  expect(seen.at(-1)).toEqual({ fontSize: '17' });
  unsubscribe();
});

test('queued saves replace a complete file in order and recover after a failed write', async () => {
  vi.doMock('../../src/main/logger', () => ({ logger: { error: vi.fn() } }));
  const pending = Promise.withResolvers<void>();
  const write = vi
    .fn(async () => {})
    .mockImplementationOnce(() => pending.promise);
  const rename = vi.fn(async () => {});
  vi.doMock('node:fs', () => ({
    default: {
      readFileSync: () => JSON.stringify({ window: 'existing' }),
      promises: { mkdir: async () => {}, rename, writeFile: write },
    },
  }));
  const { PersistentJSONFileStorage } =
    await import('../../src/main/shared-storage/json-file');
  const file = new PersistentJSONFileStorage('/fixture/global-state.json');
  try {
    file.set(entry, { fontSize: '18' });
    const first = file.flush();
    file.set(entry, { fontSize: '22' });
    const second = file.flush();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(rename).not.toHaveBeenCalled();
    pending.resolve();
    await Promise.all([first, second]);
    expect(write).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenCalledTimes(2);
    expect(rename).toHaveBeenLastCalledWith(
      '/fixture/global-state.json.pending',
      '/fixture/global-state.json'
    );
    expect(write).toHaveBeenLastCalledWith(
      '/fixture/global-state.json.pending',
      JSON.stringify(
        { window: 'existing', [entry]: { fontSize: '22' } },
        null,
        2
      ),
      expect.objectContaining({ flush: true })
    );
    write.mockRejectedValueOnce(new Error('disk error'));
    await expect(file.flush()).rejects.toThrow();
    expect(rename).toHaveBeenCalledTimes(2);
    await file.flush();
    expect(rename).toHaveBeenCalledTimes(3);
  } finally {
    file.dispose();
  }
});

test('ignore malformed patch fields without clobbering an unknown editor preference', async () => {
  const { set, get } = await setup();
  state.set(entry, { unknown: '42' });
  for (const key of ['', '__proto__', 'prototype', 'constructor']) {
    await expect(set(key, '20')).rejects.toThrow();
  }
  expect((await get()).v).toEqual({ unknown: '42' });
});
