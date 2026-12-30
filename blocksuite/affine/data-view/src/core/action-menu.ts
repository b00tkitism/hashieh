import {
  menu,
  popFilterableSimpleMenu,
  popupTargetFromElement,
} from '@blocksuite/affine-components/context-menu';
import { MoreHorizontalIcon } from '@blocksuite/icons/lit';
import { signal } from '@preact/signals-core';
import { html, nothing } from 'lit';

import type { SingleView } from './view-manager/index.js';

/** The cell under the pointer can be different from the first selected row. */
export type DataViewMenuTarget = {
  view: SingleView;
  rowId: string;
  columnId?: string;
  selectedRowIds: readonly string[];
  current(): boolean;
};

export type DataViewMenuAction = {
  group: string;
  name: string;
  select(): void;
};
type Provider = {
  label(view: SingleView, columnId: string): string | undefined;
  actions(target: DataViewMenuTarget): DataViewMenuAction[];
};
const providers = signal<readonly Provider[]>([]);

export function registerDataViewMenu(provider: Provider) {
  providers.value = [...providers.peek(), provider];
  return {
    refresh() {
      providers.value = [...providers.peek()];
    },
    dispose() {
      providers.value = providers.peek().filter(v => v !== provider);
    },
  };
}

export function dataViewMenuGroups(target: DataViewMenuTarget) {
  const groups = new Map<string, DataViewMenuAction[]>();
  for (const source of providers.peek()) {
    for (const action of source.actions(target)) {
      const group = groups.get(action.group) ?? [];
      group.push(action);
      groups.set(action.group, group);
    }
  }
  return [...groups].map(([name, group]) =>
    menu.group({
      name,
      items: group.map(({ name: text, select }) =>
        menu.action({
          name: text,
          select,
          label: () => html`<span
            role="menuitem"
            style="overflow-wrap:anywhere"
          >
            <bdi>${text}</bdi>
            <small
              style="display:block;color:var(--affine-text-secondary-color)"
              >${name}</small
            >
          </span>`,
        })
      ),
    })
  );
}

const stop = (event: Event) => event.stopPropagation();

/** A real button for touch, keyboard and read-only views. Keep the renderer
 * mounted and give it the remaining space. Never intercept a cell edit. */
export function dataViewMenuButton(
  view: SingleView,
  rowId: string,
  columnId: string,
  editing: boolean
) {
  if (editing) return nothing;
  let label: string | undefined;
  for (const provider of providers.value) {
    label = provider.label(view, columnId);
    if (label) break;
  }
  if (!label) return nothing;
  const open = (event: MouseEvent) => {
    stop(event);
    const anchor = event.currentTarget as HTMLButtonElement;
    const items = dataViewMenuGroups({
      view,
      rowId,
      columnId,
      selectedRowIds: [rowId],
      current: () =>
        anchor.isConnected &&
        anchor.dataset['actionRow'] === rowId &&
        anchor.dataset['actionColumn'] === columnId,
    });
    if (items.length)
      popFilterableSimpleMenu(popupTargetFromElement(anchor), items);
  };
  return html`<button
    type="button"
    class="data-view-more-actions"
    data-action-row=${rowId}
    data-action-column=${columnId}
    title=${label}
    aria-label=${label}
    aria-haspopup="menu"
    contenteditable="false"
    @pointerdown=${stop}
    @mousedown=${stop}
    @touchstart=${stop}
    @keydown=${stop}
    @click=${open}
  >
    ${MoreHorizontalIcon()}
  </button>`;
}
