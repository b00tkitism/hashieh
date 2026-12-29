import { workspaceBlobs } from './blobs';
import type { DataContext } from './doc-handle';
import type { Json } from './json';
import { requireWorkspaceData } from './read-permission';
import { type Place, syncedStorage } from './synced-storage';
import { userStorage } from './user-storage';
import type { Workspace } from './workspace';

export function workspaceStorage(
  context: DataContext,
  openDocument: Parameters<typeof workspaceBlobs>[1],
  receipt?: Parameters<typeof workspaceBlobs>[2]
) {
  const { binding, id, check } = context;
  const place = ({ id: docId, rootYDoc: doc }: Workspace): Place => ({
    doc,
    docId,
    map: doc.getMap<Json>('plugin:' + id),
  });

  return {
    workspace: syncedStorage(context, {
      name: 'storage.workspace',
      open(write) {
        if (write) {
          check('workspace.write');
          return place(binding.writable());
        }
        return place(requireWorkspaceData(binding));
      },
      current() {
        const { workspace } = binding;
        return workspace && !workspace.openOptions?.isSharedMode
          ? place(workspace)
          : undefined;
      },
      watch(changed) {
        const stops = [
          binding.opened.subscribe(changed),
          binding.closed.subscribe(changed),
        ];
        return () => stops.forEach(stop => stop());
      },
    }),
    user: userStorage(context),
    blobs: workspaceBlobs(context, openDocument, receipt),
  };
}
