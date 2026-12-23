import { affineWorkspace } from './affine-workspace';
import type { Options } from './plugin';
import { isDenied } from './read-permission';
import {
  findReferences,
  type Notes,
  searchNotes,
  watchIndex,
} from './search-query';
import type { WorkspaceBinding, WorkspaceInfo } from './workspace';

// Plugins query AFFiNE's own index, which includes notes that are closed.
function open(binding: WorkspaceBinding, ws: WorkspaceInfo) {
  const workspace = binding.require(ws);
  const notes: Notes = {
    visible: id => binding.hasDocument(id) && !isDenied(binding, workspace, id),
    title: id => workspace.docCollection.meta?.getDocMeta(id)?.title,
  };
  return { notes, indexer: affineWorkspace(workspace).engine.indexer };
}

export function documentSearch(
  binding: WorkspaceBinding
): NonNullable<Options['search']> {
  return async (ws, ...args) => {
    const { indexer, notes } = open(binding, ws);
    return searchNotes(indexer, notes, ...args);
  };
}

export function documentReferences(
  binding: WorkspaceBinding
): NonNullable<Options['references']> {
  return async (ws, ...args) => {
    const { indexer, notes } = open(binding, ws);
    return findReferences(indexer, notes, ...args);
  };
}

export function indexProgress(
  binding: WorkspaceBinding
): NonNullable<Options['watchIndex']> {
  return (ws, changed) => watchIndex(open(binding, ws).indexer, changed);
}
