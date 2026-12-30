import { WorkbenchService } from '@affine/core/modules/workbench';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { usePluginAllDocs } from '@affine-ext/host';
import { LiveData, useLiveData, useService } from '@toeverything/infra';
import { useLayoutEffect, useMemo, useRef } from 'react';

import type { DocExplorerContextType } from '../context';

/** Keep the native query as the source of truth. The same displayed groups
 * feed Masonry, group counts and range selection on both form factors. */
export function useAllDocsExtensions(
  context: DocExplorerContextType,
  active = true
) {
  const workspace = useService(WorkspaceService).workspace;
  const workbench = useService(WorkbenchService).workbench;
  const location = useLiveData(workbench.location$);
  const groups = useLiveData(context.groups$);
  const selectedDocIds = useLiveData(context.selectedDocIds$);
  const extensions = usePluginAllDocs({
    active: active && location.pathname === '/all',
    workspaceId: workspace.id,
    groups,
    selectedDocIds,
    read: () => ({
      groups: context.groups$.value,
      selectedDocIds: context.selectedDocIds$.value,
    }),
  });
  const result = extensions?.groups;
  const projected = useMemo(
    () => (result && result !== groups ? new LiveData(result) : undefined),
    [groups, result]
  );
  const previous = useRef(false);
  useLayoutEffect(() => {
    if (!projected && !previous.current) return;
    previous.current = !!projected;
    // Hidden rows must never remain targets of the native bulk toolbar.
    context.prevCheckAnchorId$?.next(null);
    const selected = context.selectedDocIds$.value;
    if (!selected.length) return;
    const visible = new Set(selected);
    for (const group of projected?.value ?? groups) {
      for (const docId of group.items) visible.delete(docId);
      if (!visible.size) return;
    }
    const next = selected.filter(docId => !visible.has(docId));
    context.selectedDocIds$.next(next);
    if (!next.length) context.selectMode$?.next(false);
  }, [context, groups, projected]);
  return {
    value: extensions
      ? { ...context, groups$: projected ?? context.groups$, extensions }
      : context,
    toolbar: extensions?.toolbar,
  };
}
