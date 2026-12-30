import { isComposingIn } from './caret';
import {
  focusOf,
  rowAt,
  staleView,
  type TableGroupElement,
  type ViewSnapshot,
} from './database-interaction-state';
import {
  type DatabaseTarget,
  missingRow,
  noDatabaseView,
  tooLarge,
} from './database-interaction-target';
import { PluginError } from './errors';
import { awaitTables } from './lifetime';
import { waitForView } from './outline-view';

type Selectable = HTMLElement & { selectCurrentCell(edit: boolean): void };
type NativeLogic = DatabaseTarget['logic'];
type TableCell = Selectable & {
  tableViewLogic: NativeLogic;
  rowId: string;
  rowIndex: number;
  column: { id: string };
  columnIndex: number;
};
type VirtualCell = Selectable & {
  tableViewLogic: NativeLogic;
  gridCell?: object;
  rowId: string;
  groupKey: string;
  columnId: string;
  rowIndex$: { peek(): number };
  columnIndex$: { peek(): number };
};
type KanbanCell = Selectable & {
  kanbanViewLogic: NativeLogic;
  cardId: string;
  groupKey: string;
  column: { id: string };
};
type RowDetail = HTMLElement & { view: DatabaseTarget['view']; rowId: string };
type Position = { rowId: string; index: number };
type Cell = Position & { columnId: string; focus?: boolean };

// Native peeks share one document-wide destination across editors and extensions.
const opening = new WeakSet<Document>();

function idle(snapshot: ViewSnapshot, writable: boolean) {
  const {
    target: { editor, view },
    selection,
    readOnly,
  } = snapshot;
  if (writable && readOnly)
    throw new PluginError('unavailable', 'Native row editing is disabled');
  if (
    opening.has(editor.ownerDocument) ||
    view.isLocked$.peek() ||
    isComposingIn(editor) ||
    (selection && 'isEditing' in selection && selection.isEditing) ||
    editor.ownerDocument.querySelector('affine-data-view-record-detail')
  )
    throw new PluginError('busy', 'Finish the current edit first');
}

function cellOf(snapshot: ViewSnapshot, request: Cell) {
  const { rowId, index, columnId } = request;
  const {
    target: { renderer, logic },
    columnIds,
  } = snapshot;
  if (!columnIds.includes(columnId)) throw missingRow();
  const { group, local } = rowAt(snapshot, index, rowId);
  // Only the validated native row ID appears in a selector. Match columns and
  // group keys as values. Neither a property ID nor a group label is CSS.
  if (snapshot.type === 'table') {
    for (const row of renderer.querySelectorAll(
      `data-view-table-row[data-row-id="${rowId}"],mobile-table-row[data-row-id="${rowId}"]`
    )) {
      if (row.closest('affine-data-view-renderer') !== renderer) continue;
      const owner =
        row.closest<TableGroupElement>('affine-data-view-table-group') ??
        row.closest<TableGroupElement>('mobile-table-group');
      if (owner?.group?.key !== group.key) continue;
      for (const tag of [
        'dv-table-view-cell-container',
        'mobile-table-cell',
      ] as const) {
        for (const cell of row.querySelectorAll<TableCell>(tag)) {
          if (
            cell.tableViewLogic === logic &&
            cell.rowId === rowId &&
            cell.rowIndex === local &&
            cell.column.id === columnId &&
            columnIds[cell.columnIndex] === columnId
          )
            return cell;
        }
      }
    }
    for (const cell of renderer.querySelectorAll<VirtualCell>(
      'affine-database-virtual-cell-container'
    )) {
      if (
        cell.tableViewLogic === logic &&
        cell.gridCell &&
        cell.rowId === rowId &&
        cell.columnId === columnId &&
        cell.groupKey === (group.key ?? '') &&
        cell.rowIndex$.peek() === local &&
        columnIds[cell.columnIndex$.peek()] === columnId
      )
        return cell;
    }
  } else {
    for (const card of renderer.querySelectorAll(
      `affine-data-view-kanban-card[data-card-id="${rowId}"],mobile-kanban-card[data-card-id="${rowId}"]`
    )) {
      if (card.closest('affine-data-view-renderer') !== renderer) continue;
      for (const tag of [
        'affine-data-view-kanban-cell',
        'mobile-kanban-cell',
      ] as const) {
        for (const cell of card.querySelectorAll<KanbanCell>(tag)) {
          if (
            cell.kanbanViewLogic === logic &&
            cell.cardId === rowId &&
            cell.groupKey === group.key &&
            cell.column.id === columnId
          )
            return cell;
        }
      }
    }
  }
  throw new PluginError(
    'unavailable',
    'Cell is not rendered by the native view'
  );
}

