// The items of ctx.ui.controls menus, toolbars and lists, and the menus that
// open from them. Items are updated in place, so the focus stays where it is.
import { PluginError } from './errors';
import { giveFocusBack, rememberItem } from './give-focus';
import { isApple, shortcutLabel, split, systemKeybinding } from './keybindings';
import { type Disposable, invoke, type Lifetime } from './lifetime';
import { randomId } from './random-id';

export type Action = {
  label: string;
  detail?: string;
  disabled?: boolean;
  icon?: string;
  checked?: boolean;
  radio?: boolean;
  kind?: 'default' | 'danger';
  shortcut?: string;
  separatorBefore?: boolean;
  children?: Action[];
  onClick?(): unknown;
};

/** The `d` of an SVG path, as in the manifest. */
const iconPath = /^[Mm][MmLlHhVvCcSsQqTtAaZz\d.,\s+-]{0,2047}$/;
const depth = 4;

export function checkIcon(icon: unknown) {
  if (
    icon !== undefined &&
    !(typeof icon === 'string' && iconPath.test(icon))
  ) {
    throw new PluginError('invalid', 'An icon is the path of an SVG drawing');
  }
}

export function drawIcon(path: string) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'ext-icon');
  svg.setAttribute('aria-hidden', 'true');
  const line = document.createElementNS(namespace, 'path');
  line.setAttribute('d', path);
  svg.append(line);
  return svg;
}

export function validate(label: string, actions: Action[], level = 1) {
  if (
    typeof label !== 'string' ||
    !label.trim() ||
    !Array.isArray(actions) ||
    actions.some(
      action =>
        typeof action?.label !== 'string' ||
        !action.label.trim() ||
        (action.children
          ? !Array.isArray(action.children) || level >= depth
          : typeof action.onClick !== 'function')
    )
  ) {
    throw new PluginError(
      'invalid',
      'Controls require an accessible label and an action'
    );
  }
  for (const action of actions) {
    checkIcon(action.icon);
    if (action.children) {
      validate(action.label, action.children, level + 1);
    }
  }
}

export function run(lifetime: Lifetime, action: Action) {
  if (!lifetime.disposed && !action.disabled) {
    invoke(() => action.onClick?.(), 'Control action failed');
  }
}

/** Names that stay the same when the list changes around them. */
export function keysOf(actions: { label: string }[]) {
  const counts = new Map<string, number>();
  return actions.map(({ label }) => {
    const count = counts.get(label) ?? 0;
    counts.set(label, count + 1);
    return `${count}:${label}`;
  });
}

function ariaShortcut(shortcut: string) {
  const [first] = split(systemKeybinding(shortcut));
  return first
    ? [
        ...first.held.map(name =>
          name === '$mod' ? (isApple() ? 'Meta' : 'Control') : name
        ),
        first.key.replace(/^(?:Key|Digit)(?=.$)/, ''),
      ].join('+')
    : '';
}

/** What an item shows: its icon, label, detail and shortcut. */
export function paint(item: HTMLElement, action: Action, iconOnly = false) {
  const label = document.createElement('bdi');
  label.className = 'ext-text';
  label.textContent = action.label;
  const parts: Node[] = [label];
  if (action.icon) {
    parts.unshift(drawIcon(action.icon));
  }
  if (action.detail) {
    const detail = document.createElement('small');
    detail.dir = 'auto';
    detail.textContent = action.detail;
    parts.push(detail);
  }
  if (action.shortcut) {
    const keys = document.createElement('kbd');
    // The attribute tells a screen reader.
    keys.setAttribute('aria-hidden', 'true');
    keys.dir = 'ltr';
    keys.textContent = shortcutLabel(action.shortcut);
    parts.push(keys);
    item.setAttribute('aria-keyshortcuts', ariaShortcut(action.shortcut));
  } else {
    item.removeAttribute('aria-keyshortcuts');
  }
  item.replaceChildren(...parts);
  item.classList.toggle('ext-danger', action.kind === 'danger');
  const bare = iconOnly && !!action.icon;
  item.classList.toggle('ext-icon-only', bare);
  if (bare) {
    item.setAttribute('aria-label', action.label);
    item.title = action.detail
      ? `${action.label} · ${action.detail}`
      : action.label;
  } else {
    item.removeAttribute('aria-label');
    item.removeAttribute('title');
  }
}

