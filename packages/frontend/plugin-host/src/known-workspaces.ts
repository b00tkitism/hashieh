import { LiveData } from '@toeverything/infra';

import type { WorkspacesService } from '../../core/src/modules/workspace';
import type { WorkspaceBinding } from './workspace';

/** Tell plugins about the workspaces of this account and their names. */
export function connectWorkspaces(
  binding: WorkspaceBinding,
  { list, getProfile }: WorkspacesService
) {
  // The name of a workspace that is not open can become known long after the
  // workspace itself, and change on another device.
  const known$ = LiveData.computed(get =>
    get(list.workspaces$).map(metadata => ({
      id: metadata.id,
      flavour: metadata.flavour,
      name: get(getProfile(metadata).name$),
    }))
  );
  binding.listWorkspaces = () =>
    known$.value.map(workspace => ({
      ...workspace,
      activeDocId:
        workspace.id === binding.current?.id ? binding.activeDocId : undefined,
    }));
  const subscription = known$.subscribe(() => binding.workspacesChanged.emit());
  return () => {
    subscription.unsubscribe();
    binding.listWorkspaces = undefined;
  };
}
