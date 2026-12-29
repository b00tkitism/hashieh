import {
  cancelRecordMove,
  copyPluginData,
  deletePluginData,
} from '@affine-ext/host/workspace-data';
import { Framework } from '@toeverything/infra';
import { beforeEach, expect, test, vi } from 'vitest';

import type { Workspace } from '../entities/workspace';
import { WorkspaceDestroyService } from './destroy';
import { WorkspaceFactoryService } from './factory';
import { WorkspaceFlavoursService } from './flavours';
import { WorkspaceTransformService } from './transform';

vi.mock('@affine-ext/host/workspace-data', () => ({
  cancelRecordMove: vi.fn(),
  copyPluginData: vi.fn(),
  deletePluginData: vi.fn(),
}));

const steps: string[] = [];
const removed = vi.fn(async (id: string) => void steps.push(`delete ${id}`));
const created = { id: 'cloud', flavour: 'affine-cloud' };

function services() {
  const framework = new Framework();
  framework
    .service(WorkspaceFlavoursService, {
      flavours$: { value: [{ flavour: 'local', deleteWorkspace: removed }] },
    } as unknown as WorkspaceFlavoursService)
    .service(WorkspaceFactoryService, {
      create: async () => {
        steps.push('create');
        return created;
      },
    } as unknown as WorkspaceFactoryService)
    .service(WorkspaceDestroyService, [WorkspaceFlavoursService])
    .service(WorkspaceTransformService, [
      WorkspaceFactoryService,
      WorkspaceDestroyService,
    ]);
  return framework.provider();
}

const local = {
  id: 'local',
  flavour: 'local',
  meta: { id: 'local', flavour: 'local' },
  engine: { doc: { storage: {} } },
  docCollection: { docs: new Map() },
} as unknown as Workspace;

beforeEach(() => {
  steps.length = 0;
  removed.mockClear();
  vi.mocked(copyPluginData)
    .mockReset()
    .mockImplementation(async (from, to, account) => {
      steps.push(`copy ${from} ${to} ${account}`);
      return true;
    });
  vi.mocked(deletePluginData)
    .mockReset()
    .mockImplementation(async id => void steps.push(`clean ${id}`));
});

test('plugin data is copied before the local workspace is deleted', async () => {
  const transform = services().get(WorkspaceTransformService);
  await expect(
    transform.transformLocalToCloud(local, 'alice', 'affine-cloud')
  ).resolves.toBe(created);
  expect(deletePluginData).toHaveBeenCalledWith('local', true);
  expect(steps).toEqual([
    'create',
    'copy local cloud alice',
    'delete local',
    'clean local',
  ]);
});

test('a failed copy keeps the local workspace', async () => {
  vi.mocked(copyPluginData).mockResolvedValue(false);
  const transform = services().get(WorkspaceTransformService);
  await expect(
    transform.transformLocalToCloud(local, 'alice', 'affine-cloud')
  ).resolves.toBe(created);
  expect(steps).toEqual(['create']);
});

test('plugin data stays if the workspace could not be deleted', async () => {
  removed.mockRejectedValueOnce(new Error('offline'));
  const destroy = services().get(WorkspaceDestroyService);
  await expect(
    destroy.deleteWorkspace({ id: 'local', flavour: 'local' })
  ).rejects.toThrow('offline');
  expect(deletePluginData).not.toHaveBeenCalled();
});

test('a failed source deletion reopens the original for new local records', async () => {
  removed.mockRejectedValueOnce(new Error('offline'));
  const transform = services().get(WorkspaceTransformService);
  await expect(
    transform.transformLocalToCloud(local, 'alice', 'affine-cloud')
  ).rejects.toThrow('offline');
  expect(cancelRecordMove).toHaveBeenCalledWith('local', 'cloud');
  expect(deletePluginData).not.toHaveBeenCalled();
});
