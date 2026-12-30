// ctx.ui.controls.virtualList: a list of any length that only has elements for
// the rows near what shows.
import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';

export type VirtualListOptions = {
  label?: string;
  count: number;
  estimateSize: number | ((index: number) => number);
  key?(index: number): string | number;
  render(index: number): HTMLElement;
  refresh?(element: HTMLElement, index: number): unknown;
  release?(element: HTMLElement, index: number): unknown;
};
export type VirtualList = HTMLDivElement & {
  update(count?: number): void;
  scrollToIndex(index: number): void;
  dispose(): void;
};

type Row = {
  element: HTMLElement;
  /** Where its item is, or was if it is gone. */
  index: number;
  key: unknown;
  /** Drawn before the last update. */
  stale: boolean;
};

/** Rows that are drawn before and after those that show. */
const spare = 4;
/** How long after a press its last events can come, such as a double click. */
const pressEnds = 500;
/** How long after `refresh` Lit or React can take to change the row. */
const refreshEnds = 500;
/** WebKit scrolls to a control some frames after it got the focus. */
const scrollEnds = 100;

const valid = (count: unknown) =>
  Number.isSafeInteger(count) && (count as number) >= 0;
const focus = (element: HTMLElement) => element.focus({ preventScroll: true });
/** The control that has the focus, also in a web component. */
function controlOf(focused: Element | null) {
  let control = focused;
  while (control?.shadowRoot?.activeElement) {
    control = control.shadowRoot.activeElement;
  }
  return control;
}
/** Whether a control does not show or is removed, so that it loses the focus. */
function isHidden(control: Element | null) {
  let shown = control;
  // Without a box of its own, as a web component can be, it shows as its parent.
  while (shown && getComputedStyle(shown).display === 'contents') {
    shown = shown.parentElement;
  }
  return shown?.checkVisibility?.({ visibilityProperty: true }) === false;
}
const contentOf = ({ element }: Row) =>
  element.firstElementChild as HTMLElement | null;

/**
 * A row that is in use is never replaced: one that has the focus, or that a
 * pointer or key is pressed on, until the events of that press are over. So the
 * caret, an input method, undo, forms and double clicks work as in a plain page.
 *
 * `refresh` changes the drawn rows in place, before `update` returns. All else
 * waits for a task of its own, when no event is under way that may move the
 * focus: rows come, go and are drawn anew in `draw` only.
 */
