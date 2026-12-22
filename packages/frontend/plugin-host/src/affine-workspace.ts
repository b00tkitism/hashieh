import type { Workspace as AffineWorkspace } from '../../core/src/modules/workspace';
import type { Workspace } from './workspace';

// Keep application service lookups at the edge of the host. WorkspaceBinding
// also accepts lightweight workspace adapters without a framework scope.
export function affineWorkspace(workspace: Workspace) {
  return workspace as unknown as AffineWorkspace;
}
