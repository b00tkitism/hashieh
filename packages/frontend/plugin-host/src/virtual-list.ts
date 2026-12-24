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
  index: number;
  key: unknown;
  /** Drawn before the last update. */
  stale: boolean;
};

/** Rows that are drawn before and after those that show. */
const spare = 4;
/** Disabled ones too, so that the others keep their places. */
const controls =
  'a[href],button,input,select,textarea,[tabindex],[contenteditable]';
const inputs = (...types: string[]) =>
  types.map(type => `input[type=${type}]`).join();
/** Controls that hold nothing of the user's: a new one is as good. */
const plain = `a,button,summary,${inputs('checkbox', 'radio', 'range', 'button', 'submit', 'reset', 'image')},[tabindex]:not(input,select,textarea,iframe,[contenteditable])`;
/** The same, except while their picker may be open. */
const pickers = `select,${inputs('color', 'file')}`;
const boxes = inputs('checkbox', 'radio');

const valid = (count: unknown) =>
  Number.isSafeInteger(count) && (count as number) >= 0;
const focusIn = (node: Node) => (node.getRootNode() as Document).activeElement;
const focus = (element: HTMLElement) => element.focus({ preventScroll: true });

/**
 * Give the focus from a plain control of a row to the same one in the row that
 * is drawn in its stead: the one with its `id` or `name`, or else the one at
 * its place among the same kinds of controls. Where neither is there, the row
 * has the focus, so that the next key does not act on another control.
 */
