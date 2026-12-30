// @vitest-environment happy-dom

import type { BlobSource } from '@blocksuite/affine/sync';
import { act, renderHook } from '@testing-library/react';
import type * as Infra from '@toeverything/infra';
import { afterEach, expect, test, vi } from 'vitest';
import {
  applyUpdate,
  Doc as YDoc,
  encodeStateAsUpdate,
  Map as YMap,
} from 'yjs';

import * as WorkspaceModule from '../../../modules/workspace/impls/workspace';
import { revertUpdate, useRestorePage, useSnapshotPage } from './data';

const historyMocks = vi.hoisted(() => ({
  services: new Map<string, unknown>(),
  sources: [] as BlobSource[],
  page: undefined as { spaceDoc: YDoc; meta: { title: string } } | undefined,
  recover: vi.fn(),
  mutate: vi.fn(),
}));

vi.mock('@toeverything/infra', async importOriginal => ({
  ...(await importOriginal<typeof Infra>()),
  useService: (token: { name: string }) =>
    historyMocks.services.get(token.name),
}));

vi.mock('@affine/core/components/hooks/use-block-suite-workspace-page', () => ({
  useDocCollectionPage: () => historyMocks.page,
}));
vi.mock('@affine/core/components/hooks/use-block-suite-page-meta', () => ({
  useDocMetaHelper: () => ({
    getDocMeta: () => ({ title: '' }),
    setDocTitle: vi.fn(),
  }),
}));
vi.mock('../../../components/hooks/use-mutation', () => ({
  useMutation: () => ({ trigger: historyMocks.recover, isMutating: false }),
  useMutateQueryResource: () => historyMocks.mutate,
}));

vi.mock('swr/immutable', () => ({ default: () => ({ data: undefined }) }));

vi.mock(
  '@affine/core/modules/workspace/impls/workspace',
  async importOriginal => {
    const actual = await importOriginal<typeof WorkspaceModule>();
    return {
      ...actual,
      WorkspaceImpl: class extends actual.WorkspaceImpl {
        constructor(
          options: ConstructorParameters<typeof actual.WorkspaceImpl>[0]
        ) {
          super(options);
          if (options.blobSource) historyMocks.sources.push(options.blobSource);
        }
      },
    };
  }
);

afterEach(() => {
  historyMocks.services.clear();
  historyMocks.sources.length = 0;
  historyMocks.page = undefined;
  historyMocks.recover.mockReset();
  historyMocks.mutate.mockReset();
});

test.each(['present', 'null', 'missing', 'no-session', 'error'])(
  'history source resolves %s without dropping its source or swallowing errors',
  async mode => {
    const remote = new Blob(['remote']);
    const local = new Blob(['local']);
    const error = new Error('permission denied');
    const get =
      mode === 'error'
        ? vi.fn().mockRejectedValue(error)
        : vi.fn().mockResolvedValue(mode === 'present' ? remote : null);
    const close = vi.fn().mockResolvedValue(undefined);
    const openWorkspaceBlobSource = vi.fn(() => ({ get, close }));
    const getWorkspaceBlob = vi
      .fn()
      .mockResolvedValue(mode === 'missing' ? null : local);
    const provider = {
      getWorkspaceBlob,
      ...(mode === 'no-session' ? {} : { openWorkspaceBlobSource }),
    };
    historyMocks.services.set('WorkspaceService', { workspace: { meta: {} } });
    historyMocks.services.set('WorkspacesService', {
      getWorkspaceFlavourProvider: () => provider,
    });
    historyMocks.services.set('FetchService', {});
    const collection = new WorkspaceModule.WorkspaceImpl({
      id: 'workspace-1',
      rootDoc: new YDoc({ guid: 'workspace-1' }),
    });
    const timestamp = '2026-09-09T00:00:00Z';
    const view = renderHook(() =>
      useSnapshotPage(collection, 'doc-1', timestamp)
    );
    try {
      expect(historyMocks.sources).toHaveLength(1);
      const loading = historyMocks.sources[0].get('blob-1');
      if (mode === 'error') {
        await expect(loading).rejects.toBe(error);
      } else {
        await expect(loading).resolves.toBe(
          mode === 'present' ? remote : mode === 'missing' ? null : local
        );
      }
      const source = {
        type: 'history',
        workspaceId: 'workspace-1',
        docId: 'doc-1',
        timestampMs: Date.parse(timestamp),
      };
      if (mode !== 'no-session') {
        expect(openWorkspaceBlobSource).toHaveBeenCalledWith(
          'workspace-1',
          source
        );
        expect(get).toHaveBeenCalledWith('blob-1');
      }
      if (mode === 'present' || mode === 'error') {
        expect(getWorkspaceBlob).not.toHaveBeenCalled();
      } else {
        expect(getWorkspaceBlob).toHaveBeenCalledWith(
          'workspace-1',
          'blob-1',
          source
        );
      }
    } finally {
      view.unmount();
      collection.dispose();
    }
    expect(close).toHaveBeenCalledTimes(mode === 'no-session' ? 0 : 1);
  }
);

