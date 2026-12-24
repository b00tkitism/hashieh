// ctx.ui.controls.virtualList: a list of any length that only has elements for
// the rows near what shows.
import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import { invoke, type Lifetime } from './lifetime';

export type VirtualListOptions = {
  label?: string;
  count: number;
  estimateSize: number | ((index: number) => number);
  render(index: number): HTMLElement;
  release?(element: HTMLElement, index: number): unknown;
};
export type VirtualList = HTMLDivElement & {
  update(count?: number): void;
  scrollToIndex(index: number): void;
  dispose(): void;
};

/** Rows that are drawn before and after those that show. */
const spare = 4;
/** Disabled ones too, so that the others keep their places. */
const controls =
  'a[href],button,input,select,textarea,[tabindex],[contenteditable]';
const valid = (count: unknown) =>
  Number.isSafeInteger(count) && (count as number) >= 0;

/** What may tell a control from others like it. */
const hints = (control: Element) => [
  control.id,
  control.getAttribute('name'),
  // Not of a field, whose content is what the user types into it.
  control.matches('a,button') &&
    (control.getAttribute('aria-label') || control.textContent),
];

/**
 * Remember where in a row the focus is, to give it to the same control and
 * place of the caret in the row that is drawn in its stead. Never to another
 * control, which the next key would then act on.
 */
function holdFocus(row: HTMLElement, held: HTMLInputElement) {
  const alike = (from: HTMLElement) =>
    [...from.querySelectorAll<HTMLInputElement>(controls)].filter(
      control =>
        control.tagName === held.tagName &&
        control.getAttribute('type') === held.getAttribute('type')
    );
  const place = alike(row).indexOf(held);
  const known = place < 0 ? [] : hints(held);
  const { selectionStart, selectionEnd, selectionDirection } = held;

  return (next: HTMLElement) => {
    const found = place < 0 ? [] : alike(next);
    let control = found[place];
    // An ID or a name that is new with each drawing tells nothing.
    for (const [kind, hint] of known.entries()) {
      const same = found.filter(other => hint && hints(other)[kind] === hint);
      if (same.length === 1) {
        control = same[0];
        break;
      }
    }
    control?.focus({ preventScroll: true });
    if (!control || !next.contains(document.activeElement)) {
      next.focus({ preventScroll: true });
    } else if (typeof selectionStart === 'number') {
      control.setSelectionRange(
        selectionStart,
        selectionEnd,
        selectionDirection ?? undefined
      );
    } else if (control.type === 'number' || control.type === 'email') {
      // They have no selection to set. A new value puts the caret at its end.
      const { value } = control;
      control.value = '';
      control.value = value;
    } else if (control.isContentEditable) {
      getSelection()?.selectAllChildren(control);
      getSelection()?.collapseToEnd();
    }
  };
}

export function virtualLists(lifetime: Lifetime) {
  return function virtualList(options: VirtualListOptions): VirtualList {
    lifetime.assertActive();
    const { estimateSize, render } = options ?? {};
    if (
      !valid(options?.count) ||
      typeof render !== 'function' ||
      !(typeof estimateSize === 'function' || estimateSize > 0)
    ) {
      throw new PluginError(
        'invalid',
        'A virtual list needs a count, a positive estimateSize and render'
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
    const rows = new Map<number, HTMLElement>();
    let wanted: number | undefined;
    let scheduled = false;
    let done = false;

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

    function remove(index: number) {
      const row = rows.get(index);
      if (!row) {
        return;
      }
      rows.delete(index);
      observer?.unobserve(row);
      row.remove();
      const element = row.firstElementChild as HTMLElement | null;
      if (element && options.release) {
        invoke(() => options.release?.(element, index), 'Row release failed');
      }
    }
    function add(index: number) {
      const row = document.createElement('div');
      row.className = 'ext-virtual-row';
      row.tabIndex = -1;
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-setsize', String(count));
      row.setAttribute('aria-posinset', String(index + 1));
      invoke(() => {
        const element = render(index);
        if (element instanceof Node) {
          row.append(element);
        }
      }, 'Row render failed');
      // In the order of the list, so that Tab goes through it in order, and
      // without moving a row that has focus.
      let next: number | undefined;
      for (const other of rows.keys()) {
        if (other > index && (next === undefined || other < next)) {
          next = other;
        }
      }
      if (next === undefined) {
        list.append(row);
      } else {
        rows.get(next)?.before(row);
      }
      rows.set(index, row);
      observer?.observe(row);
      return row;
    }
    /** The row that has focus stays, wherever the list is scrolled. */
    function focused() {
      const { activeElement } = document;
      for (const [index, row] of rows) {
        if (row.contains(activeElement)) {
          return index;
        }
      }
      return undefined;
    }

    /** Take the real height of the drawn rows. Returns whether one changed. */
    function measure() {
      let first: number | undefined;
      let above = 0;
      for (const [index, row] of rows) {
        const height = row.offsetHeight;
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
      for (let pass = 0; pass < 3; pass++) {
        const keep = focused();
        if (wanted !== undefined) {
          root.scrollTop = tops[wanted];
        }
        // Not laid out yet: enough rows for most screens.
        const height = root.clientHeight || 600;
        const first = Math.max(0, at(root.scrollTop) - spare);
        const last = Math.min(count - 1, at(root.scrollTop + height) + spare);
        for (const index of rows.keys()) {
          if (index !== keep && (index < first || index > last)) {
            remove(index);
          }
        }
        for (let index = first; index <= last; index++) {
          if (!rows.has(index)) {
            add(index);
          }
        }
        for (const [index, row] of rows) {
          row.style.top = `${tops[index]}px`;
        }
        if (!measure()) {
          break;
        }
        for (const [index, row] of rows) {
          row.style.top = `${tops[index]}px`;
        }
      }
      if (root.clientHeight) {
        wanted = undefined;
      }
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

    root.update = (next = count) => {
      if (done) {
        return;
      }
      if (!valid(next)) {
        throw new PluginError('invalid', 'The count must be a whole number');
      }
      const keep = focused();
      const held = keep === undefined ? undefined : rows.get(keep);
      const restore =
        held && holdFocus(held, document.activeElement as HTMLInputElement);
      for (const index of rows.keys()) {
        remove(index);
      }
      count = next;
      sizes = Array.from(
        { length: count },
        (_, index) => sizes[index] ?? estimate(index)
      );
      place(0);
      draw();
      if (keep !== undefined && count) {
        const index = Math.min(keep, count - 1);
        const row = rows.get(index) ?? add(index);
        row.style.top = `${tops[index]}px`;
        restore?.(row);
      }
    };
    root.scrollToIndex = index => {
      if (done || !count) {
        return;
      }
      wanted = Math.max(0, Math.min(Math.trunc(index) || 0, count - 1));
      draw();
    };
    const release = lifetime.add(() => {
      done = true;
      observer?.disconnect();
      root.removeEventListener('scroll', draw);
      for (const index of rows.keys()) {
        remove(index);
      }
    }, 'virtual list');
    root.dispose = () => release.dispose();
    root.update(options.count);
    return root;
  };
}
