import { sha } from '@blocksuite/global/utils';

import { PluginError, stored } from './errors';
import { copy } from './json';
import type { Lifetime } from './lifetime';
import type { BlobState, WorkspaceBinding } from './workspace';

export function workspaceBlobs(
  binding: WorkspaceBinding,
  lifetime: Lifetime,
  check: (capability: string) => void
) {
  return {
    watch(key: string, callback: (state: BlobState) => void) {
      check('storage');
      const workspace = binding.require();
      const subscription = workspace.engine.blob
        .blobState$?.(key)
        .subscribe(state => {
          if (!lifetime.disposed && binding.workspace === workspace) {
            callback(copy(state));
          }
        });
      const off = binding.closed.subscribe(() => handle.dispose());
      const handle = lifetime.add(() => {
        subscription?.unsubscribe();
        off();
      });
      return handle;
    },
    async retry(key: string) {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      if (!(await workspace.engine.blob.upload?.(key))) {
        throw new PluginError('unavailable', 'Upload unavailable');
      }
      check('workspace.write');
      if (binding.writable() !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
    },
    async listLocal() {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      const items = await workspace.engine.blob.storage?.list();
      check('workspace.write');
      if (binding.writable() !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      return (items ?? []).map(({ key, size, mime }) => ({
        key,
        size,
        mime,
      }));
    },
    async get(key: string) {
      check('storage');
      const workspace = binding.require();
      const result = await workspace.engine.blob.get(key);
      check('storage');
      if (binding.workspace !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      return result
        ? new Blob([new Uint8Array(result.data)], { type: result.mime })
        : undefined;
    },
    async put(blob: Blob) {
      check('storage');
      check('workspace.write');
      const workspace = binding.writable();
      const bytes = await blob.arrayBuffer();
      // The sync server checks the native BlockSuite blob ID on upload.
      const key = await sha(bytes);
      check('workspace.write');
      if (binding.writable() !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      await stored(
        workspace.engine.blob.set({
          key,
          data: new Uint8Array(bytes),
          mime: blob.type,
        })
      );
      check('workspace.write');
      if (binding.workspace !== workspace) {
        throw new PluginError('closed', 'Closed workspace');
      }
      return key;
    },
  };
}