/**
 * Put these nodes into the element without moving the one that has the focus,
 * which would take the focus away.
 */
export function arrange(root: Element, nodes: Node[]) {
  // The list of child nodes changes as they are removed.
  for (const child of Array.from(root.childNodes)) {
    if (!nodes.includes(child)) {
      child.remove();
    }
  }
  const at = nodes.indexOf(document.activeElement as Node);
  if (at < 0 || nodes[at].parentNode !== root) {
    root.append(...nodes);
    return;
  }
  for (const node of nodes.slice(0, at)) {
    (nodes[at] as ChildNode).before(node);
  }
  root.append(...nodes.slice(at + 1));
}

export type Item = { key: string; action: Action; el: HTMLButtonElement };

/** The buttons of a menu or a toolbar. */
export class Items {
  items: Item[] = [];

  constructor(
    readonly root: HTMLElement,
    private readonly menu: boolean,
    private readonly iconOnly: boolean,
    private readonly choose: (item: Item, event: MouseEvent) => void
  ) {}

  get enabled() {
    return this.items.map(item => item.el).filter(el => !el.disabled);
  }

  /** Only one item of a menu or toolbar is in the order of the Tab key. */
  rove(active = this.enabled.find(el => el.tabIndex === 0) ?? this.enabled[0]) {
    for (const el of this.enabled) {
      el.tabIndex = el === active ? 0 : -1;
    }
  }

  set(actions: Action[]) {
    const old = new Map(this.items.map(item => [item.key, item]));
    const focused = this.items.findIndex(
      item => item.el === document.activeElement
    );
    const nodes: Node[] = [];
    const keys = keysOf(actions);
    this.items = actions.map((action, index) => {
      let item = old.get(keys[index]);
      if (!item) {
        const el = document.createElement('button');
        el.type = 'button';
        item = { key: keys[index], action, el };
        const made = item;
        el.onclick = event => this.choose(made, event);
        el.onfocus = () => this.rove(el);
      }
      item.action = action;
      const { el } = item;
      paint(el, action, this.iconOnly);
      el.disabled = !!action.disabled;
      const checkable = action.checked !== undefined;
      if (this.menu) {
        el.setAttribute(
          'role',
          !checkable
            ? 'menuitem'
            : action.radio
              ? 'menuitemradio'
              : 'menuitemcheckbox'
        );
      }
      const state = this.menu ? 'aria-checked' : 'aria-pressed';
      if (checkable) {
        el.setAttribute(state, String(!!action.checked));
      } else {
        el.removeAttribute(state);
      }
      if (action.children) {
        el.setAttribute('aria-haspopup', 'menu');
        if (!el.hasAttribute('aria-expanded')) {
          el.setAttribute('aria-expanded', 'false');
        }
      } else {
        el.removeAttribute('aria-haspopup');
        el.removeAttribute('aria-expanded');
      }
      if (action.separatorBefore && index) {
        const line = document.createElement('div');
        line.setAttribute('role', 'separator');
        line.setAttribute(
          'aria-orientation',
          this.menu ? 'horizontal' : 'vertical'
        );
        nodes.push(line);
      }
      nodes.push(el);
      return item;
    });
    this.root.classList.toggle(
      'ext-checkable',
      this.menu && actions.some(action => action.checked !== undefined)
    );
    arrange(this.root, nodes);
    this.rove();
    if (focused >= 0) {
      const now = this.items[Math.min(focused, this.items.length - 1)]?.el;
      const still = this.items.some(
        item => item.el === document.activeElement && !item.el.disabled
      );
      if (!still) {
        // The next one that can take it, or else the one before.
        const after = this.items.slice(focused).find(item => !item.el.disabled);
        (now && !now.disabled
          ? now
          : (after?.el ?? this.enabled.at(-1))
        )?.focus();
      }
    }
  }
}

export function consume(event: KeyboardEvent) {
  event.preventDefault();
  event.stopPropagation();
}

export const modified = (event: KeyboardEvent) =>
  event.isComposing ||
  (event.repeat && event.key === 'Escape') ||
  event.altKey ||
  event.ctrlKey ||
  event.metaKey;

type Level = { list: Items; from?: Item };

/**
 * A menu below its anchor, with the menus of its items beside them. It lives
 * only while it is open.
 */
