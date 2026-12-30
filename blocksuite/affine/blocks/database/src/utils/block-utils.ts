import type {
  CellDataType,
  ColumnDataType,
  ColumnUpdater,
  DatabaseBlockModel,
  ViewBasicDataType,
} from '@blocksuite/affine-model';
import { orderedDatabaseViews } from '@blocksuite/affine-model';
import {
  arrayMove,
  insertPositionToIndex,
  type InsertToPosition,
} from '@blocksuite/affine-shared/utils';
import type { BlockModel } from '@blocksuite/store';

export function addProperty(
  model: DatabaseBlockModel,
  position: InsertToPosition,
  column: Omit<ColumnDataType, 'id'> & {
    id?: string;
  }
): string {
  const id = column.id ?? model.store.workspace.idGenerator();
  if (model.props.columns.some(v => v.id === id)) {
    return id;
  }
  model.store.transact(() => {
    const col: ColumnDataType = {
      ...column,
      id,
    };
    model.props.columns.splice(
      insertPositionToIndex(position, model.props.columns),
      0,
      col
    );
  });
  return id;
}

export function copyCellsByProperty(
  model: DatabaseBlockModel,
  fromId: ColumnDataType['id'],
  toId: ColumnDataType['id']
) {
  model.store.transact(() => {
    Object.keys(model.props.cells).forEach(rowId => {
      const cell = model.props.cells[rowId]?.[fromId];
      if (cell && model.props.cells[rowId]) {
        model.props.cells[rowId][toId] = {
          ...cell,
          columnId: toId,
        };
      }
    });
  });
}

export function deleteColumn(
  model: DatabaseBlockModel,
  columnId: ColumnDataType['id']
) {
  const index = model.props.columns.findIndex(v => v.id === columnId);
  if (index < 0) return;

  model.store.transact(() => {
    model.props.columns.splice(index, 1);
  });
}

export function deleteRows(model: DatabaseBlockModel, rowIds: string[]) {
  model.store.transact(() => {
    for (const rowId of rowIds) {
      delete model.props.cells[rowId];
    }
  });
}

export function deleteView(model: DatabaseBlockModel, id: string) {
  model.store.captureSync();
  model.store.transact(() => {
    const index = model.props.views.findIndex(view => view.id === id);
    if (index >= 0) model.props.views.splice(index, 1);
    if (model.props.viewOrder?.includes(id))
      model.props.viewOrder = model.props.viewOrder.filter(key => key !== id);
  });
}

export function duplicateView(model: DatabaseBlockModel, id: string): string {
  const newId = model.store.workspace.idGenerator();
  model.store.transact(() => {
    const index = model.props.views.findIndex(v => v.id === id);
    const view = model.props.views[index];
    if (view) {
      if (model.props.viewOrder?.length) {
        const ids = orderedDatabaseViews(
          model.props.views,
          model.props.viewOrder,
          item => item.id
        ).map(item => item.id);
        ids.splice(ids.indexOf(id) + 1, 0, newId);
        model.props.viewOrder = ids;
      }
      model.props.views.splice(
        index + 1,
        0,
        JSON.parse(JSON.stringify({ ...view, id: newId }))
      );
    }
  });
  return newId;
}

export function getCell(
  model: DatabaseBlockModel,
  rowId: BlockModel['id'],
  columnId: ColumnDataType['id']
): CellDataType | null {
  if (columnId === 'title') {
    return {
      columnId: 'title',
      value: rowId,
    };
  }
  const yRow = model.props.cells$.value[rowId];
  const yCell = yRow?.[columnId] ?? null;
  if (!yCell) return null;

  return {
    columnId: yCell.columnId,
    value: yCell.value,
  };
}

export function getProperty(
  model: DatabaseBlockModel,
  id: ColumnDataType['id']
): ColumnDataType | undefined {
  return model.props.columns.find(v => v.id === id);
}

