import {
  type CellRenderProps,
  DatabaseBlockDataSource,
  databaseBlockViewMap,
  type DataSource,
  type DataViewCellLifeCycle,
  DataViewUILogicBase,
  extensionBase,
  type PropertyMetaConfig,
  renderUniLit,
  type SingleView,
  type ViewMeta,
} from '@blocksuite/affine/blocks/database';
import type { UniComponent } from '@blocksuite/affine/shared/types';
import { Text } from '@blocksuite/affine/store';
import { effect, untracked } from '@preact/signals-core';
import { render } from 'lit';
import type * as Y from 'yjs';

import type { DatabaseOwner } from './database-access';
import {
  type ColumnSpec,
  extensionKey,
  readText,
  type ViewSpec,
  writeText,
} from './database-types';
import { PluginError } from './errors';
import type { Json } from './json';
import { MountPoint } from './mount';

function icon(path = 'M4 5h16v14H4zM4 10h16M10 10v9'): UniComponent {
  return element => {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    const attributes = {
      viewBox: '0 0 24 24',
      width: '1em',
      height: '1em',
      'aria-hidden': 'true',
      // The app fills its own icons.
      style: 'fill:none;stroke:currentColor;stroke-width:1.7',
    };
    for (const [name, value] of Object.entries(attributes)) {
      svg.setAttribute(name, value);
    }
    const shape = document.createElementNS(ns, 'path');
    shape.setAttribute('d', path);
    svg.append(shape);
    element.append(svg);
    return { update() {}, unmount: () => svg.remove() };
  };
}

/** The database that a data source shows, for this plugin. */
function databaseOf(owner: DatabaseOwner, source: DataSource) {
  if (!(source instanceof DatabaseBlockDataSource)) {
    throw new PluginError('unavailable', 'Not a database block');
  }
  return owner.open(source.doc, source.blockId);
}

type StoredText = Text | Y.Text | undefined;
type CellProps = CellRenderProps<
  Record<string, unknown>,
  StoredText,
  string | null
>;