function handOver(from: HTMLElement) {
  const held = focusIn(from) as Element;
  const kind = (control: Element) =>
    control.localName + control.getAttribute('type');
  const before = [...from.querySelectorAll(controls)];
  return (to: HTMLElement) => {
    const after = [...to.querySelectorAll<HTMLElement>(controls)];
    const only = (all: Element[], attribute: string) => {
      const value = held.getAttribute(attribute);
      const same = all.filter(
        control =>
          value &&
          control.getAttribute(attribute) === value &&
          kind(control) === kind(held)
      );
      return same.length === 1 ? (same[0] as HTMLElement) : undefined;
    };
    const marked = (attribute: string) =>
      only(before, attribute) && only(after, attribute);
    const place = after[before.indexOf(held)];
    const control =
      marked('id') ??
      marked('name') ??
      (place?.getAttribute('name') === held.getAttribute('name') &&
      before.map(kind).join() === after.map(kind).join()
        ? place
        : undefined);
    if (control) {
      focus(control);
    }
    if (!to.contains(focusIn(to))) {
      focus(to);
    }
  };
}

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
    let wanted: number | undefined;
    let done = false;
    let scheduled = false;
    let drawing = false;
    let removing = false;
    /** The items may have moved since the rows were drawn. */
    let updated = false;
    /** An event is under way that may move the focus. */
    let moving = false;
    /** The row that a pointer or the space bar is down on, until the click. */
    let pressed: Row | undefined;
    /** The picker that the user may have open. */
    let opened: Element | undefined;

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

    const holds = ({ element }: Row) => element.contains(focusIn(root));
    /**
     * THE RULE: a row that the user is busy in is never replaced. It keeps its
     * element, goes where its item goes, and is drawn anew once the user is
     * done. So the caret, what an input method composes, the browser's undo and
     * an open picker need no care, and nobody has to guess where they were.
     *
     * The user is busy in a row from when a pointer goes down on it until the
     * click, and while the focus is in it, unless that is on a plain control.
     * Those must show at once what pressing them has done, and `handOver` finds
     * them again.
     *
     * With `refresh`, the plugin changes the rows and none is replaced. That
     * waits only for the pointer: WebKit loses the click when a text changes.
     */
    function busy(row: Row) {
      const active = focusIn(root);
      return (
        row === pressed ||
        (holds(row) &&
          (active === opened ||
            !active?.matches(`${plain},${pickers}`) ||
            // It may have a field inside that cannot be seen from here.
            active.localName.includes('-')))
      );
    }

    const waits = (row: Row) => (refresh ? row === pressed : busy(row));

    function remove(row: Row) {
      const { element, index } = row;
      if (rows.get(index) === row) {
        rows.delete(index);
      }
      observer?.unobserve(element);
      removing = true;
      element.remove();
      removing = false;
      const content = element.firstElementChild as HTMLElement | null;
      if (content && options.release) {
        invoke(() => options.release?.(content, index), 'Row release failed');
      }
    }
    function keyOf(index: number) {
      let value: unknown = index;
      if (key) {
        invoke(() => (value = key(index)), 'Row key failed');
      }
      return value;
    }
    function add(index: number, before: Node | null = null) {
      const element = document.createElement('div');
      element.className = 'ext-virtual-row';
      element.tabIndex = -1;
      element.setAttribute('role', 'listitem');
      invoke(() => {
        const content = render(index);
        if (content instanceof Node) {
          element.append(content);
        }
      }, 'Row render failed');
      list.insertBefore(element, before);
      const row = { element, index, key: keyOf(index), stale: false };
      rows.set(index, row);
      observer?.observe(element);
      return row;
    }

    /** Where the item of a row is now. */
    function find(row: Row) {
      const reach = key && (holds(row) || busy(row)) ? count + row.index : 0;
      for (let step = 0; step <= reach; step++) {
        for (const index of [row.index - step, row.index + step]) {
          if (index >= 0 && index < count && keyOf(index) === row.key) {
            return index;
          }
        }
      }
      return undefined;
    }
    /** Bring the drawn rows to where their items are. */
    function follow() {
      const drawn = [...rows.values()];
      const focused = drawn.find(holds);
      const places = new Map(drawn.map(row => [row, find(row)]));
      rows.clear();
      for (const [row, index] of places) {
        // Another row can be at the new place of the one with the focus.
        if (
          index === undefined ||
          (row !== focused && focused && index === places.get(focused)) ||
          rows.has(index)
        ) {
          remove(row);
          continue;
        }
        const { element } = row;
        const top = parseFloat(element.style.top);
        if (
          row === focused &&
          index !== row.index &&
          top < root.scrollTop + root.clientHeight &&
          top + element.offsetHeight > root.scrollTop
        ) {
          // It stays before the eyes of the user.
          root.scrollTop += tops[index] - top;
        }
        row.index = index;
        row.stale = true;
        rows.set(index, row);
      }
      if (focused && !holds(focused)) {
        // The item is gone. No key may act on the one that took its place.
        const index = Math.min(focused.index, count - 1);
        focus(count ? (rows.get(index) ?? add(index)).element : root);
      }
    }
    function renew(row: Row) {
      const { element, index } = row;
      const content = element.firstElementChild as HTMLElement | null;
      if (refresh && content) {
        row.stale = false;
        const held = holds(row);
        invoke(() => refresh(content, index), 'Row refresh failed');
        const { activeElement, body } = document;
        if (held && (activeElement ?? body) === body) {
          // The plugin took the control away, as when an edit ends.
          focus(element);
        }
        return;
      }
      const give = holds(row) ? handOver(element) : undefined;
      const next = add(index, element);
      remove(row);
      give?.(next.element);
    }
    /** Put the elements in the order of the list, for Tab and screen readers. */
    function arrange() {
      let next = list.firstChild;
      for (const row of [...rows.values()].sort((a, b) => a.index - b.index)) {
        const { element, index } = row;
        // One that is moved loses the focus or the click, so the others are.
        while (next && next !== element && (holds(row) || row === pressed)) {
          const other = next;
          next = next.nextSibling;
          list.append(other);
        }
        if (next === element) {
          next = next.nextSibling;
        } else {
          list.insertBefore(element, next);
        }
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

    /**
     * The focus has left a control and not arrived at the next. Nothing is
     * drawn then: no control has the focus to tell which row must stay, and the
     * one that is about to get it could be removed.
     */
    function underWay() {
      const { activeElement, body } = document;
      return moving && (activeElement ?? body) === body;
    }
    function draw() {
      if (done) {
        return;
      }
      if (drawing || underWay()) {
        schedule();
        return;
      }
      drawing = true;
      if (updated) {
        updated = false;
        follow();
      }
      for (let pass = 0, changed = true; pass < 3 && changed; pass++) {
        if (wanted !== undefined) {
          root.scrollTop = tops[wanted];
        }
        // Not laid out yet: enough rows for most screens.
        const height = root.clientHeight || 600;
        const first = Math.max(0, at(root.scrollTop) - spare);
        const last = Math.min(count - 1, at(root.scrollTop + height) + spare);
        for (const row of rows.values()) {
          // The row that has focus stays, wherever the list is scrolled.
          const kept = holds(row) || busy(row);
          if (!kept && (row.index < first || row.index > last)) {
            remove(row);
          } else if (row.stale && !waits(row)) {
            renew(row);
          }
        }
        for (let index = first; index <= last; index++) {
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
      if (root.clientHeight) {
        wanted = undefined;
      }
      drawing = false;
    }
    function schedule() {
      if (!scheduled) {
        scheduled = true;
        // Drawing inside the observer would report a resize loop.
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
    root.addEventListener('scroll', draw, { passive: true });

    /** Draw the rows that had to wait for the user. */
    function catchUp() {
      if ([...rows.values()].some(row => row.stale && !waits(row))) {
        draw();
      }
    }
    const listening = new AbortController();
    const on = (
      target: EventTarget,
      types: string[],
      listener: (event: Event) => void
    ) => {
      for (const type of types) {
        target.addEventListener(type, listener, {
          capture: true,
          passive: true,
          signal: listening.signal,
        });
      }
    };
    // In the window too, as the focus can come from anywhere. What happens in a
    // shadow root that the list is in is not always told outside.
    for (const target of [window, root]) {
      on(
        target,
        ['pointerdown', 'mousedown', 'keydown', 'change', 'blur', 'focusout'],
        event => {
          if (removing) {
            // Some browsers report that a control loses the focus when it is
            // removed. The user has not left it.
            event.stopImmediatePropagation();
          } else if (!moving) {
            moving = true;
            setTimeout(() => {
              moving = false;
              catchUp();
            });
          }
        }
      );
    }
    on(root, ['pointerdown', 'keydown'], event => {
      const target = event.target as Element;
      if (
        event.type === 'pointerdown' ||
        (event as KeyboardEvent).key === ' '
      ) {
        pressed = [...rows.values()].find(row => row.element.contains(target));
      }
      const control = target.closest('label')?.control ?? target;
      opened = control.matches(pickers) ? control : undefined;
    });
    on(root, ['change'], () => (opened = undefined));
    // The press has arrived. What its listeners change is drawn at once, so that
    // they find it, and a panel that they open knows the control to go back to.
    on(root, ['click', 'auxclick', 'contextmenu', 'change'], event => {
      const target = (event.composedPath()[0] as Element).closest(
        `label,${controls}`
      );
      const isBox = target?.matches(boxes);
      // A label still has to click its control, and a box to report its change.
      const goesOn = isBox || (target as HTMLLabelElement | null)?.control;
      if (event.type === 'change' ? isBox : event.type !== 'click' || !goesOn) {
        pressed = undefined;
        moving = false;
      }
    });
    on(window, ['pointerup', 'pointercancel', 'keyup', 'blur'], event => {
      if (pressed && (event.type !== 'blur' || event.target === window)) {
        // Where no click follows.
        setTimeout(() => {
          pressed = undefined;
          catchUp();
        });
      }
    });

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
      updated = true;
      draw();
    };
    root.scrollToIndex = index => {
      if (underWay()) {
        // WebKit scrolls to the control in the frame after it got the focus.
        requestAnimationFrame(() =>
          requestAnimationFrame(() => root.scrollToIndex(index))
        );
      } else if (!done && count) {
        wanted = Math.max(0, Math.min(Math.trunc(index) || 0, count - 1));
        draw();
      }
    };
    const release = lifetime.add(() => {
      done = true;
      observer?.disconnect();
      listening.abort();
      root.removeEventListener('scroll', draw);
      for (const row of rows.values()) {
        remove(row);
      }
    }, 'virtual list');
    root.dispose = () => release.dispose();
    root.update(options.count);
    return root;
  };
}
