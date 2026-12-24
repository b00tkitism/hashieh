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
/** How far a row is looked for that rows were added or removed above. */
const farthest = 100;
/** Disabled ones too, so that the others keep their places. */
const controls =
  'a[href],button,input,select,textarea,[tabindex],[contenteditable]';
/** Fields whose caret can be neither read nor set. */
const blind = [
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
  'number',
  'email',
]
  .map(type => `input[type=${type}]`)
  .join();
const valid = (count: unknown) =>
  Number.isSafeInteger(count) && (count as number) >= 0;

/** Where the label is among the hints. */
const labelHint = 2;
/** What may tell a control from others like it. */
const hints = (control: Element) => [
  control.id,
  control.getAttribute('name'),
  // Not of a field, whose content is what the user types into it.
  control.matches('a,button') &&
    (control.getAttribute('aria-label') || control.textContent),
];

/** The elements of a row with an ID. Not those of a drawing, as in an icon. */
const identified = (row: Element) =>
  [...row.querySelectorAll('[id]')].filter(
    element => element instanceof HTMLElement && !!element.id
  );
const builtAs = (row: Element) =>
  identified(row)
    .map(element => element.tagName)
    .join();

const focusIn = (node: Node) => (node.getRootNode() as Document).activeElement;

/** The selection that sees into the shadow root that an element may be in. */
const selectionAt = (element: Node) =>
  (element.getRootNode() as Partial<Document>).getSelection?.() ??
  getSelection();

/** Elements that start a line of their own. */
const block = /^(div|p|li|h[1-6]|blockquote|pre)$/;

/**
 * A place in editable text: the characters before it, and the lines started
 * since the last of them. A new line character, a line break and a block
 * element start a line alike, so that the place is found again in content that
 * the plugin has written another way. Where a character comes next at the start
 * of a line, the place is before it, however many lines the new content has.
 */
type Place = readonly [characters: number, lines: number, leads: boolean];

/** Every place where the caret can be in editable content, in order. */
function places(
  element: HTMLElement,
  visit: (
    node: Node,
    offset: number,
    characters: number,
    lines: number,
    /** A character of the same text comes next. */
    leads: boolean
  ) => void
) {
  let characters = 0;
  let started = 0;
  /** The line has content, so the start or end of a block ends it. */
  let open = false;
  /** After a break that ends a line with content but starts none to see. */
  let after = 0;
  const here = (node: Node, offset: number, leads = false) =>
    visit(node, offset, characters, started + after, leads);
  const content = () => {
    characters++;
    started = 0;
    open = true;
  };
  const boundary = () => {
    after = 0;
    if (open) {
      started++;
      open = false;
    }
  };
  /** A break at the end of its block only holds the line open. */
  const lineBreak = (last: boolean) => {
    if (last) {
      after = open ? 1 : 0;
      open = true;
    } else {
      started++;
      open = false;
    }
  };
  /** `last` says that nothing follows the node in its block. */
  const walk = (node: Node, last: boolean) => {
    if (node.nodeType === 3) {
      const { data } = node as Text;
      for (let offset = 0; offset < data.length; offset++) {
        const isBreak = data[offset] === '\n';
        here(node, offset, !isBreak);
        if (isBreak) {
          lineBreak(last && offset === data.length - 1);
        } else {
          content();
        }
      }
      here(node, data.length);
    } else if (node.nodeName === 'BR') {
      lineBreak(last);
    } else if (node.nodeName === 'IMG') {
      content();
    } else if (node.nodeType === 1) {
      const own = block.test((node as Element).localName) && node !== element;
      const children = [...node.childNodes];
      // Not comments, or the empty texts that editing leaves behind.
      const end = children.findLastIndex(
        child => child.nodeType === 1 || !!(child as Text).data
      );
      if (own) {
        boundary();
      }
      for (const [index, child] of children.entries()) {
        here(node, index);
        if (child.nodeType !== 8) {
          walk(child, index >= end && (own || last));
        }
      }
      here(node, children.length);
      if (own) {
        boundary();
      }
    }
  };
  walk(element, true);
}

