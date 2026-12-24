// ctx.ui.sortable: move items of a list, or between lists, with a mouse, a
// finger or the keyboard. The host never moves the plugin's elements. It shows
// where an item would go and tells the plugin, which changes its data and draws.
import { I18n } from '@affine/i18n';

import { installControlStyle } from './control-style';
import { PluginError } from './errors';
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
/** What the user types or chooses in. */
const field =
  'input:not([type="button"],[type="submit"]),textarea,select,[contenteditable]:not([contenteditable="false"])';
/** What can ask the user to confirm a move: a dialog, or a button of any kind. */
const dialog = 'dialog,[role="dialog"],[role="alertdialog"]';
const button = 'button,a[href],[role="button"],[type="button"],[type="submit"]';
/** How far a mouse moves before it drags, and a finger before it scrolls. */
const slack = 4;
const scrollSlack = 8;
const hold = 300;

const idOf = (item: Element) =>
  (item as HTMLElement).dataset.sortId || item.id || '';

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
  /** The item to focus once the plugin has drawn it where it now is. */
  let follow:
    | {
        id: string;
        to: List;
        /** What had the focus on the item, while the focus may follow it. */
        held?: Element;
        /** During a press, before the browser has moved the focus. */
        pressed?: boolean;
        end: AbortController;
      }
    | undefined;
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
  function settle() {
    follow?.end.abort();
    follow = undefined;
  }
  /**
   * The user has turned to something else while the focus may follow a moved
   * item. If that is an item, the focus stays with it instead. Only what may ask
   * about the move leaves it to the moved item, and only until that is drawn.
   * Reads the event at once, as the plugin may draw the list again after it.
   */
  function turn(event: Event, drawn: boolean): () => void {
    const path = event
      .composedPath()
      .filter(at => at instanceof HTMLElement) as HTMLElement[];
    const item = path.find(
      at => idOf(at) && at.matches(listOf(at)?.options.items ?? ':not(*)')
    );
    const on = (selector: string) =>
      path.some(
        at =>
          at.matches(selector) &&
          ![...lists.keys()].some(list => at.contains(list))
      );
    if (item && !on(field)) {
      const to = listOf(item) as List;
      const held = handleOf(to, item) ?? undefined;
      const next = { id: idOf(item), to, held };
      return () => follow && Object.assign(follow, next);
    }
    const asks = on(dialog) || (on(button) && !on(field));
    return asks && !drawn ? () => {} : settle;
  }
  /** Tell the plugin, unless the item stays where it is. */
  function commit(
    id: string,
    name: string,
    from: List,
    { list, before }: Place
  ) {
    if (list === from && after(from, id) === before) {
      announce(from, words('dropped', { name }));
      return;
    }
    settle();
    const { activeElement } = document;
    const end = new AbortController();
    const waits: NonNullable<typeof follow> = {
      id,
      to: list,
      held: itemOf(from, id)?.contains(activeElement)
        ? (activeElement ?? undefined)
        : undefined,
      end,
    };
    follow = waits;
    const timer = setTimeout(settle, 2000);
    end.signal.addEventListener('abort', () => clearTimeout(timer));
    const isDrawn = () => !!itemOf(list, id) && after(list, id) === before;
    const listen = (name: string, handler: (event: Event) => void) =>
      window.addEventListener(name, handler, {
        capture: true,
        passive: true,
        signal: end.signal,
      });
    listen('focusin', event => {
      if (!(event.target as Element).contains(waits.to.container)) {
        turn(event, isDrawn())();
      }
    });
    listen('mousedown', event => {
      const act = turn(event, isDrawn());
      waits.pressed = true;
      // Once the browser has moved the focus, unless the press leaves it.
      setTimeout(() => {
        waits.pressed = false;
        if (
          follow === waits &&
          !event.defaultPrevented &&
          document.activeElement !== waits.held
        ) {
          act();
        }
      });
    });
    invoke(
      () =>
        list.options.onMove(id, {
          container: list.id,
          ...(before !== undefined && { before }),
        }),
      'Move failed'
    );
    announce(from, words('dropped', { name }));
    arrive();
  }
  /** Focus the moved item, if the focus is not somewhere else by now. */
  function arrive() {
    if (!follow) {
      return;
    }
    if (follow.pressed) {
      setTimeout(arrive);
      return;
    }
    const item = itemOf(follow.to, follow.id);
    const handle = item && handleOf(follow.to, item);
    const { activeElement } = document;
    const free =
      !activeElement ||
      activeElement === document.body ||
      // The element that was the item, which the plugin may draw another in.
      activeElement === follow.held ||
      activeElement === handle ||
      activeElement.matches('dialog');
    if (!free) {
      // The user has gone elsewhere, and is not to be taken back.
      settle();
    } else if (handle) {
      mark(follow.to);
      handle.focus();
      follow.held = handle;
    }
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
    // Escape then reaches the list, not only the panel around it.
    if (!state.from.container.contains(document.activeElement)) {
      handleOf(state.from, item)?.focus({ preventScroll: true });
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
    const at = pressed(list, event.target);
    if (!at || drag || event.button !== 0 || !event.isPrimary) {
      return;
    }
    const target = event.target as Element;
    const inner = target.closest(interactive);
    if (inner && inner !== at.handle && at.handle.contains(inner)) {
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
    listen('touchmove', event => {
      if (state.preview && event.cancelable) {
        event.preventDefault();
      }
    });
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
    const end = new AbortController();
    const listen = <K extends keyof HTMLElementEventMap>(
      name: K,
      handler: (event: HTMLElementEventMap[K]) => void
    ) =>
      container.addEventListener(name, handler, {
        passive: false,
        signal: end.signal,
      });
    listen('keydown', event => onKeyDown(list, event));
    listen('keyup', event => {
      const at = pressed(list, event.target);
      // A button would be pressed when Space is released.
      if (event.key === ' ' && at && at.handle === event.target) {
        event.preventDefault();
      }
    });
    listen('pointerdown', event => onPointerDown(list, event));
    listen('focusin', event => {
      const at = pressed(list, event.target);
      if (at && at.handle === event.target) {
        help = beside(list, help, false);
        describe(at.handle, help.id);
      }
    });
    listen('focusout', event => {
      // Not when the plugin replaced the element, only when the user moved on.
      const target = event.target as Element;
      if (lifted?.from === list && target.isConnected && !drag) {
        queueMicrotask(() => {
          if (target.isConnected && document.activeElement !== target) {
            cancel();
          }
        });
      }
    });
    // Images and links would start a drag of the browser.
    listen('dragstart', event => {
      if (pressed(list, event.target)) {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    // Present from the start, so that iOS lets a later drag stop the page.
    listen('touchmove', event => {
      if (drag?.preview && event.cancelable) {
        event.preventDefault();
      }
    });
    const observer = new MutationObserver(() => {
      mark(list);
      if (lifted?.from === list) {
        const item = itemOf(list, lifted.id);
        if (!item) {
          cancel();
        } else if (document.activeElement === document.body) {
          handleOf(list, item)?.focus();
          showPlace(lifted.id, lifted.to);
        }
      }
      if (follow?.to === list || follow?.pressed) {
        arrive();
      }
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributeFilter: ['id', 'data-sort-id'],
    });
    mark(list);

    return lifetime.add(() => {
      if (drag?.from === list) {
        stop();
      }
      if (lifted && (lifted.from === list || lifted.to.list === list)) {
        lifted = undefined;
        clearPlaces();
      }
      if (follow?.to === list) {
        settle();
      }
      observer.disconnect();
      end.abort();
      for (const [handle, added] of list.marked) {
        for (const name of added) {
          handle.removeAttribute(name);
        }
        describe(handle);
      }
      lists.delete(container);
      if (!lists.size) {
        help?.remove();
        live?.remove();
        help = live = undefined;
      }
    }, 'sortable');
  };
}
