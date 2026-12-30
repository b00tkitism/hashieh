// ctx.ui.sortable: move items of a list, or between lists, with a mouse, a
// finger or the keyboard. The host never moves the plugin's elements. It shows
// where an item would go and tells the plugin, which changes its data and draws.
import { I18n } from '@affine/i18n';

import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import { focusArrived, isGivingFocus, itemFinders } from './give-focus';
import { type Disposable, invoke, type Lifetime } from './lifetime';
import { randomId } from './random-id';

export type SortableOptions = {
  items: string;
  id?: string;
  group?: string;
  handle?: string;
  orientation?: 'vertical' | 'horizontal';
  label?(item: HTMLElement): string;
  onMove(id: string, to: { container: string; before?: string }): unknown;
};

type List = {
  container: HTMLElement;
  options: SortableOptions;
  id: string;
  /** What the host has added to elements, to take away again. */
  marked: Map<HTMLElement, string[]>;
};
/** Where the item would go: before another item, or at the end. */
type Place = { list: List; before?: string };

const own =
  'a[href],button,input,select,textarea,summary,audio,video,[tabindex]';
const interactive =
  'a[href],button,input,select,textarea,label,summary,audio,video,[contenteditable]:not([contenteditable="false"]),[data-no-drag]';
/** What opens over the page and gives the focus back when it closes. */
const dialog =
  'dialog,[role="dialog"],[role="alertdialog"],[role="menu"],[popover]';
/** How far a mouse moves before it drags, and a finger before it scrolls. */
const slack = 4;
const scrollSlack = 8;
const hold = 300;
/** How long the focus waits for a moved item, once onMove is done and at most. */
const late = 2000;
const longest = 60_000;
/** How soon a list may be registered again and still be the same one. */
const again = 50;

const idOf = (item: Element) =>
  (item as HTMLElement).dataset.sortId || item.id || '';

/** What is around a node, also from inside a shadow root. */
const around = (node: Node): Node | null =>
  node.parentNode ?? (node as ShadowRoot).host ?? null;
function holds(outer: Node, inner: Node) {
  for (let at: Node | null = inner; at; at = around(at)) {
    if (at === outer) {
      return true;
    }
  }
  return false;
}
const hasFocus = (element: Element) =>
  (element.getRootNode() as Document | ShadowRoot).activeElement === element;
/** Whether the page has the focus, which no element has then. */
const isFree = () =>
  !document.activeElement || document.activeElement === document.body;

/** The last move, until the plugin has drawn it or its time is over. */
type Moved = {
  id: string;
  to: Element;
  before?: string;
  /** What was open already, and so does not ask about the move. */
  open: Set<Element>;
  ends: number;
  timer: ReturnType<typeof setInterval>;
};
/**
 * The item that the user is on. The browser only knows its element, which may
 * show another item after a redraw, or be gone.
 */
type Spot = {
  id: string;
  container: Element;
  item: HTMLElement;
  /** What has the focus: the item, its handle, or else something in it. */
  element: HTMLElement;
  part?: 'item' | 'handle';
  /** A dialog has the focus, and may give it back to the element. */
  away?: boolean;
  /** The element was taken out of the page while it had the focus. */
  lost?: boolean;
};

type Words =
  | 'roledescription'
  | 'instructions'
  | 'lifted'
  | 'moved'
  | 'moved-list'
  | 'dropped'
  | 'cancelled';
const words = (key: Words, values?: Record<string, string>) =>
  (I18n[`com.affine.plugins.sort.${key}`] as (v?: object) => string)(values);

