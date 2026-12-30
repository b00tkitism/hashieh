import * as contextMenu from '@blocksuite/affine-components/context-menu';
import { describe, expect, it, vi } from 'vitest';

import {
  type DataViewMenuTarget,
  registerDataViewMenu,
} from '../core/action-menu.js';
import { multiSelectPropertyType } from '../property-presets/multi-select/define.js';
import { selectPropertyType } from '../property-presets/select/define.js';
import { TableHotkeysController } from '../view-presets/table/pc/controller/hotkeys.js';
import { TableHotkeysController as VirtualHotkeysController } from '../view-presets/table/pc-virtual/controller/hotkeys.js';
import {
  TableViewAreaSelection,
  TableViewRowSelection,
} from '../view-presets/table/selection';

const TAG_COLUMN_TYPES = [
  selectPropertyType.type,
  multiSelectPropertyType.type,
] as const;

function createLogic() {
  const view = {
    readonly$: { peek: () => false },
    rowsDelete: vi.fn(),
    lockRows: vi.fn(),
    rows$: { value: [] },
    groupTrait: { groupsDataList$: { value: [] } },
  };
  const ui = { disposables: { add: vi.fn() }, requestUpdate: vi.fn() };
  const selectionController = {
    selection: undefined as any,
    getCellContainer: vi.fn(),
    insertRowAfter: vi.fn(),
    focusToCell: vi.fn(),
    rowSelectionChange: vi.fn(),
    areaToRows: vi.fn().mockReturnValue([]),
    rowsToArea: vi.fn(),
    navigateRowSelection: vi.fn(),
    selectionAreaUp: vi.fn(),
    selectionAreaDown: vi.fn(),
    selectionAreaLeft: vi.fn(),
    selectionAreaRight: vi.fn(),
    isRowSelection: vi.fn().mockReturnValue(false),
  };
  const logic: any = {
    view,
    ui$: { value: ui },
    selectionController,
    bindHotkey: vi.fn((hotkeys: any) => {
      logic.hotkeys = hotkeys;
      return { dispose: vi.fn() };
    }),
    handleEvent: vi.fn((name: string, handler: any) => {
      if (name === 'keyDown') logic.keyDown = handler;
      return { dispose: vi.fn() };
    }),
  };
  return { logic, view, ui, selectionController };
}

describe('TableHotkeysController', () => {
  it('deletes rows on Backspace', () => {
    const { logic, view, ui, selectionController } = createLogic();
    const ctrl = new TableHotkeysController(logic as any);
    ctrl.hostConnected();
    selectionController.selection = TableViewRowSelection.create({
      rows: [{ id: 'r1' }],
    });
    logic.hotkeys.Backspace();
    expect(selectionController.selection).toBeUndefined();
    expect(view.rowsDelete).toHaveBeenCalledWith(['r1']);
    expect(ui.requestUpdate).toHaveBeenCalled();
  });

  it('starts editing on character key', () => {
    const { logic, selectionController } = createLogic();
    const ctrl = new TableHotkeysController(logic as any);
    ctrl.hostConnected();
    const cell = {
      rowId: 'r1',
      dataset: { rowId: 'r1', columnId: 'c1' },
      isEditing$: { value: true },
      column: {
        valueSetFromString: vi.fn(),
        type$: { value: 'text' },
      },
    };
    selectionController.getCellContainer.mockReturnValue(cell);
    selectionController.selection = TableViewAreaSelection.create({
      focus: { rowIndex: 0, columnIndex: 0 },
      isEditing: false,
    });
    const evt = {
      key: 'A',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      preventDefault: vi.fn(),
    };
    logic.keyDown({ get: () => ({ raw: evt }) });
    expect(cell.column.valueSetFromString).toHaveBeenCalledWith('r1', 'A');
    expect(selectionController.selection.isEditing).toBe(true);
    expect(evt.preventDefault).toHaveBeenCalled();
  });

  it.each(TAG_COLUMN_TYPES)(
    'stages draft for %s column instead of valueSetFromString',
    columnType => {
      const { logic, selectionController } = createLogic();
      const ctrl = new TableHotkeysController(logic as any);
      ctrl.hostConnected();
      const setTagDraft = vi.fn();
      const cell = {
        rowId: 'r1',
        dataset: { rowId: 'r1', columnId: 'c1' },
        column: {
          valueSetFromString: vi.fn(),
          type$: { value: columnType },
        },
        setTagDraft,
      };
      selectionController.getCellContainer.mockReturnValue(cell);
      selectionController.selection = TableViewAreaSelection.create({
        focus: { rowIndex: 0, columnIndex: 0 },
        isEditing: false,
      });
      const evt = {
        key: 'C',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        preventDefault: vi.fn(),
      };
      logic.keyDown({ get: () => ({ raw: evt }) });
      expect(cell.column.valueSetFromString).not.toHaveBeenCalled();
      expect(setTagDraft).toHaveBeenCalledWith('C');
      expect(selectionController.selection.isEditing).toBe(true);
    }
  );
});

