import {
  TableViewRowSelection,
  type TableViewSelection,
  type TableViewSelectionWithType,
} from './selection';

type Anchor = HTMLElement & { rowId: string; columnId: string };
type Controller = {
  get selection(): TableViewSelectionWithType | undefined;
  set selection(value: TableViewSelection | undefined);
  getCellContainer(
    group: string | undefined,
    row: number,
    column: number
  ): Anchor | undefined;
};

/** The database block receives keyDown before the ancestor's shortcuts.
 * Handle menu keys before a printable character can start a cell edit. */
export function openTableCellMenu(
  event: KeyboardEvent,
  controller: Controller,
  readonly: boolean,
  open: (cell: Anchor) => void
) {
  if (
    readonly ||
    event.isComposing ||
    event.defaultPrevented ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    !(
      event.key === '/' ||
      event.key === 'ContextMenu' ||
      (event.shiftKey && event.key === 'F10')
    ) ||
    (event.target instanceof Element &&
      event.target.closest('input,textarea,button,select'))
  )
    return false;
  const selection = controller.selection;
  if (!selection || TableViewRowSelection.is(selection) || selection.isEditing)
    return false;
  const { groupKey, focus } = selection;
  const cell = controller.getCellContainer(
    groupKey,
    focus.rowIndex,
    focus.columnIndex
  );
  if (!cell) return false;
  event.preventDefault();
  controller.selection = TableViewRowSelection.create({
    rows: [{ id: cell.rowId, groupKey }],
  });
  open(cell);
  return true;
}