test.each([false, true])(
  'history checkpoint failure=%s preserves live edits until fixed compensation can apply',
  async fails => {
    const historical = new YDoc();
    historical.getMap('blocks').set('value', 'old');
    const snapshot = encodeStateAsUpdate(historical);
    const live = new YDoc();
    applyUpdate(live, snapshot);
    live.getMap('blocks').set('value', 'before');
    historyMocks.page = { spaceDoc: live, meta: { title: '' } };
    let sync!: () => void;
    const synced = new Promise<void>(resolve => {
      sync = resolve;
    });
    let checkpoint!: () => void;
    let rejectCheckpoint!: (error: Error) => void;
    historyMocks.recover.mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          checkpoint = resolve;
          rejectCheckpoint = reject;
        })
    );
    historyMocks.services.set('WorkspaceService', {
      workspace: { engine: { doc: { waitForSynced: () => synced } } },
    });
    const collection = new WorkspaceModule.WorkspaceImpl({
      id: 'workspace-restore',
      rootDoc: new YDoc(),
    });
    const view = renderHook(() => useRestorePage(collection, live.guid));
    let restoring!: Promise<void>;
    act(() => {
      restoring = view.result.current.onRestore(
        '2026-11-10T00:00:00Z',
        snapshot
      );
    });
    expect(view.result.current.isMutating).toBe(true);
    const outcome = restoring.then(
      () => undefined,
      error => error
    );
    try {
      expect(live.getMap('blocks').get('value')).toBe('before');
      expect(historyMocks.recover).not.toHaveBeenCalled();
      live.getMap('blocks').set('concurrent', 'kept');
      sync();
      await vi.waitFor(() =>
        expect(historyMocks.recover).toHaveBeenCalledTimes(1)
      );
      expect(live.getMap('blocks').get('value')).toBe('before');
      expect(view.result.current.isMutating).toBe(true);
      if (fails) rejectCheckpoint(new Error('checkpoint unavailable'));
      else checkpoint();
      let error: unknown;
      await act(async () => {
        error = await outcome;
      });
      expect(view.result.current.isMutating).toBe(false);
      expect(error instanceof Error).toBe(fails);
      expect(live.getMap('blocks').toJSON()).toEqual({
        value: fails ? 'before' : 'old',
        concurrent: 'kept',
      });
    } finally {
      view.unmount();
      collection.dispose();
      historical.destroy();
      live.destroy();
    }
  }
);