export function sortables(lifetime: Lifetime) {
  const lists = new Map<Element, List>();
  /** The item that the keyboard has picked up, and where it would go. */
  let lifted: { id: string; name: string; from: List; to: Place } | undefined;
  /** A press that may become a drag, or a drag. */
  let drag: Drag | undefined;
  let spot: Spot | undefined;
  let moved: Moved | undefined;
  /** The item under a press, until the browser has moved the focus. */
  let press: { id: string; item: HTMLElement } | undefined;
  /** Whether the last press was in a dialog that is about the spot. */
  let aside = false;
  /** Tab takes the user to an item as it is now. */
  let tab = false;
  /** What a list that is gone leaves for one that takes its place at once. */
  let parked: { handle: HTMLElement; added: string[]; from: List } | undefined;
  /** What is needed while there are lists. A plugin can also run without a page. */
  let page: AbortController | undefined;
  let observer: MutationObserver | undefined;
  /** How often the focus was brought back since the page last had a turn. */
  let returns = 0;
  /** The element whose blur() and focus() are heard. */
  let watched: { element: HTMLElement; own: object } | undefined;
  let help: HTMLElement | undefined;
  let live: HTMLElement | undefined;

  /** The list that an element is an item of: the closest one around it. */
  function listOf(element: Element) {
    for (let at = element.parentElement; at; at = at.parentElement) {
      const list = lists.get(at);
      if (list) {
        return list;
      }
    }
    return undefined;
  }
  function itemsOf(list: List) {
    return [
      ...list.container.querySelectorAll<HTMLElement>(list.options.items),
    ].filter(item => idOf(item) && listOf(item) === list);
  }
  const isItem = (list: List, element: Element) =>
    !!idOf(element) &&
    element.matches(list.options.items) &&
    listOf(element) === list;
  /** The item that something is in, or is. */
  function itemAt(element: Node) {
    for (let at: Node | null = element; at; at = around(at)) {
      const list = at instanceof HTMLElement && listOf(at);
      if (list && isItem(list, at as HTMLElement)) {
        return { list, item: at as HTMLElement };
      }
    }
    return undefined;
  }
  const itemOf = (list: List, id: string) =>
    itemsOf(list).find(item => idOf(item) === id);
  const handleOf = (list: List, item: HTMLElement) =>
    list.options.handle
      ? item.querySelector<HTMLElement>(list.options.handle)
      : item;
  /** The lists that exchange items with this one, as the page has them. */
  function group(list: List) {
    const { group } = list.options;
    if (!group) {
      return [list];
    }
    return [...lists.values()]
      .filter(
        other => other.options.group === group && other.container.isConnected
      )
      .sort((a, b) =>
        a.container.compareDocumentPosition(b.container) &
        Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1
      );
  }
  /** Where an item can go. Not into a list that it holds itself. */
  function targets(from: List, id: string) {
    const item = itemOf(from, id);
    return group(from).filter(list => !item?.contains(list.container));
  }
  const rtl = (list: List) =>
    getComputedStyle(list.container).direction === 'rtl';
  const horizontal = (list: List) => list.options.orientation === 'horizontal';

  function nameOf(list: List, item: HTMLElement) {
    let name: unknown;
    const { label } = list.options;
    if (label) {
      invoke(() => (name = label(item)), 'Item label failed');
    }
    return (
      (typeof name === 'string' && name) ||
      item.getAttribute('aria-label') ||
      (item.textContent ?? '').replaceAll(/\s+/g, ' ').trim().slice(0, 80)
    );
  }

  /** Add an element for screen readers where a modal panel cannot hide it. */
  function beside(list: List, element: HTMLElement | undefined, live: boolean) {
    const parent = list.container.closest('dialog') ?? document.body;
    if (element?.parentNode === parent) {
      return element;
    }
    element?.remove();
    const made = document.createElement('div');
    made.className = 'ext-unseen';
    if (live) {
      made.setAttribute('role', 'status');
      made.setAttribute('aria-live', 'assertive');
    } else {
      made.id = 'sort-help-' + randomId();
      made.textContent = words('instructions');
    }
    parent.append(made);
    return made;
  }
  function announce(list: List, text: string) {
    live = beside(list, live, true);
    live.textContent = text;
  }
  function announcePlace(name: string, from: List, { list, before }: Place) {
    const others = itemsOf(list).filter(item => idOf(item) !== lifted?.id);
    const index = before
      ? others.findIndex(item => idOf(item) === before)
      : others.length;
    const values = {
      name,
      position: String(index + 1),
      total: String(others.length + 1),
    };
    const title = list.container.getAttribute('aria-label') || list.id;
    announce(
      from,
      list === from
        ? words('moved', values)
        : words('moved-list', { ...values, list: title })
    );
  }

  /** Add the instructions to what describes the element, or take them away. */
  function describe(element: HTMLElement, id?: string) {
    const ids = (element.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter(other => other && !other.startsWith('sort-help-'));
    if (id) {
      ids.push(id);
    }
    if (ids.length) {
      element.setAttribute('aria-describedby', ids.join(' '));
    } else {
      element.removeAttribute('aria-describedby');
    }
  }

  /** Make the handles of the items reachable and say what they are. */
  function mark(list: List) {
    for (const item of itemsOf(list)) {
      const handle = handleOf(list, item);
      if (!handle || list.marked.has(handle)) {
        continue;
      }
      const added = ['data-ext-sort'];
      handle.dataset.extSort = list.options.handle ? 'handle' : 'item';
      const set = (name: string, value: string) => {
        if (!handle.hasAttribute(name)) {
          handle.setAttribute(name, value);
          added.push(name);
        }
      };
      if (!handle.matches(own)) {
        set('tabindex', '0');
      }
      // A role description needs a role, which a plain element does not have.
      if (handle.tagName === 'DIV' || handle.tagName === 'SPAN') {
        set('role', 'group');
      }
      set('aria-roledescription', words('roledescription'));
      list.marked.set(handle, added);
    }
    for (const handle of list.marked.keys()) {
      if (!handle.isConnected) {
        list.marked.delete(handle);
      }
    }
  }

  function clearPlaces() {
    for (const list of lists.values()) {
      delete list.container.dataset.extDrop;
      for (const item of itemsOf(list)) {
        delete item.dataset.extDrop;
      }
    }
  }
  function showPlace(id: string, place: Place | undefined) {
    clearPlaces();
    if (!place) {
      return;
    }
    const { list, before } = place;
    const items = itemsOf(list).filter(item => idOf(item) !== id);
    const at = before ? items.find(item => idOf(item) === before) : undefined;
    const element = at ?? items.at(-1) ?? list.container;
    element.dataset.extDrop = at ? 'before' : items.length ? 'after' : 'empty';
    element.dataset.extAxis = horizontal(list) ? 'x' : 'y';
  }

  /** The ID of the item after this one in its list. */
  function after(list: List, id: string) {
    const items = itemsOf(list);
    const index = items.findIndex(item => idOf(item) === id);
    const next = items[index + 1];
    return next && idOf(next);
  }

  /** Set where the user is. */
  function go(next?: Spot) {
    const last = spot;
    spot = next;
    if (last?.element !== next?.element) {
      last && unwatch(last.element);
      next && watch(next.element);
    }
    if (lifted && (next?.id !== lifted.id || next.away)) {
      cancel();
    }
  }
  /**
   * Hear from the element what the browser does not tell: that the plugin takes
   * the focus away before it draws, or wants the item that the element now has.
   */
  function watch(element: HTMLElement) {
    if (Object.hasOwn(element, 'blur') || Object.hasOwn(element, 'focus')) {
      return;
    }
    const { blur, focus } = element;
    const own = {
      blur() {
        go();
        blur.call(element);
      },
      focus(options?: FocusOptions) {
        const item = itemAt(element)?.item;
        if (
          spot &&
          item &&
          !isGivingFocus() &&
          (item !== spot.item || (hasFocus(element) && idOf(item) !== spot.id))
        ) {
          go(spotOf(element));
        }
        focus.call(element, options);
      },
    };
    for (const [name, value] of Object.entries(own)) {
      // An element can refuse this, and then goes without it.
      Reflect.defineProperty(element, name, {
        value,
        configurable: true,
        writable: true,
      });
    }
    watched = { element, own };
  }
  function unwatch(element: HTMLElement) {
    if (watched?.element !== element) {
      return;
    }
    for (const [name, value] of Object.entries(watched.own)) {
      // The plugin may have set its own since.
      if (Reflect.get(element, name) === value) {
        Reflect.deleteProperty(element, name);
      }
    }
    watched = undefined;
  }
  function spotOf(element: HTMLElement): Spot | undefined {
    const at = itemAt(element);
    return (
      at && {
        id: idOf(at.item),
        container: at.list.container,
        item: at.item,
        element,
        part:
          element === handleOf(at.list, at.item)
            ? 'handle'
            : element === at.item
              ? 'item'
              : undefined,
      }
    );
  }
  /** The item that an element stands for, also until the focus is put right. */
  function standsFor(element: Element) {
    const item = itemAt(element)?.item;
    return spot?.element === element ? spot.id : item && idOf(item);
  }
  /** The last move if the user is still on that item, which may be drawn later. */
  const waits = () => (moved?.id === spot?.id ? moved : undefined);
  /** Whether something is in a dialog that gives the focus back to the spot. */
  function isAside(node: EventTarget | null) {
    const last = waits();
    for (let at = node as Node | null; at && spot; at = around(at)) {
      if (
        at instanceof HTMLElement &&
        at.matches(dialog) &&
        !last?.open.has(at) &&
        !holds(at, last?.to ?? spot.container)
      ) {
        return true;
      }
    }
    return false;
  }
  function endMove() {
    clearInterval(moved?.timer);
    moved = undefined;
  }
  /** The user goes on with something else, or has waited long enough. */
  function leave() {
    if (!spot || hasFocus(spot.element)) {
      return;
    }
    if (!spot.away) {
      go();
    } else if (waits()) {
      endMove();
    }
  }

  /** The element of the item that the user is on, as the page is now. */
  function find({ id, container, part }: Spot) {
    const last = lists.get(container);
    const move = waits();
    // Only a moved item goes to another list with the focus.
    const all = move
      ? [lists.get(move.to), last, ...(last ? group(last) : [])]
      : [last];
    const list = all.find(list => list && itemOf(list, id));
    const item = list && itemOf(list, id);
    const element = item && (part === 'item' ? item : handleOf(list, item));
    return element ? { list, item, element } : undefined;
  }
  /**
   * Bring the focus back to the item that the user is on, in the two cases that
   * can be seen exactly: its element has the focus and is another item now, or
   * was taken out of the page with the focus. No key may reach an item that the
   * user is not on, so without the item nothing gets the focus.
   */
  function settle() {
    if (!spot || !lists.has(spot.container)) {
      return;
    }
    const last = spot;
    const { id, element, item, part, away, lost } = last;
    const on = hasFocus(element);
    const move = waits();
    const list = move && lists.get(move.to);
    const drawn = list && after(list, id) === move.before ? list : undefined;
    if (on && idOf(item) === id) {
      if (drawn?.container === last.container) {
        endMove();
      }
      go({ ...last, away: false, lost: false });
      return;
    }
    if (!on && (!isFree() || (!move && (!lost || away)))) {
      if (!away) {
        go();
      }
      return;
    }
    // After a press on another item, the browser is about to focus that.
    const turned = press && press.id !== id;
    const next = part && !turned && returns < 10 ? find(last) : undefined;
    if (next) {
      const { container } = next.list;
      go({ id, container, item: next.item, element: next.element, part });
      // A plugin may draw on each focus, which is not to go on for ever.
      returns++;
      setTimeout(() => (returns = 0));
      next.element.focus({ preventScroll: next.list !== drawn });
      if (hasFocus(next.element)) {
        if (next.list === drawn) {
          endMove();
        }
        return;
      }
      if (!next.element.isConnected) {
        // The plugin drew it again as it got the focus: this is called once more.
        return;
      }
    }
    go(move && !turned ? { ...last, lost: true } : undefined);
    if (hasFocus(element)) {
      // Its own method can do something else. Drawings and formulas have others.
      const { prototype } =
        [HTMLElement, SVGElement].find(type => element instanceof type) ??
        MathMLElement;
      prototype.blur.call(element);
    }
  }

  function onFocus(event: Event) {
    const element = event.composedPath()[0] as HTMLElement;
    focusArrived();
    // The window has this event, too.
    if (!(element instanceof Element) || !hasFocus(element)) {
      return;
    }
    const next = spotOf(element);
    if (!next) {
      go(spot && isAside(element) ? { ...spot, away: true } : undefined);
      return;
    }
    // The element can have another item since the press, or since a dialog took
    // the focus that now comes back.
    const { id } = next;
    if (press?.item === next.item) {
      next.id = press.id;
    } else if (
      spot?.element === element &&
      (spot.item === next.item || spot.away) &&
      !tab
    ) {
      next.id = spot.id;
    }
    press = undefined;
    go(next);
    if (next.part === 'handle') {
      const list = lists.get(next.container) as List;
      help = beside(list, help, false);
      describe(element, help.id);
    }
    if (next.id !== id) {
      settle();
    }
  }
  function onBlur(event: FocusEvent) {
    const element = event.composedPath()[0];
    if (spot?.element !== element) {
      return;
    }
    // Chromium also tells of a blur when a script takes the element out, just
    // before that. A microtask runs after the script, but in the middle of an
    // event of the browser itself: then the user has left the item.
    queueMicrotask(() => {
      if (spot?.element !== element || hasFocus(spot.element)) {
        return;
      }
      if (event.eventPhase) {
        go(aside ? { ...spot, away: true } : undefined);
      } else {
        onChange(observer?.takeRecords() ?? []);
      }
    });
  }
  function listen() {
    page = new AbortController();
    itemFinders.add(standsFor);
    observer = new MutationObserver(onChange);
    const { signal } = page;
    const on = <K extends keyof WindowEventMap>(
      name: K,
      handler: (event: WindowEventMap[K]) => void
    ) =>
      window.addEventListener(name, handler, {
        capture: true,
        passive: true,
        signal,
      });
    on('focus', onFocus);
    // A plugin may draw in its own listener on the document.
    on('blur', onBlur);
    const onInput = (event: Event) => {
      const [target] = event.composedPath();
      aside = isAside(target);
      if (event.isTrusted && !aside) {
        leave();
      }
    };
    on('pointerdown', event => {
      const at = itemAt(event.composedPath()[0] as Node);
      press = at && { id: idOf(at.item), item: at.item };
      onInput(event);
    });
    on('pointercancel', () => (press = undefined));
    // The browser moves the focus after this event.
    on('mousedown', () => setTimeout(() => (press = undefined)));
    on('keydown', event => {
      press = undefined;
      tab = event.key === 'Tab';
      setTimeout(() => (tab = false));
      onInput(event);
    });
  }

  const observe = (list: List) =>
    observer?.observe(list.container, {
      childList: true,
      subtree: true,
      attributeFilter: ['id', 'data-sort-id'],
    });
  function onChange(records: MutationRecord[]) {
    const changed = [...new Set(records.map(({ target }) => target))];
    for (const list of lists.values()) {
      if (changed.some(node => list.container.contains(node))) {
        mark(list);
      }
    }
    if (spot && !hasFocus(spot.element)) {
      const { element } = spot;
      spot.lost ||= records.some(({ removedNodes }) =>
        [...removedNodes].some(node => holds(node, element))
      );
    }
    settle();
    if (lifted) {
      if (itemOf(lifted.from, lifted.id)) {
        showPlace(lifted.id, lifted.to);
      } else {
        cancel();
      }
    }
  }

  /** Tell the plugin, unless the item stays where it is. */
  function commit(id: string, name: string, from: List, to: Place) {
    const { list, before } = to;
    if (list === from && after(from, id) === before) {
      announce(from, words('dropped', { name }));
      return;
    }
    endMove();
    const move: Moved = {
      id,
      to: list.container,
      before,
      open: new Set(
        [...document.querySelectorAll(dialog)].filter(
          at => at.getClientRects().length
        )
      ),
      ends: Date.now() + longest,
      // Not every browser tells that a dialog is gone.
      timer: setInterval(() => {
        if (Date.now() > move.ends) {
          endMove();
          leave();
        } else if (spot?.away) {
          settle();
        }
      }, 100),
    };
    moved = move;
    invoke(async () => {
      try {
        await list.options.onMove(id, {
          container: list.id,
          ...(before !== undefined && { before }),
        });
      } finally {
        move.ends = Date.now() + late;
      }
    }, 'Move failed');
    announce(from, words('dropped', { name }));
  }

  function cancel() {
    if (lifted) {
      const { name, from } = lifted;
      lifted = undefined;
      clearPlaces();
      announce(from, words('cancelled', { name }));
      return true;
    }
    return false;
  }

  function lift(list: List, item: HTMLElement) {
    const id = idOf(item);
    const name = nameOf(list, item);
    const items = itemsOf(list);
    lifted = {
      id,
      name,
      from: list,
      to: { list, before: after(list, id) },
    };
    showPlace(id, lifted.to);
    announce(
      list,
      words('lifted', {
        name,
        position: String(items.indexOf(item) + 1),
        total: String(items.length),
      })
    );
  }

  /** Where an arrow key takes the lifted item. */
  function step(key: string) {
    if (!lifted) {
      return;
    }
    const { to, id } = lifted;
    const across = horizontal(to.list);
    const mirrored = rtl(to.list);
    const forward = mirrored ? 'ArrowLeft' : 'ArrowRight';
    const back = mirrored ? 'ArrowRight' : 'ArrowLeft';
    const along = across ? [back, forward] : ['ArrowUp', 'ArrowDown'];
    const between = across ? ['ArrowUp', 'ArrowDown'] : [back, forward];
    const others = (list: List) =>
      itemsOf(list).filter(item => idOf(item) !== id);
    let items = others(to.list);
    let index = to.before
      ? items.findIndex(item => idOf(item) === to.before)
      : items.length;
    let { list } = to;
    if (along.includes(key)) {
      index += key === along[0] ? -1 : 1;
    } else {
      const all = targets(lifted.from, id);
      const at = all.indexOf(list) + (key === between[0] ? -1 : 1);
      if (!all[at]) {
        return;
      }
      list = all[at];
      items = others(list);
    }
    index = Math.max(0, Math.min(index, items.length));
    const item = items[index];
    lifted.to = { list, before: item && idOf(item) };
    showPlace(id, lifted.to);
    item?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    announcePlace(lifted.name, lifted.from, lifted.to);
  }

  /** The item whose handle an event comes from. */
  function pressed(list: List, target: EventTarget | null) {
    if (!(target instanceof Element)) {
      return undefined;
    }
    const item = target.closest<HTMLElement>(list.options.items);
    if (!item || !idOf(item) || listOf(item) !== list) {
      return undefined;
    }
    const handle = handleOf(list, item);
    return handle?.contains(target) ? { item, handle } : undefined;
  }
  /** As above, unless a field or button in the item takes the press. */
  function taken(list: List, target: EventTarget | null) {
    const at = pressed(list, target);
    const inner = at && (target as Element).closest(interactive);
    return inner && inner !== at.handle && at.handle.contains(inner)
      ? undefined
      : at;
  }

  function onKeyDown(list: List, event: KeyboardEvent) {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const at = pressed(list, event.target);
    // Keys in a field or on a button inside an item are theirs.
    if (!at || at.handle !== event.target) {
      return;
    }
    const { key } = event;
    const mine = lifted?.from === list && lifted.id === idOf(at.item);
    if (!mine) {
      if (key === ' ' && !event.repeat) {
        event.preventDefault();
        event.stopPropagation();
        cancel();
        lift(list, at.item);
      }
      return;
    }
    if (key === 'Tab') {
      cancel();
      return;
    }
    // Nothing else is to act while the item is in the air, such as a panel
    // that Escape would close.
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat && !key.startsWith('Arrow')) {
      return;
    }
    if (key === 'Escape') {
      cancel();
    } else if (key === ' ' || key === 'Enter') {
      const { id, name, from, to } = lifted as NonNullable<typeof lifted>;
      lifted = undefined;
      clearPlaces();
      commit(id, name, from, to);
    } else if (key.startsWith('Arrow')) {
      step(key);
    }
  }

  type Drag = {
    id: string;
    name: string;
    from: List;
    pointerId: number;
    touch: boolean;
    x: number;
    y: number;
    startX: number;
    startY: number;
    preview?: HTMLElement;
    offset?: { x: number; y: number };
    to?: Place;
    timer?: ReturnType<typeof setTimeout>;
    frame?: number;
    end: AbortController;
  };

  /** Where the pointer is over the lists of the group. */
  function placeAt({ from, id, x, y }: Drag): Place | undefined {
    let best: { list: List; distance: number; area: number } | undefined;
    for (const list of targets(from, id)) {
      const box = list.container.getBoundingClientRect();
      const dx = Math.max(box.left - x, 0, x - box.right);
      const dy = Math.max(box.top - y, 0, y - box.bottom);
      const distance = Math.hypot(dx, dy);
      const area = box.width * box.height;
      // Lists differ in length, so a little outside of one still counts.
      if (
        distance <= 48 &&
        (!best ||
          distance < best.distance ||
          (distance === best.distance && area < best.area))
      ) {
        best = { list, distance, area };
      }
    }
    if (!best) {
      return undefined;
    }
    const { list } = best;
    const mirrored = rtl(list);
    const item = itemsOf(list)
      .filter(item => idOf(item) !== id)
      .find(item => {
        const box = item.getBoundingClientRect();
        if (!horizontal(list)) {
          return y < box.top + box.height / 2;
        }
        const middle = box.left + box.width / 2;
        return (
          y < box.top ||
          (y <= box.bottom && (mirrored ? x > middle : x < middle))
        );
      });
    return { list, before: item && idOf(item) };
  }

  /** Scroll what is around the list while the pointer is near its edge. */
  function autoScroll(state: Drag) {
    const list = state.to?.list ?? state.from;
    for (
      let at: Element | null = list.container;
      at && at !== document.documentElement;
      at = at.parentElement
    ) {
      const down = at.scrollHeight > at.clientHeight;
      const across = at.scrollWidth > at.clientWidth;
      if (!down && !across) {
        continue;
      }
      const css = getComputedStyle(at);
      const box = at.getBoundingClientRect();
      const speed = (position: number, low: number, high: number) =>
        position < low + 40 ? -10 : position > high - 40 ? 10 : 0;
      const top =
        down && /auto|scroll/.test(css.overflowY)
          ? speed(state.y, box.top, box.bottom)
          : 0;
      const left =
        across && /auto|scroll/.test(css.overflowX)
          ? speed(state.x, box.left, box.right)
          : 0;
      if (top || left) {
        at.scrollBy(left, top);
      }
    }
  }

  function update(state: Drag) {
    const { preview, offset } = state;
    if (preview && offset) {
      preview.style.left = `${state.x - offset.x}px`;
      preview.style.top = `${state.y - offset.y}px`;
    }
    state.to = placeAt(state);
    showPlace(state.id, state.to);
  }

  function start(state: Drag) {
    const item = itemOf(state.from, state.id);
    if (!item) {
      return stop();
    }
    cancel();
    clearTimeout(state.timer);
    const box = item.getBoundingClientRect();
    state.offset = { x: state.startX - box.left, y: state.startY - box.top };
    const preview = item.cloneNode(true) as HTMLElement;
    // Without names, so that no list takes the copy, or what it holds, for items.
    const named = preview.querySelectorAll('[id],[data-sort-id]');
    for (const node of [preview, ...named]) {
      node.removeAttribute('id');
      delete (node as HTMLElement).dataset.sortId;
    }
    preview.classList.add('ext-sort-preview');
    preview.setAttribute('aria-hidden', 'true');
    preview.inert = true;
    // A copy would load frames again, and a copied radio button that is
    // checked would clear the one in the item.
    for (const node of preview.querySelectorAll(
      'iframe,video,audio,object,embed'
    )) {
      node.remove();
    }
    for (const input of preview.querySelectorAll('input[name]')) {
      input.removeAttribute('name');
    }
    preview.style.width = `${box.width}px`;
    preview.style.height = `${box.height}px`;
    state.preview = preview;
    // Escape then reaches the list, not only the panel around it, and the user
    // is on the item. WebKit does not focus a button that is pressed.
    const handle = handleOf(state.from, item);
    if (handle && !hasFocus(handle)) {
      handle.focus({ preventScroll: true });
    }
    try {
      state.from.container.setPointerCapture(state.pointerId);
    } catch {
      // The pointer is already up.
    }
    const frame = () => {
      if (drag !== state) {
        return;
      }
      const item = itemOf(state.from, state.id);
      if (!item || !state.from.container.isConnected) {
        // Someone else removed it, or the plugin's view went away.
        announce(state.from, words('cancelled', { name: state.name }));
        stop();
        return;
      }
      show(state, item);
      autoScroll(state);
      update(state);
      state.frame = requestAnimationFrame(frame);
    };
    show(state, item);
    update(state);
    state.frame = requestAnimationFrame(frame);
  }

  /**
   * The copy under the pointer goes beside the item, where the plugin's rules
   * for it apply, and in the top layer, where no box of the page cuts it off.
   * The plugin may draw the list again during the drag, which removes it.
   */
  function show({ preview }: Drag, item: HTMLElement) {
    item.dataset.extDragging = '';
    if (!preview || preview.isConnected) {
      return;
    }
    item.parentElement?.append(preview);
    if (typeof preview.showPopover === 'function') {
      preview.popover = 'manual';
      preview.showPopover();
    }
  }

  function stop() {
    const state = drag;
    if (!state) {
      return;
    }
    drag = undefined;
    clearTimeout(state.timer);
    if (state.frame !== undefined) {
      cancelAnimationFrame(state.frame);
    }
    state.end.abort();
    state.preview?.remove();
    for (const list of lists.values()) {
      for (const item of itemsOf(list)) {
        delete item.dataset.extDragging;
      }
    }
    clearPlaces();
  }

  function onPointerDown(list: List, event: PointerEvent) {
    const at = taken(list, event.target);
    if (!at || drag || event.button !== 0 || !event.isPrimary) {
      return;
    }
    // The note or canvas around the list is not to drag or select with it.
    event.stopPropagation();
    const end = new AbortController();
    const state: Drag = {
      id: idOf(at.item),
      name: nameOf(list, at.item),
      from: list,
      pointerId: event.pointerId,
      touch: event.pointerType === 'touch',
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      end,
    };
    drag = state;
    // A finger scrolls, unless it rests first or takes the handle.
    const held = state.touch && !list.options.handle;
    if (held) {
      state.timer = setTimeout(() => {
        if (drag === state) {
          start(state);
        }
      }, hold);
    }
    const listen = <K extends keyof DocumentEventMap>(
      name: K,
      handler: (event: DocumentEventMap[K]) => void
    ) =>
      document.addEventListener(name, handler, {
        capture: true,
        passive: false,
        signal: end.signal,
      });
    listen('pointermove', event => {
      if (event.pointerId !== state.pointerId) {
        return;
      }
      state.x = event.clientX;
      state.y = event.clientY;
      if (state.preview) {
        event.preventDefault();
        event.stopPropagation();
        update(state);
        return;
      }
      const moved = Math.hypot(state.x - state.startX, state.y - state.startY);
      if (held) {
        if (moved > scrollSlack) {
          stop();
        }
      } else if (moved > slack) {
        start(state);
      }
    });
    listen('pointerup', event => {
      if (event.pointerId !== state.pointerId) {
        return;
      }
      if (!state.preview) {
        stop();
        return;
      }
      state.x = event.clientX;
      state.y = event.clientY;
      update(state);
      const { id, name, from, to } = state;
      stop();
      // The release is not a click on the item.
      const swallow = (click: Event) => {
        click.preventDefault();
        click.stopPropagation();
      };
      window.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener('click', swallow, true), 50);
      if (to) {
        commit(id, name, from, to);
      } else {
        announce(from, words('cancelled', { name }));
      }
    });
    listen('pointercancel', event => {
      if (event.pointerId === state.pointerId) {
        stop();
      }
    });
    // Panels hide Escape until it has passed the document, so that the editor
    // does not act on it.
    document.documentElement.addEventListener(
      'keydown',
      event => {
        if (event.key === 'Escape' && state.preview) {
          event.preventDefault();
          event.stopPropagation();
          announce(state.from, words('cancelled', { name: state.name }));
          stop();
        }
      },
      { capture: true, signal: end.signal }
    );
    // The page must not scroll meanwhile. When the plugin draws the list again,
    // only the element that was touched still gets these events.
    event.composedPath()[0].addEventListener(
      'touchmove',
      event => {
        if (state.preview && event.cancelable) {
          event.preventDefault();
        }
      },
      { passive: false, signal: end.signal }
    );
    // A long press would open the menu of the browser.
    listen('contextmenu', event => {
      if (state.touch) {
        event.preventDefault();
      }
    });
  }

  return function sortable(
    container: HTMLElement,
    options: SortableOptions
  ): Disposable {
    lifetime.assertActive();
    const id = options?.id ?? (container?.dataset?.sortId || container?.id);
    let valid =
      container instanceof HTMLElement &&
      typeof options?.items === 'string' &&
      typeof options.onMove === 'function' &&
      // Items move to a list by its name.
      (!options.group || !!id);
    for (const selector of [options?.items, options?.handle]) {
      try {
        if (valid && selector !== undefined) {
          container.matches(selector);
        }
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      throw new PluginError(
        'invalid',
        'A sortable list needs an element, a selector for its items, onMove, and an ID if it has a group'
      );
    }
    if (lists.has(container)) {
      throw new PluginError('invalid', 'The element is sortable already');
    }
    installControlStyle();
    const list: List = {
      container,
      options,
      id: id ?? '',
      marked: new Map(),
    };
    lists.set(container, list);
    if (!page) {
      listen();
    }
    const end = new AbortController();
    const on = <K extends keyof HTMLElementEventMap>(
      name: K,
      handler: (event: HTMLElementEventMap[K]) => void
    ) =>
      container.addEventListener(name, handler, {
        passive: false,
        signal: end.signal,
      });
    on('keydown', event => onKeyDown(list, event));
    on('keyup', event => {
      const at = pressed(list, event.target);
      // A button would be pressed when Space is released.
      if (event.key === ' ' && at && at.handle === event.target) {
        event.preventDefault();
      }
    });
    on('pointerdown', event => onPointerDown(list, event));
    // Focus that moves inside of a shadow root is not told outside of it.
    for (const [name, handler] of [
      ['focus', onFocus],
      ['blur', onBlur],
    ] as const) {
      container.addEventListener(name, handler as (event: Event) => void, {
        capture: true,
        signal: end.signal,
      });
    }
    // Images and links would start a drag of the browser.
    on('dragstart', event => {
      if (pressed(list, event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    // Present from the start, so that iOS lets a later drag stop the page.
    on('touchmove', event => {
      if (drag?.preview && event.cancelable) {
        event.preventDefault();
      }
    });
    if (parked?.from.container === container) {
      list.marked.set(parked.handle, parked.added);
      parked = undefined;
      if (spot && !hasFocus(spot.element)) {
        spot.lost = true;
      }
    }
    observe(list);
    mark(list);
    settle();

    return lifetime.add(() => {
      onChange(observer?.takeRecords() ?? []);
      if (drag?.from === list) {
        stop();
      }
      if (lifted && (lifted.from === list || lifted.to.list === list)) {
        lifted = undefined;
        clearPlaces();
      }
      end.abort();
      lists.delete(container);
      observer?.disconnect();
      lists.forEach(observe);
      if (!lists.size) {
        page?.abort();
        itemFinders.delete(standsFor);
        page = observer = undefined;
      }
      const unmark = (handle: HTMLElement, added: string[]) => {
        for (const name of added) {
          handle.removeAttribute(name);
        }
        describe(handle);
      };
      for (const [handle, added] of list.marked) {
        if (hasFocus(handle) && !lifetime.disposed) {
          // It would lose the focus with its tabindex.
          parked = { handle, added, from: list };
        } else {
          unmark(handle, added);
        }
      }
      // Some libraries register a list again after each change.
      const finish = () => {
        if (parked?.from === list) {
          unmark(parked.handle, parked.added);
          parked = undefined;
        }
        if (spot && !lists.has(spot.container)) {
          go();
        }
        if (!lists.size) {
          endMove();
          help?.remove();
          live?.remove();
          help = live = undefined;
        }
      };
      if (lifetime.disposed) {
        finish();
      } else {
        setTimeout(finish, again);
      }
    }, 'sortable');
  };
}
