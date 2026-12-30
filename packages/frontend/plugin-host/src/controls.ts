// The action controls of ctx.ui.controls: toolbars, menus, searchable lists
// and columns. menus.ts draws and updates their items.
import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import {
  type Action,
  checkIcon,
  consume,
  drawIcon,
  type Item,
  Items,
  keysOf,
  modified,
  paint,
  popupMenu,
  run,
  validate,
} from './menus';
import { randomId } from './random-id';
import { virtualLists } from './virtual-list';

/** Lists stay fast with any number of items: more are added on request. */
export const pageSize = 100;

/** A list has no submenus, so their items follow each other. */
function flatten(
  actions: Action[],
  path = ''
): { action: Action; shown: Action }[] {
  return actions.flatMap(action => {
    if (action.children) {
      return flatten(
        action.children,
        path ? `${path} › ${action.label}` : action.label
      );
    }
    const detail = [path, action.detail].filter(Boolean).join(' · ');
    const shown = {
      label: action.label,
      detail,
      icon: action.icon,
      kind: action.kind,
      shortcut: action.shortcut,
    };
    return [{ action, shown }];
  });
}

export function nativeControls(lifetime: Lifetime) {
  function prepare() {
    lifetime.assertActive();
    installControlStyle();
  }

  function toolbar(
    label: string,
    actions: Action[],
    options: { iconOnly?: boolean } = {}
  ) {
    prepare();
    validate(label, actions);
    const root = document.createElement('div');
    root.className = 'ext-toolbar';
    root.setAttribute('role', 'toolbar');
    root.setAttribute('aria-label', label);
    // The menu of the item that was used last. Only one can be open.
    let dropdown:
      | { item: Item; menu: ReturnType<typeof popupMenu> }
      | undefined;
    function drop(item: Item, focus: number) {
      if (dropdown?.item !== item) {
        dropdown?.menu.close(false);
        dropdown = {
          item,
          menu: popupMenu(lifetime, item.el, () => ({
            label: item.action.label,
            actions: item.action.children ?? [],
          })),
        };
      }
      dropdown.menu.show(focus);
    }
    const items = new Items(root, false, !!options.iconOnly, item => {
      if (!item.action.children) {
        run(lifetime, item.action);
      } else if (dropdown?.item === item && dropdown.menu.isOpen) {
        dropdown.menu.close(true);
      } else {
        drop(item, 0);
      }
    });
    items.set(actions);
    root.onkeydown = event => {
      const buttons = items.enabled;
      if (modified(event) || !buttons.length) {
        return;
      }
      const index = buttons.indexOf(
        document.activeElement as HTMLButtonElement
      );
      const rtl = getComputedStyle(root).direction === 'rtl';
      let next;
      switch (event.key) {
        case 'Home':
          next = 0;
          break;
        case 'End':
          next = buttons.length - 1;
          break;
        case rtl ? 'ArrowLeft' : 'ArrowRight':
          next = (index + 1) % buttons.length;
          break;
        case rtl ? 'ArrowRight' : 'ArrowLeft':
          next = (index + buttons.length - 1) % buttons.length;
          break;
        case 'ArrowDown':
        case 'ArrowUp': {
          const item = items.items.find(({ el }) => el === buttons[index]);
          if (item?.action.children) {
            consume(event);
            drop(item, event.key === 'ArrowUp' ? -1 : 0);
          }
          return;
        }
        default:
          return;
      }
      consume(event);
      buttons[next].focus();
    };
    return Object.assign(root, {
      update(actions: Action[], title = root.getAttribute('aria-label') ?? '') {
        if (lifetime.disposed) {
          return;
        }
        validate(title, actions);
        root.setAttribute('aria-label', title);
        items.set(actions);
        const open = dropdown?.item;
        if (open && items.items.includes(open) && open.action.children) {
          dropdown?.menu.refresh();
        } else {
          dropdown?.menu.close(false);
          dropdown = undefined;
        }
      },
    });
  }

  function menu(
    label: string,
    actions: Action[],
    options: { icon?: string; iconOnly?: boolean } = {}
  ) {
    prepare();
    validate(label, actions);
    checkIcon(options.icon);
    let content = { label, actions };
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'ext-menu-trigger';
    trigger.setAttribute('aria-haspopup', 'menu');
    trigger.setAttribute('aria-expanded', 'false');
    function caption() {
      const { label } = content;
      const text = document.createElement('bdi');
      text.textContent = label;
      trigger.replaceChildren(text);
      if (options.icon) {
        trigger.prepend(drawIcon(options.icon));
        if (options.iconOnly) {
          trigger.classList.add('ext-icon-only');
          trigger.setAttribute('aria-label', label);
          trigger.title = label;
        }
      }
      trigger.disabled = content.actions.every(action => action.disabled);
    }
    caption();
    const popup = popupMenu(lifetime, trigger, () => content);
    trigger.onclick = () => (popup.isOpen ? popup.close(true) : popup.show());
    trigger.onkeydown = event => {
      if (!event.isComposing && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        consume(event);
        popup.show(event.key === 'ArrowUp' ? -1 : 0);
      }
    };
    return Object.assign(trigger, {
      update(actions: Action[], label = content.label) {
        if (lifetime.disposed) {
          return;
        }
        validate(label, actions);
        content = { label, actions };
        caption();
        popup.refresh();
      },
    });
  }

  function searchableList(label: string, actions: Action[], empty: string) {
    prepare();
    validate(label, actions);
    const root = document.createElement('div');
    root.className = 'ext-picker';
    const input = document.createElement('input');
    input.className = 'ext-field';
    input.dir = 'auto';
    input.autocomplete = 'off';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    const list = document.createElement('div');
    list.id = 'list-' + randomId();
    list.setAttribute('role', 'listbox');
    input.setAttribute('aria-controls', list.id);
    const status = document.createElement('div');
    status.setAttribute('role', 'status');
    const note = document.createElement('span');
    status.append(note);
    let speaking: ReturnType<typeof setTimeout> | undefined;
    root.append(input, list, status);
    let entries = flatten(actions);
    let matches = entries;
    let options: { key: string; el: HTMLElement }[] = [];
    let keys: string[] = [];
    let active = -1;
    function rename(title: string) {
      label = title;
      input.placeholder = title;
      input.setAttribute('aria-label', title);
      list.setAttribute('aria-label', title);
    }
    function select(index: number) {
      options[active]?.el.setAttribute('aria-selected', 'false');
      active = index;
      const item = options[active]?.el;
      if (item) {
        item.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', item.id);
        if (document.activeElement === input) {
          item.scrollIntoView?.({ block: 'nearest' });
        }
      } else {
        input.removeAttribute('aria-activedescendant');
      }
    }
    /**
     * Show the text at once, and to screen readers a little later. Chromium
     * tells them of no new text in the frame in which the focus moves from an
     * option back to the field.
     */
    function tell(text: string) {
      if (note.textContent === text) {
        return;
      }
      note.textContent = text;
      clearTimeout(speaking);
      if (root.isConnected) {
        note.setAttribute('aria-hidden', 'true');
        speaking = setTimeout(() => note.removeAttribute('aria-hidden'), 200);
      } else {
        note.removeAttribute('aria-hidden');
      }
    }
    /** Show what matches, at least as many rows as before. */
    function render(count = pageSize) {
      const query = input.value.trim().toLocaleLowerCase();
      matches = entries.filter(({ shown }) =>
        `${shown.label} ${shown.detail}`.toLocaleLowerCase().includes(query)
      );
      keys = keysOf(matches.map(({ shown }) => shown));
      list.replaceChildren();
      options = [];
      active = -1;
      while (list.childElementCount < Math.min(count, matches.length)) {
        addPage();
      }
      tellCount();
      select(options.length ? 0 : -1);
    }
    // Render a page at a time. Reaching its end adds the next one.
    function more() {
      addPage();
      tellCount();
    }
    function addPage() {
      const from = list.childElementCount;
      for (const [offset, { action, shown }] of matches
        .slice(from, from + pageSize)
        .entries()) {
        const item = document.createElement('div');
        item.setAttribute('role', 'option');
        item.id = `${list.id}-${from + offset}`;
        paint(item, shown);
        if (action.checked !== undefined) {
          item.setAttribute('aria-checked', String(!!action.checked));
          list.classList.add('ext-checkable');
        }
        // Lines between groups mean nothing among search results.
        item.classList.toggle(
          'ext-separated',
          !!action.separatorBefore && !input.value && from + offset > 0
        );
        if (action.disabled) {
          item.setAttribute('aria-disabled', 'true');
        } else {
          const index =
            options.push({ key: keys[from + offset], el: item }) - 1;
          item.onclick = () => {
            input.focus();
            select(index);
            run(lifetime, action);
          };
        }
        list.append(item);
      }
    }
    function tellCount() {
      list.hidden = !list.childElementCount;
      input.setAttribute('aria-expanded', String(!list.hidden));
      const shown = list.childElementCount;
      tell(
        list.hidden
          ? empty
          : shown < matches.length
            ? `${shown.toLocaleString()} / ${matches.length.toLocaleString()}`
            : ''
      );
    }
    list.onscroll = () => {
      if (
        list.childElementCount < matches.length &&
        list.scrollTop + list.clientHeight * 2 > list.scrollHeight
      ) {
        more();
      }
    };
    input.oninput = () => render();
    input.onkeydown = event => {
      if (modified(event)) {
        return;
      }
      if (event.key === 'Escape' && input.value) {
        consume(event);
        input.value = '';
        render();
      } else if (event.key === 'Enter') {
        consume(event);
        if (!event.repeat) {
          options[active]?.el.click();
        }
      } else if (
        options.length &&
        ['ArrowDown', 'ArrowUp'].includes(event.key)
      ) {
        consume(event);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        while (
          delta > 0 &&
          active === options.length - 1 &&
          list.childElementCount < matches.length
        ) {
          more();
        }
        select((active + delta + options.length) % options.length);
      }
    };
    rename(label);
    render();
    return Object.assign(root, {
      update(actions: Action[], title = label) {
        if (lifetime.disposed) {
          return;
        }
        validate(title, actions);
        const chosen = options[active]?.key;
        const { scrollTop } = list;
        entries = flatten(actions);
        rename(title);
        list.classList.remove('ext-checkable');
        render(list.childElementCount);
        const index = options.findIndex(option => option.key === chosen);
        if (index >= 0) {
          select(index);
        }
        list.scrollTop = scrollTop;
      },
    });
  }

  return {
    toolbar,
    menu,
    layout(children: HTMLElement[], options: { minColumnWidth?: number } = {}) {
      prepare();
      const width = options.minColumnWidth ?? 240;
      if (!Number.isFinite(width) || width <= 0) {
        throw new PluginError('invalid', 'Invalid column width');
      }
      const root = document.createElement('div');
      root.className = 'ext-layout';
      root.style.setProperty('--ext-column', `${width}px`);
      root.append(...children);
      return root;
    },
    searchableList,
    virtualList: virtualLists(lifetime),
    footer(children: HTMLElement[]) {
      prepare();
      const root = document.createElement('div');
      root.className = 'ext-footer';
      root.append(...children);
      return root;
    },
  };
}
