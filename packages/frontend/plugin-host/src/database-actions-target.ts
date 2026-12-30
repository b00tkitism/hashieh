import type {
  DatabaseBlockDataSource,
  DataViewMenuTarget,
  SingleView,
} from '@blocksuite/affine/blocks/database';

import { denied } from './access-session';
import { address as cellAddress } from './database-cells-value';
import { viewSnapshot } from './database-interaction-state';
import {
  databaseRow,
  resolveDatabaseTarget,
} from './database-interaction-target';
import type { Host } from './host';
import { isDenied } from './read-permission';
import { blockRevision } from './targets';

export type ActionKind = 'row' | 'cell';

/** Cell renders only check local state. No reads, network, or extension code. */
export function menuLocation(host: Host, view: SingleView) {
  const { binding } = host;
  const { workspace, activeDocId: docId } = binding;
  const source = view.manager.dataSource as DatabaseBlockDataSource;
  const body = source.doc?.spaceDoc;
  if (
    !workspace ||
    !docId ||
    !body ||
    workspace.openOptions?.isSharedMode ||
    workspace.docCollection.docs.get(docId)?.spaceDoc !== body ||
    workspace.docCollection.meta?.getDocMeta(docId)?.trash ||
    !binding.hasDocument(docId) ||
    isDenied(binding, workspace, docId)
  )
    return;
  return { source, workspace, docId, body };
}

const computed = new Set(['type', 'created-by', 'created-time']);

export function editable(host: Host, view: SingleView, columnId?: string) {
  if (host.binding.readOnly || view.readonly$.value) return false;
  if (!columnId) return true;
  const property =
    view.propertyMap$.value[columnId] ??
    view.propertiesRaw$.value.find(column => column.id === columnId);
  return (
    !!property &&
    !property.readonly$.value &&
    !computed.has(columnId) &&
    !computed.has(property.type$.value)
  );
}

export type MenuSnapshot = ReturnType<typeof capture>;

export function capture(host: Host, point: DataViewMenuTarget) {
  const { view, rowId, columnId } = point;
  const location = menuLocation(host, view);
  if (!location || !point.current()) throw denied();
  const { source, workspace, docId, body } = location;
  const { binding } = host;
  const { session } = binding;
  const { blockId } = source;
  const mounted = () =>
    resolveDatabaseTarget(host.input.current(), body, blockId);
  const target = mounted();
  const { logic, blocks, viewId } = target;
  const selected = logic.selection$.peek();
  if (
    point.selectedRowIds.length > 256 ||
    !point.selectedRowIds.includes(rowId) ||
    (columnId !== undefined &&
      !cellAddress.shape.columnId.safeParse(columnId).success)
  )
    throw denied();
  const selectedRowIds = [...new Set(point.selectedRowIds)];
  const revisions = [blockId, ...selectedRowIds].map(id =>
    blockRevision(blocks, id)
  );
  const live = () => {
    session.throwIfAborted();
    if (
      menuLocation(host, view)?.workspace !== workspace ||
      binding.activeDocId !== docId ||
      body._transaction ||
      body._transactionCleanups.length ||
      !point.current() ||
      logic.selection$.peek() !== selected
    )
      throw denied();
    const now = mounted();
    if (
      now.view !== view ||
      now.viewId !== viewId ||
      now.source !== source ||
      now.editor !== target.editor ||
      now.block !== target.block ||
      now.renderer !== target.renderer ||
      now.logic !== logic ||
      blockRevision(blocks, blockId) !== revisions[0]
    )
      throw denied();
    // Resolve the actual groups, including collapsed tables, virtual rows
    // and the title displayed in the board header. rows$ alone includes
    // entries hidden by a collapsed group.
    const visible = viewSnapshot(now, binding.readOnly);
    if (
      visible.count > 100000 ||
      (columnId !== undefined && !visible.columnIds.includes(columnId))
    )
      throw denied();
    const missing = new Set(selectedRowIds);
    for (const group of visible.groups) {
      for (const row of group.rows) {
        missing.delete(typeof row === 'string' ? row : row.rowId);
        if (!missing.size) break;
      }
      if (!missing.size) break;
    }
    if (missing.size) throw denied();
    selectedRowIds.forEach((id, index) => {
      databaseRow(now, id);
      if (blockRevision(blocks, id) !== revisions[index + 1]) throw denied();
    });
  };
  live();
  const writable = (kind: ActionKind) =>
    !target.editor.store.readonly &&
    binding.access?.known(workspace, docId).write !== 'denied' &&
    editable(host, view, kind === 'cell' ? columnId : undefined);
  const address = {
    workspaceId: workspace.id,
    docId,
    blockId,
    viewId,
    rowId,
    selectedRowIds,
  };
  return {
    address,
    columnId,
    logic,
    view,
    writable,
    live,
    args(kind: ActionKind, write: boolean) {
      const row = {
        ...address,
        selectedRowIds: [...selectedRowIds],
        writable: write,
      };
      if (kind === 'row') return { ...row, kind };
      if (columnId === undefined) throw denied();
      return { ...row, kind, columnId };
    },
  };
}
