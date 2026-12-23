import type { Workspace as AffineWorkspace } from '../../core/src/modules/workspace';
import type { Workspace } from './workspace';

export type AffineIndexer = AffineWorkspace['engine']['indexer'];

// Keep application service lookups at the edge of the host. WorkspaceBinding
// also accepts lightweight workspace adapters without a framework scope.
export function affineWorkspace(workspace: Workspace) {
  return workspace as unknown as AffineWorkspace;
}
