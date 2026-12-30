import {
  databaseRow,
  type DatabaseTarget,
  missingRow,
  noDatabaseView,
  tooLarge,
} from './database-interaction-target';
import { PluginError } from './errors';

type Peek<T> = { peek(): T };
type Rows = readonly (string | { rowId: string })[];
export type TableGroupElement = HTMLElement & {
  tableViewLogic: DatabaseTarget['logic'];
  group?: { key: string };
  collapsed$: Peek<boolean>;
  setCollapsed?(next: boolean): void;
};
type Group = {
  key?: string;
  rows: Rows;
  groupIndex: number | null;
  collapsed: boolean | null;
  header?: TableGroupElement;
};
const noRows: Rows = [];
const groupKeys = new Set([
  'select',
  'multi-select',
  'checkbox',
  'date',
  'rich-text',
  'title',
  'number',
]);
type Grouped = {
  groupTrait?: {
    groupInfo$: Peek<{ property: { type$: Peek<string> } } | undefined>;
    groupsDataList$: Peek<{ key: string; rows: Rows }[] | undefined>;
  };
  isInHeader?(id: string): boolean;
  getHeaderTitle?(rowId: string): { id: string } | undefined;
};
type Virtual = {
  virtualScroll$?: Peek<unknown>;
  groups$?: Peek<{ id: string; rows: Rows }[]>;
};
type Selection = ReturnType<DatabaseTarget['logic']['selection$']['peek']>;
export type ViewSnapshot = ReturnType<typeof viewSnapshot>;
export const staleView = () =>
  new PluginError('stale', 'Read the current database view again');
const rowKey = (row: Rows[number] | undefined) =>
  typeof row === 'string' ? row : row?.rowId;

// Use the lists driving this renderer, including search, filter, native sort,
// group order and collapsed groups. A multi-select row can occur more than once.
function groupsOf({ renderer, logic, view }: DatabaseTarget): Group[] {
  const trait = (view as Grouped).groupTrait;
  const grouped = trait?.groupsDataList$.peek();
  const virtual = logic as Virtual;
  if (virtual.virtualScroll$ && virtual.groups$) {
    const groups = virtual.groups$.peek();
    if (groups.length > 512) throw tooLarge();
    return groups.map(({ id, rows }, index) => ({
      key: id,
      collapsed: null,
      rows,
      groupIndex: grouped ? index : null,
    }));
  }
  if (!grouped) {
    if (view.type === 'kanban') throw noDatabaseView();
    return [{ rows: view.rows$.peek(), groupIndex: null, collapsed: null }];
  }
  if (grouped.length > 512) throw tooLarge();
  const headers = new Map<string, TableGroupElement>();
  if (view.type === 'table') {
    for (const tag of [
      'affine-data-view-table-group',
      'mobile-table-group',
    ] as const) {
      for (const element of renderer.querySelectorAll<TableGroupElement>(tag)) {
        if (
          element.tableViewLogic === logic &&
          element.group &&
          element.closest('affine-data-view-renderer') === renderer
        )
          headers.set(element.group.key, element);
      }
    }
  }
  const groups: Group[] = [];
  for (const group of grouped) {
    if (!group) continue;
    const header = headers.get(group.key);
    const collapsed = header?.collapsed$.peek() ?? null;
    groups.push({
      key: group.key,
      header,
      collapsed,
      rows: collapsed ? noRows : group.rows,
      groupIndex: groups.length,
    });
  }
  return groups;
}

export function viewSnapshot(target: DatabaseTarget, readonly: boolean) {
  const { view, logic, viewId } = target;
  const type = view.type;
  if (type !== 'table' && type !== 'kanban') throw noDatabaseView();
  const groups = groupsOf(target);
  if (groups.some(group => (group.key?.length ?? 0) > 512)) throw tooLarge();
  const property = (view as Grouped).groupTrait?.groupInfo$.peek()?.property;
  const showKeys = !!property && groupKeys.has(property.type$.peek());
  const count = groups.reduce((n, group) => n + group.rows.length, 0);
  if (count > 200000) throw tooLarge();
  const columns = view.properties$.peek();
  if (columns.length > 512) throw tooLarge();
  const columnIds = columns.map(column => column.id);
  if (type === 'kanban') {
    const board = view as Grouped;
    const title = board.getHeaderTitle?.('')?.id;
    for (let i = columnIds.length - 1; i >= 0; i--)
      if (board.isInHeader?.(columnIds[i])) columnIds.splice(i, 1);
    if (title) columnIds.unshift(title);
  }
  if (
    columnIds.some(id => !id || id.length > 512) ||
    new Set(columnIds).size !== columnIds.length
  )
    throw noDatabaseView();
  const active = logic.selection$.peek();
  const selection =
    active?.viewId === viewId && active.type === type ? active : undefined;
  return {
    target,
    type,
    viewId,
    groups,
    count,
    showKeys,
    columnIds,
    columns,
    selection,
    readOnly: readonly || view.readonly$.peek(),
  } as const;
}