test('restoring a version returns plugin records to that version', async () => {
  const named = 'ext:org.example.cards:block';
  const nested = 'ext:org.example.cards';
  const historical = new YDoc();
  historical.getMap('blocks').set('block', 'old');
  historical.getMap(named).set('question', 'old');
  historical.getMap(named).set('removed later', true);
  historical.getMap(nested).set('block', new YMap([['answer', 'old']]));
  const snapshot = encodeStateAsUpdate(historical);

  const live = new YDoc();
  applyUpdate(live, snapshot);
  live.getMap('blocks').set('block', 'new');
  live.getMap('blocks').set('later', 'new');
  live.getMap(named).set('question', 'new');
  live.getMap(named).delete('removed later');
  live.getMap<YMap<string>>(nested).get('block')?.set('answer', 'new');
  live.getMap('ext:org.example.cards:later').set('question', 'new');
  live.getMap('ext:org.example.other').set('later', new YMap([['a', 1]]));

  // Another device sees the same result after the restore has synced.
  const peer = new YDoc();
  applyUpdate(peer, encodeStateAsUpdate(live));
  live.on('update', update => applyUpdate(peer, update));

  historyMocks.page = { spaceDoc: live, meta: { title: '' } };
  historyMocks.recover.mockResolvedValue(undefined);
  historyMocks.services.set('WorkspaceService', {
    workspace: { engine: { doc: { waitForSynced: async () => {} } } },
  });
  const collection = new WorkspaceModule.WorkspaceImpl({
    id: 'workspace-records',
    rootDoc: new YDoc(),
  });
  const view = renderHook(() => useRestorePage(collection, live.guid));
  try {
    await act(() =>
      view.result.current.onRestore('2026-11-10T00:00:00Z', snapshot)
    );
    for (const doc of [live, peer]) {
      expect(doc.getMap('blocks').toJSON()).toEqual({ block: 'old' });
      expect(doc.getMap(named).toJSON()).toEqual({
        question: 'old',
        'removed later': true,
      });
      expect(doc.getMap(nested).toJSON()).toEqual({ block: { answer: 'old' } });
      // Both roots were created after the chosen version.
      expect(doc.getMap('ext:org.example.cards:later').size).toBe(0);
      expect(doc.getMap('ext:org.example.other').size).toBe(0);
    }
  } finally {
    view.unmount();
    collection.dispose();
    for (const doc of [historical, live, peer]) doc.destroy();
  }
});

test('restoring a version still rejects an unknown root without changing the page', async () => {
  const historical = new YDoc();
  historical.getMap('blocks').set('block', 'old');
  historical.getMap('unknown').set('value', 1);
  const snapshot = encodeStateAsUpdate(historical);
  const live = new YDoc();
  applyUpdate(live, snapshot);
  live.getMap('blocks').set('block', 'new');
  historyMocks.page = { spaceDoc: live, meta: { title: '' } };
  historyMocks.services.set('WorkspaceService', {
    workspace: { engine: { doc: { waitForSynced: async () => {} } } },
  });
  const collection = new WorkspaceModule.WorkspaceImpl({
    id: 'workspace-unknown',
    rootDoc: new YDoc(),
  });
  const view = renderHook(() => useRestorePage(collection, live.guid));
  try {
    await act(() =>
      expect(
        view.result.current.onRestore('2026-11-10T00:00:00Z', snapshot)
      ).rejects.toThrow('Unknown document root: unknown')
    );
    expect(historyMocks.recover).not.toHaveBeenCalled();
    expect(live.getMap('blocks').get('block')).toBe('new');
  } finally {
    view.unmount();
    collection.dispose();
    historical.destroy();
    live.destroy();
  }
});

test('a root that only the current page holds is left alone unless it holds plugin records', () => {
  const historical = new YDoc();
  historical.getMap('blocks').set('block', 'old');
  const live = new YDoc();
  const snapshot = encodeStateAsUpdate(historical);
  applyUpdate(live, snapshot);
  live.getMap('blocks').set('block', 'new');
  live.getMap('later').set('value', 1);
  live.getMap('ext:org.example.cards:block').set('question', 'new');
  const asked: string[] = [];
  revertUpdate(live, snapshot, key => {
    asked.push(key);
    return 'Map';
  });
  expect(live.getMap('blocks').get('block')).toBe('old');
  expect(live.getMap('later').get('value')).toBe(1);
  expect(live.getMap('ext:org.example.cards:block').size).toBe(0);
  expect(asked).toEqual(['blocks', 'ext:org.example.cards:block']);
  historical.destroy();
  live.destroy();
});

test('restoring a version restores the shared text of plugins', () => {
  const name = 'ext-text:org.example.cards:body:block';
  const historical = new YDoc();
  historical.getMap('blocks').set('block', 'old');
  historical.getText(name).insert(0, 'old text');
  const live = new YDoc();
  const snapshot = encodeStateAsUpdate(historical);
  applyUpdate(live, snapshot);
  live.getText(name).insert(8, ' and more');
  live.getText('ext-text:org.example.cards:later:block').insert(0, 'new');
  revertUpdate(live, snapshot, key =>
    key.startsWith('ext-text:') ? 'Text' : 'Map'
  );
  expect(live.getText(name).toString()).toBe('old text');
  expect(
    live.getText('ext-text:org.example.cards:later:block').toString()
  ).toBe('');
  historical.destroy();
  live.destroy();
});