export function virtualLists(lifetime: Lifetime) {
  return function virtualList(options: VirtualListOptions): VirtualList {
    lifetime.assertActive();
    const { estimateSize, key, refresh, render } = options ?? {};
    const optional = (value: unknown) =>
      value === undefined || typeof value === 'function';
    if (
      !valid(options?.count) ||
      typeof render !== 'function' ||
      !(typeof estimateSize === 'function' || estimateSize > 0) ||
      !optional(key) ||
      !optional(refresh)
    ) {
      throw new PluginError(
        'invalid',
        'A virtual list needs a count, a positive estimateSize and render, and key and refresh must be functions'
      );
    }
    installControlStyle();
    const root = document.createElement('div') as VirtualList;
    root.className = 'ext-virtual';
    // So that the keyboard can scroll rows that have no controls.
    root.tabIndex = 0;
    const list = document.createElement('div');
    list.setAttribute('role', 'list');
    if (options.label) {
      list.setAttribute('aria-label', options.label);
    }
    root.append(list);

    let count = 0;
    /** The height of each row, estimated until it has been drawn. */
    let sizes: number[] = [];
    /** Where each row starts, and after the last one where they end. */
    let tops = [0];
    const rows = new Map<number, Row>();
    /** Rows whose item is gone, until the next draw. */
    let gone: Row[] = [];
    /** The row that each pointer, or the keyboard, is pressed on. */
    const presses = new Map<unknown, { row: Row }>();
    let wanted: number | undefined;
    let done = false;
    let scheduled = false;
    let refreshing = false;
    /** The control that had the focus when its row was refreshed. */
    let watched:
      | { row: Row; control: Element | null; until: number }
      | undefined;
    /** The last press of a mouse, or of a tap, and the row that it is on. */
    let mouse: { event: Event; row?: Row } | undefined;

    function estimate(index: number) {
      let size: unknown = estimateSize;
      if (typeof estimateSize === 'function') {
        invoke(() => (size = estimateSize(index)), 'Row size failed');
      }
      return typeof size === 'number' && size > 0 ? size : 32;
    }
    function place(from: number) {
      tops.length = count + 1;
      for (let index = from; index < count; index++) {
        tops[index + 1] = tops[index] + sizes[index];
      }
      list.style.height = `${tops[count]}px`;
    }
    /** The row at this height. */
    function at(height: number) {
      let low = 0;
      let high = count - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (tops[middle] <= height) {
          low = middle;
        } else {
          high = middle - 1;
        }
      }
      return low;
    }

    const focused = () => (root.getRootNode() as Document).activeElement;
    const hasFocus = ({ element }: Row) => element.contains(focused());
    const inUse = (row: Row) =>
      hasFocus(row) || [...presses.values()].some(press => press.row === row);

    function keyOf(index: number) {
      let value: unknown = index;
      if (key) {
        invoke(() => (value = key(index)), 'Row key failed');
      }
      return value;
    }
    function add(index: number) {
      const element = document.createElement('div');
      element.className = 'ext-virtual-row';
      element.tabIndex = -1;
      element.setAttribute('role', 'listitem');
      const row = { element, index, key: keyOf(index), stale: false };
      rows.set(index, row);
      invoke(() => {
        const content = render(index);
        if (content instanceof Node) {
          element.append(content);
        }
      }, 'Row render failed');
      observer?.observe(element);
      return row;
    }
    /** Not removed or gone, as by an update from a callback of the plugin. */
    const isDrawn = (row: Row) => rows.get(row.index) === row;
    function remove(row: Row) {
      if (isDrawn(row)) {
        rows.delete(row.index);
      }
      observer?.unobserve(row.element);
      const content = contentOf(row);
      row.element.remove();
      if (content && options.release) {
        invoke(
          () => options.release?.(content, row.index),
          'Row release failed'
        );
      }
    }

    /** Bring the drawn rows to where their items are now. */
    function follow() {
      const drawn = [...rows.values(), ...gone];
      const lost = new Map<unknown, Row>();
      rows.clear();
      gone = [];
      for (const row of drawn) {
        row.stale = true;
        if (row.index < count && keyOf(row.index) === row.key) {
          rows.set(row.index, row);
        } else if (!key || lost.has(row.key)) {
          gone.push(row);
        } else {
          lost.set(row.key, row);
        }
      }
      for (let index = 0; lost.size && index < count; index++) {
        const value = keyOf(index);
        const row = lost.get(value);
        if (row && !rows.has(index)) {
          lost.delete(value);
          row.index = index;
          rows.set(index, row);
        }
      }
      gone.push(...lost.values());
    }
    /** Keep the row in use before the eyes of the user when its item moves. */
    function scrollAlong() {
      const used = [...rows.values()].find(inUse);
      if (used) {
        const { element, index } = used;
        const moved = tops[index] - element.offsetTop;
        if (
          Math.abs(moved) > 1 &&
          element.offsetTop < root.scrollTop + root.clientHeight &&
          element.offsetTop + element.offsetHeight > root.scrollTop
        ) {
          root.scrollTop += moved;
        }
      }
    }
    /**
     * Let the plugin change a row in place. If it calls `update` while it does,
     * the rows stay stale for the draw that follows.
     */
    function change(row: Row) {
      const content = contentOf(row);
      if (!refresh || !content || refreshing || !row.stale || !isDrawn(row)) {
        return;
      }
      const held = hasFocus(row);
      const control = controlOf(focused());
      refreshing = true;
      row.stale = false;
      invoke(() => refresh(content, row.index), 'Row refresh failed');
      refreshing = false;
      if (held && !catchFocus(row)) {
        // Only a press that comes later, or is under way, can end the wait.
        mouse = mouse?.event.eventPhase ? mouse : undefined;
        watched = { row, control, until: performance.now() + refreshEnds };
        setTimeout(watch, 0, watched);
      }
    }
    /** Focus the row if the control in it is gone or hidden, as when an edit ends. */
    function catchFocus(row: Row) {
      const { activeElement, body } = document;
      const lost =
        (activeElement ?? body) === body || isHidden(controlOf(focused()));
      if (lost) {
        focus(row.element);
      }
      return lost;
    }
    /** The same for a control that a library removes after `refresh`. */
    function watch(own: typeof watched) {
      if (!own || own !== watched) {
        return;
      }
      const press = mouse?.event.eventPhase ? undefined : mouse;
      if (press) {
        mouse = undefined;
        if (
          press.row !== own.row &&
          !press.event.defaultPrevented &&
          !hasFocus(own.row)
        ) {
          // The user has pressed elsewhere, and is not to be taken back.
          watched = undefined;
          return;
        }
      }
      if (isHidden(own.control)) {
        watched = undefined;
        catchFocus(own.row);
      } else if (performance.now() < own.until) {
        setTimeout(watch, 10, own);
      }
    }

    /** Put the elements in the order of the list, for Tab and screen readers. */
    function arrange() {
      let next: HTMLElement | null = null;
      for (const row of [...rows.values()].sort((a, b) => b.index - a.index)) {
        const { element, index } = row;
        // Moving one that is in use would take the focus or the click from it.
        if (
          element.parentNode !== list ||
          (element.nextSibling !== next && !inUse(row))
        ) {
          list.insertBefore(element, next);
        }
        next = element;
        element.style.top = `${tops[index]}px`;
        element.setAttribute('aria-setsize', String(count));
        element.setAttribute('aria-posinset', String(index + 1));
      }
    }
    /** Take the real height of the drawn rows. Returns whether one changed. */
    function measure() {
      let first: number | undefined;
      let above = 0;
      for (const [index, { element }] of rows) {
        const height = element.offsetHeight;
        if (height && Math.abs(height - sizes[index]) > 0.5) {
          // What is above the view must not move what shows.
          if (tops[index + 1] <= root.scrollTop) {
            above += height - sizes[index];
          }
          sizes[index] = height;
          first = Math.min(first ?? index, index);
        }
      }
      if (first === undefined) {
        return false;
      }
      place(first);
      root.scrollTop += above;
      return true;
    }

    function draw() {
      if (done) {
        return;
      }
      const left = gone;
      gone = [];
      const held = left.find(hasFocus);
      left.filter(row => row !== held).forEach(remove);
      scrollAlong();
      for (let pass = 0, changed = true; pass < 3 && changed; pass++) {
        if (wanted !== undefined) {
          root.scrollTop = tops[Math.min(wanted, count)];
        }
        // Not laid out yet: enough rows for most screens.
        const height = root.clientHeight || 600;
        const first = Math.max(0, at(root.scrollTop) - spare);
        const last = at(root.scrollTop + height) + spare;
        // A copy, as `update` from a callback fills the map again.
        const drawn = [...rows.values()];
        for (const row of drawn) {
          change(row);
          if (!isDrawn(row)) {
            continue;
          }
          if (!inUse(row)) {
            if (row.stale || row.index < first || row.index > last) {
              remove(row);
            }
          } else if (row.stale && !refresh) {
            lifetime.advise(
              'A row of a virtual list was not drawn again, because the user is in it. Give the list `refresh` to change such rows.'
            );
          }
        }
        for (let index = first; index <= last && index < count; index++) {
          if (!rows.has(index)) {
            add(index);
          }
        }
        arrange();
        changed = measure();
        if (changed) {
          arrange();
        }
      }
      if (root.clientHeight && wanted !== undefined) {
        const shown = wanted;
        setTimeout(
          () => (wanted = wanted === shown ? undefined : wanted),
          scrollEnds
        );
      }
      if (held) {
        // No key may act on another item than the one that the user was in.
        const index = Math.min(held.index, count - 1);
        const next = count ? (rows.get(index) ?? add(index)) : undefined;
        arrange();
        focus(next?.element ?? root);
        remove(held);
      }
    }
    /** Draw in a later task. Inside the observer it would report a loop. */
    function schedule() {
      if (!scheduled) {
        scheduled = true;
        setTimeout(() => {
          scheduled = false;
          draw();
        });
      }
    }
    const observer =
      typeof ResizeObserver === 'function'
        ? new ResizeObserver(schedule)
        : undefined;
    observer?.observe(root);

    const listening = new AbortController();
    const { signal } = listening;
    const pressOf = (event: Event) =>
      (event as PointerEvent).pointerId ?? 'key';
    root.addEventListener('scroll', draw, { passive: true, signal });
    root.addEventListener('focusout', schedule, { signal });
    root.addEventListener(
      'blur',
      () =>
        // Chromium also sends it for a control that is being removed.
        queueMicrotask(() => {
          watch(watched);
          // Else the user has left it, and no row may take the focus back.
          watched = undefined;
        }),
      { capture: true, signal }
    );
    const rowOf = (event: Event) =>
      [...rows.values()].find(({ element }) =>
        event.composedPath().includes(element)
      );
    for (const type of ['pointerdown', 'mousedown']) {
      window.addEventListener(
        type,
        event => {
          const row = rowOf(event);
          if (type === 'mousedown') {
            mouse = { event, row };
          }
          if (row && hasFocus(row)) {
            const target = event.composedPath()[0] as Node;
            setTimeout(() => {
              // The page gets the focus if the press removes what it is on.
              if (!target.isConnected && isDrawn(row)) {
                catchFocus(row);
              }
            });
          }
        },
        { capture: true, passive: true, signal }
      );
    }
    for (const type of ['pointerdown', 'keydown']) {
      root.addEventListener(
        type,
        event => {
          const row = rowOf(event);
          if (row) {
            presses.set(pressOf(event), { row });
          }
        },
        { capture: true, passive: true, signal }
      );
    }
    // In the window, as a press can end anywhere.
    for (const type of ['pointerup', 'pointercancel', 'keyup', 'blur']) {
      window.addEventListener(
        type,
        event => {
          if (type === 'blur' && event.target !== window) {
            return;
          }
          const ended =
            type === 'blur' ? [...presses.keys()] : [pressOf(event)];
          for (const id of ended) {
            const press = presses.get(id);
            if (press) {
              setTimeout(() => {
                if (presses.get(id) === press) {
                  presses.delete(id);
                  schedule();
                }
              }, pressEnds);
            }
          }
        },
        { capture: true, passive: true, signal }
      );
    }

    root.update = (next = count) => {
      if (done) {
        return;
      }
      if (!valid(next)) {
        throw new PluginError('invalid', 'The count must be a whole number');
      }
      count = next;
      sizes = Array.from(
        { length: count },
        (_, index) => sizes[index] ?? estimate(index)
      );
      place(0);
      follow();
      [...rows.values()].forEach(change);
      schedule();
    };
    root.scrollToIndex = index => {
      if (!done && count) {
        wanted = Math.max(0, Math.min(Math.trunc(index) || 0, count - 1));
        schedule();
      }
    };
    const release = lifetime.add(() => {
      done = true;
      observer?.disconnect();
      listening.abort();
      [...rows.values(), ...gone].forEach(remove);
    }, 'virtual list');
    root.dispose = () => release.dispose();
    root.update(options.count);
    draw();
    return root;
  };
}