// Remember identities only. No cells, private group labels or editor objects
// are retained by a caller's version between pages.
export function viewVersions() {
  let next = 0;
  const identity = new WeakMap<object, number>();
  const versions = new WeakMap<object, { stamp: string; version: string }>();
  function key(value?: object) {
    if (!value) return 0;
    const previous = identity.get(value);
    if (previous) return previous;
    identity.set(value, ++next);
    return next;
  }
  return (
    snapshot: ViewSnapshot,
    scope: string,
    revision: number | undefined
  ) => {
    const { target, groups, columns, columnIds, selection, readOnly } =
      snapshot;
    const { root, renderer, logic, editor, view } = target;
    const stamp = JSON.stringify([
      scope,
      revision,
      key(editor),
      key(renderer),
      key(logic),
      key(view),
      key(columns),
      columnIds,
      key(selection),
      readOnly,
      groups.map(group => [
        key(group.rows),
        group.rows.length,
        key(group.header),
        group.collapsed,
      ]),
    ]);
    const old = versions.get(root);
    if (old?.stamp === stamp) return old.version;
    const version = crypto.randomUUID();
    versions.set(root, { version, stamp });
    return version;
  };
}

function selectedBy(selection: Selection) {
  const selected = new Map<string | undefined, Set<string>>();
  const groups = new Set<string>();
  const add = (group: string | undefined, row: string) => {
    const rows = selected.get(group) ?? new Set<string>();
    rows.add(row);
    selected.set(group, rows);
  };
  if (selection?.selectionType === 'row') {
    if (selection.rows.length > 4096) throw tooLarge();
    for (const row of selection.rows) add(row.groupKey, row.id);
  } else if (selection?.selectionType === 'card') {
    if (selection.cards.length > 4096) throw tooLarge();
    for (const row of selection.cards) add(row.groupKey, row.cardId);
  } else if (selection?.selectionType === 'group') {
    if (selection.groupKeys.length > 1024) throw tooLarge();
    for (const group of selection.groupKeys) groups.add(group);
  } else if (selection?.selectionType === 'cell') {
    add(selection.groupKey, selection.cardId);
  }
  return (group: Group, index: number, row: string) => {
    if (selection?.selectionType === 'area') {
      const { start, end } = selection.rowsSelection;
      return (
        selection.groupKey === group.key &&
        index >= Math.min(start, end) &&
        index <= Math.max(start, end)
      );
    }
    return (
      (group.key !== undefined && groups.has(group.key)) ||
      selected.get(group.key)?.has(row) === true
    );
  };
}

export function focusOf({
  selection,
  groups,
  columnIds,
  target,
}: ViewSnapshot) {
  if (
    selection?.selectionType !== 'area' &&
    selection?.selectionType !== 'cell'
  )
    return null;
  let index = 0;
  for (const group of groups) {
    if (group.key !== selection.groupKey) {
      index += group.rows.length;
      continue;
    }
    const local =
      selection.selectionType === 'area'
        ? selection.focus.rowIndex
        : group.rows.findIndex(row => rowKey(row) === selection.cardId);
    const columnId =
      selection.selectionType === 'area'
        ? columnIds[selection.focus.columnIndex]
        : selection.columnId;
    const rowId = rowKey(group.rows[local]);
    if (!rowId || !columnIds.includes(columnId)) return null;
    databaseRow(target, rowId);
    return {
      rowId,
      columnId,
      index: index + local,
      groupIndex: group.groupIndex,
      editing: selection.isEditing,
    };
  }
  return null;
}

export function viewPage(
  snapshot: ViewSnapshot,
  version: string,
  limit: number,
  cursor?: string
) {
  const {
    target,
    type,
    viewId,
    groups,
    count,
    columnIds,
    selection,
    readOnly,
  } = snapshot;
  const [stamp, offset] = cursor?.split('.') ?? [];
  const start = Number(offset ?? 0);
  if (cursor && (stamp !== version || start >= count)) throw staleView();
  const selected = selectedBy(selection);
  const rows: {
    rowId: string;
    index: number;
    groupIndex: number | null;
    selected: boolean;
  }[] = [];
  let base = 0;
  for (const group of groups) {
    for (
      let i = Math.max(start - base, 0);
      i < group.rows.length && rows.length < limit;
      i++
    ) {
      const rowId = rowKey(group.rows[i]);
      if (!rowId) throw missingRow();
      databaseRow(target, rowId);
      rows.push({
        rowId,
        index: base + i,
        groupIndex: group.groupIndex,
        selected: selected(group, i, rowId),
      });
    }
    base += group.rows.length;
    if (rows.length >= limit) break;
  }
  const next = start + rows.length;
  return {
    blockId: target.blockId,
    viewId,
    type,
    version,
    readOnly,
    columnIds,
    count,
    groups: groups.flatMap(group =>
      group.groupIndex === null
        ? []
        : [
            {
              index: group.groupIndex,
              key: snapshot.showKeys ? (group.key ?? null) : null,
              collapsed: group.collapsed,
            },
          ]
    ),
    selection: selection?.selectionType ?? 'none',
    focus: focusOf(snapshot),
    rows,
    ...(next < count ? { cursor: `${version}.${next}` } : {}),
  } as const;
}

export function rowAt(snapshot: ViewSnapshot, index: number, rowId: string) {
  let local = index;
  for (const group of snapshot.groups) {
    if (local < group.rows.length) {
      if (rowKey(group.rows[local]) !== rowId) throw missingRow();
      return { row: databaseRow(snapshot.target, rowId), group, local };
    }
    local -= group.rows.length;
  }
  throw missingRow();
}