export function revealDatabaseCell(
  request: Cell,
  check: (verifyVersion: boolean) => ViewSnapshot
) {
  const snapshot = check(true);
  idle(snapshot, !!request.focus);
  const cell = cellOf(snapshot, request);
  cell.scrollIntoView({
    block: 'center',
    inline: 'nearest',
    behavior: 'instant',
  });
  const current = check(true);
  if (!cell.isConnected || cell !== cellOf(current, request)) throw staleView();
  if (request.focus) {
    idle(current, true);
    const { group } = rowAt(current, request.index, request.rowId);
    // Native selection controllers look up a group in a quoted attribute.
    if (
      [group.key, request.columnId].some(key => key && /["'\\\n\r]/.test(key))
    )
      throw noDatabaseView();
    cell.selectCurrentCell(false);
    const focus = focusOf(check(false));
    if (
      focus?.columnId !== request.columnId ||
      focus.rowId !== request.rowId ||
      focus.index !== request.index ||
      focus.editing
    )
      throw new PluginError('unavailable', 'Native cell selection unavailable');
  }
  return { status: 'revealed', focused: !!request.focus } as const;
}

function opened(
  { editor, view }: DatabaseTarget,
  rowId: string,
  matches: (detail: HTMLElement) => boolean
) {
  for (const detail of editor.ownerDocument.querySelectorAll<RowDetail>(
    'affine-data-view-record-detail'
  )) {
    if (
      detail.view === view &&
      detail.rowId === rowId &&
      detail.isConnected &&
      matches(detail)
    )
      return true;
  }
  return;
}

export async function openDatabaseRow(
  request: Position,
  signal: AbortSignal,
  check: (verifyVersion: boolean) => ViewSnapshot
) {
  const { rowId, index } = request;
  const snapshot = check(true);
  idle(snapshot, true);
  const {
    target: { editor, block, view },
  } = snapshot;
  rowAt(snapshot, index, rowId);
  const model = editor.store.getBlock(rowId)?.model;
  if (!model) throw missingRow();
  // Native openDetailPanel redirects linked titles to a *different* note.
  // Never send a caller there or implicitly request access to another note.
  if ((model.text?.length ?? 0) > 65536) throw tooLarge();
  if (
    model.text?.deltas$
      .peek()
      .some(delta => delta.attributes?.reference?.type === 'LinkedPage')
  )
    throw new PluginError('unavailable', 'Open the linked note directly');
  const owner = editor.ownerDocument;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const current = () => {
    const active = check(false);
    rowAt(active, index, rowId);
    return active.target;
  };
  const validate = () => {
    try {
      current();
      return true;
    } catch {
      return false;
    }
  };
  opening.add(owner);
  let panel: ReturnType<typeof block.openRowDetail>;
  try {
    await awaitTables(signal, async pending => {
      pending.addEventListener('abort', abort, { once: true });
      try {
        const handle = block.openRowDetail(
          view,
          rowId,
          controller.signal,
          validate
        );
        if (!handle) throw noDatabaseView();
        panel = handle;
        await waitForView(pending, () => {
          const active = current();
          if (handle.failed) throw noDatabaseView();
          return opened(active, rowId, handle.matches);
        });
      } finally {
        pending.removeEventListener('abort', abort);
      }
    });
    if (!panel || !opened(current(), rowId, panel.matches))
      throw noDatabaseView();
    return { status: 'opened' } as const;
  } catch (error) {
    abort();
    throw error;
  } finally {
    panel?.release();
    opening.delete(owner);
  }
}

export function setGroupCollapsed(
  request: { groupIndex: number; collapsed: boolean },
  check: (verifyVersion: boolean) => ViewSnapshot
) {
  const snapshot = check(true);
  idle(snapshot, false);
  const group = snapshot.groups[request.groupIndex];
  const header = group?.header;
  if (
    snapshot.type !== 'table' ||
    group?.groupIndex !== request.groupIndex ||
    !header?.isConnected ||
    !header.setCollapsed
  )
    throw new PluginError('unavailable', 'This group cannot be collapsed');
  if (header.collapsed$.peek() !== request.collapsed)
    header.setCollapsed(request.collapsed);
  const latest = check(false).groups[request.groupIndex];
  if (
    latest?.header !== header ||
    latest.key !== group.key ||
    latest.collapsed !== request.collapsed
  )
    throw staleView();
  return { collapsed: latest.collapsed };
}