export function popupMenu(
  lifetime: Lifetime,
  anchor: HTMLElement,
  content: () => { label: string; actions: Action[] }
) {
  const levels: Level[] = [];
  let open: Disposable | undefined;
  let isSameItem = () => true;
  let leaving: ReturnType<typeof setTimeout> | undefined;
  const stay = () => clearTimeout(leaving);

  function close(restore: boolean) {
    if (open) {
      open.dispose();
      if (restore && anchor.isConnected && isSameItem()) {
        giveFocusBack(anchor);
      }
    }
  }
  /** Close the menus below this level. */
  function cut(level: number) {
    stay();
    while (levels.length > level + 1) {
      const { list, from } = levels.pop() as Level;
      from?.el.setAttribute('aria-expanded', 'false');
      from?.el.removeAttribute('aria-controls');
      list.root.remove();
    }
  }
  function place(index: number) {
    const { list, from } = levels[index];
    const at = (from?.el ?? anchor).getBoundingClientRect();
    const size = list.root.getBoundingClientRect();
    const rtl = getComputedStyle(anchor).direction === 'rtl';
    let left: number;
    let top: number;
    if (from) {
      // Beside the item, on the other side if there is no room.
      const after = rtl ? at.left - size.width : at.right;
      const before = rtl ? at.right : at.left - size.width;
      left =
        after < 8 || after + size.width > window.innerWidth - 8
          ? before
          : after;
      top = at.top - 5;
    } else {
      left = rtl ? at.right - size.width : at.left;
      top =
        at.bottom + size.height + 12 > window.innerHeight
          ? at.top - size.height - 4
          : at.bottom + 4;
    }
    list.root.style.left = `${Math.max(8, Math.min(left, window.innerWidth - size.width - 8))}px`;
    list.root.style.top = `${Math.max(8, Math.min(top, window.innerHeight - size.height - 8))}px`;
  }
  function add(label: string, actions: Action[], from?: Item) {
    const root = document.createElement('div');
    root.className = 'ext-menu';
    root.id = 'menu-' + randomId();
    root.setAttribute('role', 'menu');
    root.setAttribute('aria-label', label);
    // It is added to the page, which may read the other way than its anchor.
    root.dir = getComputedStyle(anchor).direction === 'rtl' ? 'rtl' : 'ltr';
    const list = new Items(root, true, false, (item, event) => {
      const level = levels.findIndex(entry => entry.list === list);
      if (item.action.children) {
        // A click without a pointer comes from the keyboard.
        sub(level, item, event.detail ? undefined : 0);
      } else {
        close(true);
        run(lifetime, item.action);
      }
    });
    levels.push({ list, from });
    list.set(actions);
    root.onkeydown = event => keys(list, event);
    // Moving the mouse to an item opens its menu and closes the others.
    root.onpointerover = event => {
      const level = levels.findIndex(entry => entry.list === list);
      if (event.pointerType !== 'mouse' || level < 0) {
        return;
      }
      stay();
      const item = list.items.find(({ el }) =>
        el.contains(event.target as Node)
      );
      if (!item || item.el.disabled) {
        return;
      }
      if (item.action.children) {
        item.el.focus();
        sub(level, item);
      } else if (levels.length > level + 1) {
        // Not at once, so that the mouse can cross other items on its way.
        leaving = setTimeout(() => cut(level), 250);
      }
    };
    (anchor.closest('dialog') ?? document.body).append(root);
    if (typeof root.showPopover === 'function') {
      root.popover = 'manual';
      root.showPopover();
    }
    place(levels.length - 1);
    return list;
  }
  /** Open the menu of an item, and focus one of its items if asked to. */
  function sub(level: number, item: Item, focus?: number) {
    let next = levels[level + 1];
    if (next?.from !== item) {
      cut(level);
      const list = add(item.action.label, item.action.children ?? [], item);
      item.el.setAttribute('aria-expanded', 'true');
      item.el.setAttribute('aria-controls', list.root.id);
      next = levels[level + 1];
    }
    if (focus !== undefined) {
      next.list.enabled.at(focus)?.focus();
    }
  }
  function keys(current: Items, event: KeyboardEvent) {
    const level = levels.findIndex(entry => entry.list === current);
    if (level < 0 || modified(event)) {
      return;
    }
    const buttons = current.enabled;
    const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const item = current.items.find(({ el }) => el === buttons[index]);
    const rtl = current.root.dir === 'rtl';
    const inward = rtl ? 'ArrowLeft' : 'ArrowRight';
    const outward = rtl ? 'ArrowRight' : 'ArrowLeft';
    let next: number | undefined;
    switch (event.key) {
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = buttons.length - 1;
        break;
      case 'ArrowDown':
        next = (index + 1) % buttons.length;
        break;
      case 'ArrowUp':
        next = (index + buttons.length - 1) % buttons.length;
        break;
      case inward:
        if (item?.action.children) {
          consume(event);
          sub(level, item, 0);
        }
        return;
      case outward:
      case 'Escape':
        if (level) {
          consume(event);
          const { from } = levels[level];
          cut(level - 1);
          from?.el.focus();
        } else if (event.key === 'Escape') {
          consume(event);
          close(true);
        }
        return;
      case 'Tab':
        close(true);
        return;
      default: {
        if (event.key.length !== 1 || event.key === ' ') {
          return;
        }
        // Go to the next item that starts with this letter.
        const letter = event.key.toLocaleLowerCase();
        const rotated = [
          ...buttons.slice(index + 1),
          ...buttons.slice(0, index + 1),
        ];
        next = buttons.indexOf(
          rotated.find(el =>
            el
              .querySelector('.ext-text')
              ?.textContent?.toLocaleLowerCase()
              .startsWith(letter)
          ) as HTMLButtonElement
        );
        if (next < 0) {
          return;
        }
      }
    }
    consume(event);
    stay();
    buttons[next]?.focus();
    cut(level);
  }

  function show(focus = 0) {
    const { label, actions } = content();
    if (
      open ||
      lifetime.disposed ||
      !anchor.isConnected ||
      actions.every(action => action.disabled)
    ) {
      return;
    }
    const reposition = () => {
      if (!anchor.isConnected) {
        close(false);
        return;
      }
      levels.forEach((_, index) => place(index));
    };
    const outside = (event: Event) => {
      const path = event.composedPath();
      if (
        !path.includes(anchor) &&
        !levels.some(({ list }) => path.includes(list.root))
      ) {
        close(false);
      }
    };
    const owner = anchor.closest('dialog');
    const dismiss = () => close(false);
    const observer = new MutationObserver(() => {
      if (!anchor.isConnected || !levels[0]?.list.root.isConnected) {
        dismiss();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
    owner?.addEventListener('close', dismiss);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('resize', reposition);
    document.addEventListener('scroll', reposition, true);
    isSameItem = rememberItem(anchor);
    open = lifetime.add(() => {
      open = undefined;
      observer.disconnect();
      owner?.removeEventListener('close', dismiss);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('scroll', reposition, true);
      cut(0);
      levels.pop()?.list.root.remove();
      anchor.setAttribute('aria-expanded', 'false');
      anchor.removeAttribute('aria-controls');
    }, 'menu');
    const list = add(label, actions);
    anchor.setAttribute('aria-expanded', 'true');
    anchor.setAttribute('aria-controls', list.root.id);
    list.enabled.at(focus)?.focus();
  }

  /** Show the actions of now in the menus that are open. */
  function refresh() {
    if (!open) {
      return;
    }
    const { label, actions } = content();
    if (actions.every(action => action.disabled)) {
      const inside = levels.some(({ list }) =>
        list.root.contains(document.activeElement)
      );
      close(inside);
      return;
    }
    levels[0].list.root.setAttribute('aria-label', label);
    levels[0].list.set(actions);
    for (let level = 1; level < levels.length; level++) {
      const { list, from } = levels[level];
      const parent = levels[level - 1].list.items.find(item => item === from);
      if (!parent?.action.children || parent.el.disabled) {
        const inside = levels
          .slice(level)
          .some(entry => entry.list.root.contains(document.activeElement));
        cut(level - 1);
        if (inside) {
          (parent?.el.disabled === false
            ? parent.el
            : levels[level - 1].list.enabled[0]
          )?.focus();
        }
        break;
      }
      list.root.setAttribute('aria-label', parent.action.label);
      list.set(parent.action.children);
    }
    levels.forEach((_, index) => place(index));
  }

  return {
    get isOpen() {
      return !!open;
    },
    show,
    close,
    refresh,
  };
}