/** One cell. AFFiNE decides when the user edits it. */
function cellView(
  owner: DatabaseOwner,
  spec: ColumnSpec
): UniComponent<CellProps, DataViewCellLifeCycle> {
  return (element, initial, expose) => {
    const { lifetime } = owner;
    let props = initial;
    let field: HTMLInputElement | undefined;
    const root = document.createElement('div');
    root.className = 'affine-ext-cell';
    root.style.width = '100%';
    element.append(root);

    const stored = () => {
      const value = props.cell.value$.peek();
      return value instanceof Text ? value.yText : value;
    };
    const textOf = () => stored()?.toString() ?? '';
    const access = () => databaseOf(owner, props.cell.view.manager.dataSource);
    const setValue = (value: Json) => {
      const { propertyId, rowId } = props.cell;
      access().transact(database => database.setCell(rowId, propertyId, value));
    };
    const close = () => props.selectCurrentCell(false);
    const point = new MountPoint({
      name: 'Database cell',
      open() {
        const container = document.createElement('div');
        root.replaceChildren(container);
        return container;
      },
      close: () => root.replaceChildren(textOf()),
      run: (_, call) => lifetime.timed('view', call)(),
    });

    /** What the user typed, unless it means nothing. */
    const commit = () => {
      const text = field?.value.trim();
      if (text === undefined || text === textOf()) {
        return;
      }
      const value = readText(spec, text);
      if (value !== undefined) {
        setValue(value);
      }
    };
    /** Any value can be typed as text, also without an editor for it. */
    const showField = () => {
      if (field) {
        return;
      }
      point.dispose();
      const input = document.createElement('input');
      input.value = textOf();
      input.dir = 'auto';
      input.setAttribute('aria-label', props.cell.property.name$.peek());
      input.style.cssText =
        'width:100%;border:0;outline:0;padding:0;background:none;color:inherit;font:inherit';
      input.addEventListener('keydown', event => {
        if (event.key === 'Enter' && !event.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      });
      field = input;
      root.replaceChildren(input);
      input.focus();
    };
    const show = () => {
      const { cell, isEditing$ } = props;
      const readonly = cell.property.readonly$.peek() || !access().canWrite();
      const isEditing = isEditing$.peek() && !readonly;
      if (isEditing && !spec.mountEditor) {
        showField();
        return;
      }
      field = undefined;
      const { docId, blockId } = access();
      const text = textOf();
      point.show({
        lifetime,
        mount: (isEditing && spec.mountEditor) || spec.mountCell,
        props: {
          docId,
          blockId,
          rowId: cell.rowId,
          columnId: cell.propertyId,
          value: readText(spec, text) ?? null,
          text,
          readonly,
        },
        live: { setValue, close },
      });
    };

    const follow = () =>
      effect(() => {
        const { cell, isEditing$ } = props;
        const value = cell.value$.value;
        const text = value instanceof Text ? value.yText : value;
        void [cell.property.readonly$.value, isEditing$.value];
        // The signals that a plugin reads are not those of this cell.
        untracked(show);
        text?.observe(show);
        return () => text?.unobserve(show);
      });
    let stop = follow();
    const access$ = owner.binding.accessChanged.subscribe(show);

    // As the cells of AFFiNE do, keep what belongs to the editor in it.
    const keep = (event: Event) => {
      if (props.isEditing$.peek()) {
        event.stopPropagation();
      }
    };
    for (const type of ['click', 'copy', 'cut', 'paste']) {
      root.addEventListener(type, keep);
    }
    expose({
      beforeEnterEditMode: () => access().canWrite(),
      afterEnterEditingMode: () => field?.focus(),
      beforeExitEditingMode: commit,
      focusCell: () => true,
      blurCell: () => true,
      forceUpdate: show,
    });
    return {
      update(next) {
        stop();
        props = next;
        stop = follow();
      },
      unmount() {
        stop();
        access$();
        point.dispose();
        root.remove();
      },
    };
  };
}

const focusable =
  'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** The whole view below the title, the tabs and the tools of the database. */
function pluginView(owner: DatabaseOwner, spec: ViewSpec) {
  return class extends DataViewUILogicBase<SingleView> {
    private element?: HTMLElement;

    clearSelection = () => {};
    // Rows move by drag only within the view, which is up to the plugin.
    showIndicator = () => false;
    hideIndicator = () => {};
    moveTo = () => {};
    focusFirstCell = () =>
      this.element?.querySelector<HTMLElement>(focusable)?.focus();
    private readonly openRow = (rowId: string) =>
      this.root.openDetailPanel({ view: this.view, rowId });
    addRow = (position: Parameters<SingleView['rowAdd']>[0]) => {
      if (this.view.readonly$.peek()) {
        return undefined;
      }
      const row = this.view.rowAdd(position);
      this.openRow(row);
      return row;
    };

    renderer: DataViewUILogicBase<SingleView>['renderer'] = element => {
      const { view } = this;
      const { accessChanged } = owner.binding;
      const database = databaseOf(owner, view.manager.dataSource);
      const { blocks, blockId, docId, reading, transact } = database;
      const header = document.createElement('div');
      const root = document.createElement('div');
      root.className = 'affine-ext-database-view';
      // See defineViews in custom-views.ts.
      const place = document.createElement(
        'affine-ext-mount'
      ) as HTMLElement & { content: object };
      root.append(place);
      element.append(header, root);
      this.element = root;
      render(renderUniLit(this.headerWidget, { dataViewLogic: this }), header);

      let isActive = true;
      let isQueued = false;
      const show = () => {
        if (!isActive || !blocks.has(blockId)) {
          return;
        }
        const rows = new Map(reading.rows().map(row => [row.id, row]));
        const columns = new Map(reading.columns().map(item => [item.id, item]));
        const pick = <T>(all: Map<string, T>, ids: string[]) =>
          ids.flatMap(id => all.get(id) ?? []);
        place.content = {
          lifetime: owner.lifetime,
          mount: spec.mount,
          fallback: spec.name,
          canRetry: true,
          props: {
            docId,
            blockId,
            viewId: view.id,
            rows: pick(
              rows,
              view.rows$.peek().map(({ rowId }) => rowId)
            ),
            columns: pick(
              columns,
              view.properties$.peek().map(({ id }) => id)
            ),
            readonly: view.readonly$.peek() || !database.canWrite(),
          },
          live: { transact, openRow: this.openRow },
        };
      };
      const schedule = () => {
        if (!isQueued) {
          isQueued = true;
          queueMicrotask(() => {
            isQueued = false;
            show();
          });
        }
      };
      const changed: Parameters<typeof blocks.observeDeep>[0] = events => {
        const isShown = (id: unknown) =>
          id === blockId ||
          (blocks.get(String(id)) &&
            view.manager.dataSource.rows$.peek().includes(String(id)));
        if (
          events.some(({ path, changes }) =>
            path.length
              ? isShown(path[0])
              : [...changes.keys.keys()].some(isShown)
          )
        ) {
          schedule();
        }
      };
      blocks.observeDeep(changed);
      const access$ = accessChanged.subscribe(schedule);
      const stop = effect(() => {
        void [view.rows$.value, view.properties$.value, view.readonly$.value];
        schedule();
      });
      return {
        update() {},
        unmount: () => {
          isActive = false;
          stop();
          access$();
          blocks.unobserveDeep(changed);
          render(null, header);
          header.remove();
          root.remove();
          this.element = undefined;
        },
      };
    };
  };
}

function columnMeta(owner: DatabaseOwner, spec: ColumnSpec) {
  const { type, name } = spec;
  const text = DatabaseBlockDataSource.propertiesMap.peek()[
    extensionBase.property
  ] as PropertyMetaConfig<string, Record<string, unknown>, StoredText>;
  const data = () => ({ [extensionKey]: type });
  return {
    type,
    config: {
      ...text.config,
      name,
      // AFFiNE filters and groups by the text. That works without the plugin.
      propertyData: { ...text.config.propertyData, default: data },
      rawValue: {
        ...text.config.rawValue,
        fromString: ({ value }: { value: string }) => {
          const found = readText(spec, value.trim());
          // Text that means nothing leaves the cell as it is.
          return found === undefined
            ? undefined
            : { value: new Text(writeText(spec, found)) };
        },
      },
    },
    create: (name: string) => ({
      type: extensionBase.property,
      name,
      data: data(),
    }),
    renderer: {
      type,
      icon: icon(spec.icon),
      cellRenderer: { view: cellView(owner, spec) },
    },
  } as unknown as PropertyMetaConfig;
}

function viewMeta(owner: DatabaseOwner, spec: ViewSpec) {
  const table = databaseBlockViewMap[extensionBase.view];
  const { type, name } = spec;
  return {
    type,
    model: { ...table.model, defaultName: name },
    renderer: {
      icon: icon(spec.icon),
      pcLogic: () => pluginView(owner, spec),
    },
  } as unknown as ViewMeta;
}

function add<T>(list: { value: T[] }, item: T) {
  list.value = [...list.value, item];
  return () => {
    list.value = list.value.filter(other => other !== item);
  };
}

/** What a plugin adds to all databases of the app, until it stops. */
export const databaseExtensions = {
  addColumn: (owner: DatabaseOwner, spec: ColumnSpec) =>
    add(DatabaseBlockDataSource.extensionProperties, columnMeta(owner, spec)),
  addView: (owner: DatabaseOwner, spec: ViewSpec) =>
    add(DatabaseBlockDataSource.extensionViews, viewMeta(owner, spec)),
};
export type DatabaseExtensions = typeof databaseExtensions;