describe('Virtual TableHotkeysController', () => {
  it('writes character to cell', () => {
    const { logic, selectionController } = createLogic();
    const ctrl = new VirtualHotkeysController(logic as any);
    ctrl.hostConnected();
    const cell = {
      rowId: 'r1',
      dataset: { rowId: 'r1', columnId: 'c1' },
      isEditing$: { value: true },
      column$: {
        value: {
          valueSetFromString: vi.fn(),
          type$: { value: 'text' },
        },
      },
    };
    selectionController.getCellContainer.mockReturnValue(cell);
    selectionController.selection = TableViewAreaSelection.create({
      focus: { rowIndex: 1, columnIndex: 0 },
      isEditing: false,
    });
    const evt = {
      key: 'b',
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      preventDefault: vi.fn(),
    };
    logic.keyDown({ get: () => ({ raw: evt }) });
    expect(cell.column$.value.valueSetFromString).toHaveBeenCalledWith(
      'r1',
      'b'
    );
    expect(selectionController.selection.isEditing).toBe(true);
    expect(evt.preventDefault).toHaveBeenCalled();
  });

  it.each(TAG_COLUMN_TYPES)(
    'stages draft for %s column instead of valueSetFromString',
    columnType => {
      const { logic, selectionController } = createLogic();
      const ctrl = new VirtualHotkeysController(logic as any);
      ctrl.hostConnected();
      const setTagDraft = vi.fn();
      const cell = {
        rowId: 'r1',
        dataset: { rowId: 'r1', columnId: 'c1' },
        column$: {
          value: {
            valueSetFromString: vi.fn(),
            type$: { value: columnType },
          },
        },
        setTagDraft,
      };
      selectionController.getCellContainer.mockReturnValue(cell);
      selectionController.selection = TableViewAreaSelection.create({
        focus: { rowIndex: 1, columnIndex: 0 },
        isEditing: false,
      });
      const evt = {
        key: 'C',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        preventDefault: vi.fn(),
      };
      logic.keyDown({ get: () => ({ raw: evt }) });
      expect(cell.column$.value.valueSetFromString).not.toHaveBeenCalled();
      expect(setTagDraft).toHaveBeenCalledWith('C');
      expect(selectionController.selection.isEditing).toBe(true);
    }
  );
});
describe.each([
  { mode: 'table', Controller: TableHotkeysController },
  { mode: 'virtual table', Controller: VirtualHotkeysController },
])('$mode cell menu', ({ Controller }) => {
  it.each(['/', 'F10', 'ContextMenu'])(
    'opens %s on the focused cell without editing',
    key => {
      const { logic, selectionController } = createLogic();
      const ctrl = new Controller(logic);
      ctrl.hostConnected();
      const cell = Object.assign(document.createElement('div'), {
        rowId: 'r2',
        columnId: 'amount',
      });
      selectionController.getCellContainer.mockReturnValue(cell);
      selectionController.selection = TableViewAreaSelection.create({
        focus: { rowIndex: 1, columnIndex: 2 },
        isEditing: false,
      });
      const calls: DataViewMenuTarget[] = [];
      const provider = registerDataViewMenu({
        label: () => undefined,
        actions(at) {
          calls.push(at);
          return [];
        },
      });
      const menu = vi
        .spyOn(contextMenu, 'popFilterableSimpleMenu')
        .mockImplementation(() => {});
      try {
        const raw = new KeyboardEvent('keydown', {
          key,
          shiftKey: key === 'F10',
          cancelable: true,
        });
        expect(logic.keyDown({ get: () => ({ raw }) })).toBe(true);
        expect(raw.defaultPrevented).toBe(true);
        expect(menu).toHaveBeenCalledTimes(1);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({
          rowId: 'r2',
          columnId: 'amount',
          selectedRowIds: ['r2'],
        });
        expect(calls[0]?.current()).toBe(true);
        selectionController.selection = undefined;
        expect(calls[0]?.current()).toBe(false);
      } finally {
        menu.mockRestore();
        provider.dispose();
      }
    }
  );

  it('keeps composition, readonly fields and active cell editing outside the menu', () => {
    const { logic, view, selectionController } = createLogic();
    new Controller(logic).hostConnected();
    const active = (isEditing: boolean) =>
      TableViewAreaSelection.create({
        focus: { rowIndex: 0, columnIndex: 0 },
        isEditing,
      });
    const raw = new KeyboardEvent('keydown', { key: '/', cancelable: true });
    selectionController.selection = active(true);
    logic.keyDown({ get: () => ({ raw }) });
    selectionController.selection = active(false);
    logic.keyDown({ get: () => ({ raw, composing: true }) });
    view.readonly$.peek = () => true;
    logic.keyDown({ get: () => ({ raw }) });
    expect(raw.defaultPrevented).toBe(false);
    expect(selectionController.getCellContainer).not.toHaveBeenCalled();
  });
});