export function moveViewTo(
  model: DatabaseBlockModel,
  id: string,
  position: InsertToPosition
) {
  model.store.transact(() => {
    const ordered = orderedDatabaseViews(
      model.props.views,
      model.props.viewOrder,
      item => item.id
    );
    if (!ordered.some(item => item.id === id)) return;
    model.props.viewOrder = arrayMove(
      [...ordered],
      v => v.id === id,
      arr => insertPositionToIndex(position, arr)
    ).map(item => item.id);
  });
}

export function updateCell(
  model: DatabaseBlockModel,
  rowId: string,
  cell: CellDataType
) {
  model.store.transact(() => {
    const columnId = cell.columnId;
    if (
      rowId === '__proto__' ||
      rowId === 'constructor' ||
      rowId === 'prototype'
    ) {
      console.error('Invalid rowId');
      return;
    }
    if (
      columnId === '__proto__' ||
      columnId === 'constructor' ||
      columnId === 'prototype'
    ) {
      console.error('Invalid columnId');
      return;
    }
    if (!model.props.cells[rowId]) {
      model.props.cells[rowId] = Object.create(null);
    }
    if (model.props.cells[rowId]) {
      model.props.cells[rowId][columnId] = {
        columnId: columnId,
        value: cell.value,
      };
    }
  });
}

export function updateCells(
  model: DatabaseBlockModel,
  columnId: string,
  cells: Record<string, unknown>
) {
  model.store.transact(() => {
    Object.entries(cells).forEach(([rowId, value]) => {
      if (
        rowId === '__proto__' ||
        rowId === 'constructor' ||
        rowId === 'prototype'
      ) {
        throw new Error('Invalid rowId');
      }
      if (!model.props.cells[rowId]) {
        model.props.cells[rowId] = Object.create(null);
      }
      if (model.props.cells[rowId]) {
        model.props.cells[rowId][columnId] = {
          columnId,
          value,
        };
      }
    });
  });
}

export function updateProperty(
  model: DatabaseBlockModel,
  id: string,
  updater: ColumnUpdater,
  defaultValue?: Record<string, unknown>
) {
  const index = model.props.columns.findIndex(v => v.id === id);
  if (index == null) {
    return;
  }
  model.store.transact(() => {
    const column = model.props.columns[index];
    if (!column) {
      return;
    }
    const result = updater(column);
    model.props.columns[index] = { ...defaultValue, ...column, ...result };
  });
  return id;
}

/** Width, visibility and statistic changes must retain the existing column
 * objects. A peer can be editing another column in the same list. */
function patchColumnDisplay(stored: unknown, next: unknown) {
  if (
    !Array.isArray(stored) ||
    !Array.isArray(next) ||
    stored.length !== next.length
  )
    return false;
  const keys = ['width', 'hide', 'statCalcType'];
  if (
    !next.every((column, i) => {
      const current = stored[i];
      return (
        typeof column?.id === 'string' &&
        current?.id === column.id &&
        Object.keys(column).every(
          field =>
            keys.includes(field) || Object.is(column[field], current[field])
        )
      );
    })
  )
    return false;
  next.forEach((column, i) => {
    const current = stored[i];
    for (const key of keys) {
      if (!(key in column) || Object.is(current[key], column[key])) continue;
      if (column[key] === undefined) Reflect.deleteProperty(current, key);
      else Reflect.set(current, key, column[key]);
    }
  });
  return true;
}

export const updateView = <ViewData extends ViewBasicDataType>(
  model: DatabaseBlockModel,
  id: string,
  update: (data: ViewData) => Partial<ViewData>
) => {
  model.store.transact(() => {
    const view = model.props.views.find(item => item.id === id);
    if (!view) return;
    // Some native controls return a spread of the current view. Reassigning
    // an unchanged proxy would replace its collaborative subtree.
    const delta = update(view as ViewData);
    for (const key of Object.keys(delta) as (keyof ViewData)[]) {
      const stored = (view as ViewData)[key];
      if (Object.is(stored, delta[key])) continue;
      if (
        key === 'columns' &&
        (view.mode === 'table' || view.mode === 'kanban') &&
        patchColumnDisplay(stored, delta[key])
      )
        continue;
      Reflect.set(view, key, delta[key]);
    }
  });
};
export const DATABASE_CONVERT_WHITE_LIST = ['affine:list', 'affine:paragraph'];