/** Where the selection in editable text starts and ends. */
function textSelection(element: HTMLElement) {
  const selection = element.isContentEditable ? selectionAt(element) : null;
  const at = (node: Node | null, offset: number) => {
    if (!node || !element.contains(node)) {
      return undefined;
    }
    // The places at a line break or an image are those in its parent.
    if (node.nodeName === 'BR' || node.nodeName === 'IMG') {
      const parent = node.parentNode as Node;
      offset = [...parent.childNodes].indexOf(node as ChildNode);
      node = parent;
    }
    let found: Place | undefined;
    places(element, (other, index, characters, lines, leads) => {
      if (other === node && index === offset) {
        found = [characters, lines, false];
      }
      // Not at the end of a text, where the caret stays. The character that
      // comes next is found at the place or after it.
      if (
        leads &&
        found?.[0] === characters &&
        found[1] === lines &&
        (!characters || lines > 0)
      ) {
        found = [characters, lines, true];
      }
    });
    return found;
  };
  const anchor = selection && at(selection.anchorNode, selection.anchorOffset);
  const focus = selection && at(selection.focusNode, selection.focusOffset);
  return anchor && focus ? ([anchor, focus] as const) : undefined;
}

function selectText(element: HTMLElement, ends: readonly [Place, Place]) {
  const beforeBreak = ([node, offset]: [Node, number]) =>
    node.childNodes[offset]?.nodeName === 'BR';
  const point = ([characters, started, leading]: Place): [Node, number] => {
    /** A point at the place itself. In a text where one is. */
    let exact: [Node, number] | undefined;
    /** For content that has changed: the last points before the place. */
    let text: [Node, number] | undefined;
    let other: [Node, number] = [element, 0];
    let before: [Node, number] | undefined;
    places(element, (node, offset, c, lines, leads) => {
      const next: [Node, number] = [node, offset];
      if (leading && leads && c === characters) {
        before = next;
      }
      const inText = node.nodeType === 3;
      // Not from the end of one text to the start of the next. Else before the
      // line break of an empty line, or as deep in it as can be.
      const better =
        !exact ||
        (exact[0].nodeType !== 3 &&
          (inText ||
            (!beforeBreak(exact) &&
              (beforeBreak(next) ||
                (exact[0] !== node && exact[0].contains(node))))));
      if (c < characters || (c === characters && lines < started)) {
        if (inText) {
          text = next;
        } else {
          other = next;
        }
      } else if (c === characters && lines === started && better) {
        exact = next;
      }
    });
    return before ?? exact ?? text ?? other;
  };
  selectionAt(element)?.setBaseAndExtent(...point(ends[0]), ...point(ends[1]));
}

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
  const before = alike(row);
  const place = before.indexOf(held);
  // Only what told it apart from the others can find it again.
  const known = (place < 0 ? [] : hints(held)).map(
    (hint, kind) =>
      before.filter(other => hints(other)[kind] === hint).length === 1 && hint
  );
  const { selectionStart, selectionEnd, selectionDirection } = held;
  const text = textSelection(held);

  return (next: HTMLElement) => {
    const found = place < 0 ? [] : alike(next);
    let control = found[place];
    // An ID or a name that is new with each drawing tells nothing.
    for (const [kind, hint] of known.entries()) {
      // With as many controls as before, the place says more than a label,
      // which a button that is pressed may take from its neighbour.
      if (!hint || (kind === labelHint && found.length === before.length)) {
        continue;
      }
      const same = found.filter(other => hints(other)[kind] === hint);
      if (same.length === 1) {
        control = same[0];
        break;
      }
    }
    control?.focus({ preventScroll: true });
    if (!control || !next.contains(focusIn(next))) {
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
    } else if (text) {
      selectText(control, text);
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
    /** The control that had the focus last. */
    let had: EventTarget | null = null;
    /** The focus is on its way from a control to another one. */
    let leaving = false;
    let pressed = false;
    let removing = false;
    /** A redraw that waits until the focus has arrived. */
    let waiting: { count: number; show?: number } | undefined;
    /** A field that a new one cannot take over from, which the user types into. */
    let typing: EventTarget | undefined;
    /** Its row is not drawn anew while the user is at it. */
    let stale = false;
    /** IDs that have been there again after their row was drawn anew. */
    const lasting = new Set<string>();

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
      // Some browsers report that a field loses the focus when it is removed.
      const nested = removing;
      removing = true;
      row.remove();
      removing = nested;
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
      const activeElement = focusIn(root);
      for (const [index, row] of rows) {
        if (row.contains(activeElement)) {
          return index;
        }
      }
      return undefined;
    }

    /** The IDs of the drawn rows, each with its row if only one has it. */
    function identities() {
      const owners = new Map<string, HTMLElement | null>();
      for (const row of rows.values()) {
        for (const { id } of identified(row)) {
          owners.set(id, owners.has(id) && owners.get(id) !== row ? null : row);
        }
      }
      return owners;
    }
    /**
     * The IDs that other rows built like `row` have, each at the place where
     * `row` has one of its own. Whether they stay tells whether those do.
     */
    function counterparts(
      row: HTMLElement,
      owners: Map<string, HTMLElement | null>
    ) {
      const own = identified(row).map(({ id }) => owners.get(id) === row);
      const form = builtAs(row);
      return [...rows.values()]
        .filter(other => other !== row && builtAs(other) === form)
        .flatMap(other =>
          identified(other)
            .filter(({ id }, place) => own[place] && owners.get(id) === other)
            .map(({ id }) => id)
        );
    }
    /** The nearest row to `from` that `matches`, drawn or not. */
    function search(
      matches: (row: HTMLElement) => boolean,
      from: number,
      reach: number,
      skip?: number
    ) {
      for (let step = 0; step <= reach; step++) {
        for (const index of step ? [from - step, from + step] : [from]) {
          if (index < 0 || index >= count || index === skip) {
            continue;
          }
          const row = rows.get(index);
          if (matches(row ?? add(index))) {
            return index;
          }
          if (!row) {
            remove(index);
          }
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
        // Not one that a redraw which waits is about to take out.
        const end = Math.min(last, (waiting?.count ?? count) - 1);
        for (let index = first; index <= end; index++) {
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

    function arrive() {
      const redraw = waiting;
      // Not under the pointer: a button that is replaced is not clicked.
      if (!redraw || pressed) {
        return;
      }
      leaving = false;
      root.update();
    }
    const on = (type: string, listener: (event: Event) => void) =>
      root.addEventListener(type, listener, true);
    function left({ target }: Event) {
      // Not where the focus stays, as on Enter.
      if (
        !removing &&
        target !== root &&
        target === had &&
        target !== focusIn(root)
      ) {
        leaving = true;
        setTimeout(() => (leaving = false));
      }
    }
    on('focus', event => (had = event.target));
    on('change', left);
    on('blur', left);
    on('focusout', ({ target }) => {
      // The focus stays in the field while the whole window is left.
      if (!removing && target !== focusIn(root)) {
        typing = undefined;
        if (stale) {
          root.update();
        }
      }
    });
    on('keydown', event => {
      const { key } = event as KeyboardEvent;
      const field = event.target as HTMLElement;
      // A browser that does not say where the caret is in a shadow root.
      const unseen = field.isContentEditable && !textSelection(field);
      if (key === 'Enter' && !unseen) {
        typing = undefined;
        setTimeout(() => stale && root.update());
      } else if (
        !/^(Tab|Escape|Shift|Control|Alt|Meta|CapsLock)$/.test(key) &&
        (unseen || field.matches(blind))
      ) {
        typing = field;
      }
    });
    // A new field would not have what an input method has composed so far.
    on('compositionstart', event => (typing = event.target ?? undefined));
    on('compositionend', () => {
      typing = undefined;
      setTimeout(() => stale && root.update());
    });
    on('pointerdown', () => {
      // A picker or a stepper is not typing.
      typing = undefined;
      pressed = true;
      const page = root.ownerDocument;
      const up = () => {
        pressed = false;
        page.removeEventListener('pointerup', up, true);
        page.removeEventListener('pointercancel', up, true);
        // After the click.
        setTimeout(arrive);
      };
      page.addEventListener('pointerup', up, true);
      page.addEventListener('pointercancel', up, true);
    });

    // Without a count, the one that was asked for last.
    root.update = (next = waiting?.count ?? count) => {
      if (done) {
        return;
      }
      if (!valid(next)) {
        throw new PluginError('invalid', 'The count must be a whole number');
      }
      const keep = focused();
      // As the focus moves, no control has it to keep it in, and the one that
      // is about to get it must not be removed.
      if (keep === undefined && leaving) {
        if (!waiting) {
          setTimeout(arrive);
        }
        waiting = { ...waiting, count: next };
        return;
      }
      const show = waiting?.show;
      waiting = undefined;
      const held = keep === undefined ? undefined : rows.get(keep);
      const active = focusIn(root) as HTMLInputElement;
      const before = count;
      // What tells the item of the held row from the others.
      const owners = held ? identities() : new Map<string, HTMLElement>();
      const own = [...owners].flatMap(([id, row]) => (row === held ? id : []));
      const peers = held ? counterparts(held, owners) : [];
      // A new field of this kind would begin at its first part or with the
      // caret at its end, and the next key would write there.
      stale = next === count && typing === active && !!held?.contains(active);
      let restore = held && !stale ? holdFocus(held, active) : undefined;
      for (const index of rows.keys()) {
        if (!stale || index !== keep) {
          remove(index);
        }
      }
      count = next;
      sizes = Array.from(
        { length: count },
        (_, index) => sizes[index] ?? estimate(index)
      );
      place(0);
      draw();
      if (held && keep !== undefined && count) {
        // Where the item is now, if rows were added or removed above it.
        const found = own.length
          ? search(
              row => identified(row).some(({ id }) => own.includes(id)),
              keep,
              Math.min(Math.abs(count - before), farthest) + spare,
              stale ? keep : undefined
            )
          : undefined;
        if (stale && found !== undefined) {
          // The field that is typed into is at another item now.
          stale = false;
          restore = holdFocus(held, active);
          remove(keep);
          draw();
        }
        const index = found ?? Math.min(keep, count - 1);
        const row = rows.get(index) ?? add(index);
        row.style.top = `${tops[index]}px`;
        if (!stale) {
          const now = identities();
          // The next key must not act on another item than the one that is
          // gone. IDs that are new with each drawing do not tell that.
          const gone =
            found === undefined &&
            (peers.some(id => now.has(id)) || own.some(id => lasting.has(id)));
          for (const id of owners.keys()) {
            if (now.has(id)) {
              lasting.add(id);
            }
          }
          if (gone) {
            row.focus({ preventScroll: true });
          } else {
            restore?.(row);
          }
        }
      }
      if (show !== undefined) {
        root.scrollToIndex(show);
      }
    };
    root.scrollToIndex = index => {
      // Once the rows that the plugin has asked for are there.
      if (waiting) {
        waiting.show = index;
        return;
      }
      if (done || !count) {
        return;
      }
      wanted = Math.max(0, Math.min(Math.trunc(index) || 0, count - 1));
      draw();
    };
    const release = lifetime.add(() => {
      done = true;
      waiting = undefined;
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
