import { I18n } from '@affine/i18n';
import type { EditorHost } from '@blocksuite/affine/std';

import { endComposition, isPlainText, untilDrawn } from './caret';
import { PluginError } from './errors';
import { endingHere, lineBefore, replaceTyped } from './input-rules';
import {
  accepts,
  checkFunction,
  checkOptions,
  type DocHandle,
  Ordered,
  type Owner,
  type Page,
  refuseCells,
  type Registered,
  type TextRange,
} from './input-shared';
import { copy } from './json';
import { abortable, assertSynchronous } from './lifetime';
import { follow, type Layer, openLayer } from './popover';
import type { Target } from './targets';
import { topModal } from './toasts';
import type { WorkspaceBinding } from './workspace';

export type Item = {
  title: string;
  description?: string;
  icon?: string;
  /** What replaces the text without `apply`. The default is the title. */
  text?: string;
};
export type CompletionOptions<T extends Item> = {
  trigger: string | RegExp;
  flavours?: string[];
  priority?: number;
  provide(
    query: string,
    context: { signal: AbortSignal; selection: Target }
  ): readonly T[] | Promise<readonly T[]>;
  apply?(item: T, context: { doc: DocHandle; range: TextRange }): void;
};
type Provider = Registered<
  Pick<CompletionOptions<Item>, 'provide' | 'apply'> & {
    find(line: string): { start: number; query: string } | undefined;
    /** A search with spaces ends when it finds nothing. */
    spaces: boolean;
  }
>;
type Search = {
  provider: Provider;
  range: TextRange;
  query: string;
  /** The text from the trigger to the caret. */
  text: string;
  abort: AbortController;
  /** Undefined until the plugin has answered. */
  items?: readonly Item[];
};
type Row = { search: Search; item: Item };
/** A key that was pressed while the list waited for its items. */
type Held = {
  key: string;
  event: KeyboardEvent | InputEvent;
  target: EventTarget | null;
};

const maxItems = 100;
const maxQuery = 100;
/** How long the last list, and keys for it, wait for the plugin's answer. */
const patience = 200;
/** How long a key waits for the item that the one before it has taken. */
const writingTime = 500;
// AFFiNE opens its own menus for these.
const taken = ['/', '@', '[[', '【【'];

const style = `
.affine-ext-completions {
  position: fixed;
  z-index: 2147483000;
  box-sizing: border-box;
  inset: var(--panel-top) auto var(--panel-bottom) var(--panel-left);
  width: min(320px, calc(100vw - 24px));
  max-height: min(320px, var(--panel-space));
  overflow: auto;
  overscroll-behavior: contain;
  padding: 4px;
  border: 1px solid var(--affine-v2-layer-insideBorder-border, #8884);
  border-radius: var(--affine-popover-radius, 8px);
  background: var(--affine-v2-layer-background-overlayPanel, Canvas);
  color: var(--affine-v2-text-primary, CanvasText);
  box-shadow: var(--affine-menu-shadow, 0 8px 32px #0002);
  font: 400 14px/1.5 var(--affine-font-family, system-ui);
  user-select: none;
}
.affine-ext-completions.ext-away { visibility: hidden }
.affine-ext-completions[aria-busy='true'] { opacity: 0.7 }
.affine-ext-completions [role='option'] {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 8px;
  border-radius: 4px;
  cursor: pointer;
}
.affine-ext-completions [aria-selected='true'] {
  background: var(--affine-v2-layer-background-hoverOverlay, #8882);
}
.affine-ext-completions span { min-width: 0; overflow-wrap: anywhere }
.affine-ext-completions small {
  display: block;
  color: var(--affine-v2-text-secondary, #777);
}
.affine-ext-completions svg { flex: none }
.affine-ext-completions [role='status'] {
  padding: 4px 8px;
  overflow-wrap: anywhere;
  color: var(--affine-v2-text-secondary, #777);
}
@media (pointer: coarse) {
  .affine-ext-completions [role='option'] { min-height: 44px }
}
@media (forced-colors: active) {
  .affine-ext-completions [aria-selected='true'] { outline: 2px solid Highlight }
}
`;

// A match cannot swallow a native trigger, including the second bracket
// of one that began a character before the match.
const overlapsMenu = (line: string, start: number) =>
  taken.some(own => {
    const at = line.lastIndexOf(own);
    // A word-only regular expression may start after the trigger. Cover
    // the whole current token while the native menu is still opening.
    return (
      at >= 0 &&
      (at + own.length >= start ||
        !/\s/u.test(line.slice(at + own.length, start)))
    );
  });

// Native queries can include several words. While a picker owns the active
// editor, no ordinary completion receives even a suffix of its query.
export const hasPicker = (note: EditorHost) =>
  Array.from(
    note.ownerDocument.querySelectorAll<
      HTMLElement & {
        context?: { std?: { host?: EditorHost } };
      }
    >(
      'affine-linked-doc-popover,affine-mobile-linked-doc-menu,affine-slash-menu'
    )
  ).some(menu => menu.context?.std?.host === note);

export function completionMatcher(trigger: string | RegExp): Provider['find'] {
  if (trigger instanceof RegExp) {
    const expression = endingHere(trigger);
    return line => {
      const match = expression.exec(line);
      // A regular expression does not grant ownership of a built-in trigger.
      return match?.[0] && !overlapsMenu(line, match.index)
        ? { start: match.index, query: match[1] ?? match[0] }
        : undefined;
    };
  }
  if (typeof trigger !== 'string' || !trigger.trim() || trigger.length > 20) {
    throw new PluginError(
      'invalid',
      'Expected a trigger of 1 to 20 characters'
    );
  }
  if (overlapsMenu(trigger, 0)) {
    throw new PluginError('conflict', `AFFiNE uses ${trigger} itself`);
  }
  return line => {
    const start = line.lastIndexOf(trigger);
    const query = line.slice(start + trigger.length);
    return start < 0 ||
      overlapsMenu(line, start) ||
      // 10:30 is no search for 30.
      /[\p{L}\p{N}]$/u.test(line.slice(0, start)) ||
      /^\s/.test(query) ||
      query.length > maxQuery
      ? undefined
      : { start, query };
  };
}

function checkItems(items: unknown): readonly Item[] {
  if (
    !Array.isArray(items) ||
    !items.every(
      item =>
        typeof item?.title === 'string' &&
        [item.description, item.icon, item.text].every(value =>
          ['undefined', 'string'].includes(typeof value)
        )
    )
  ) {
    throw new PluginError('invalid', 'Expected a list of items with a title');
  }
  return items.slice(0, maxItems);
}

const listKeys = new Set(['ArrowDown', 'ArrowUp', 'Enter', 'Tab']);
const isArrow = (key: string) => key.startsWith('Arrow');
/**
 * These do nothing by themselves. What an input method or an on-screen keyboard
 * makes of a key follows as text or as a composition.
 */
const silentKeys = new Set([
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'Meta',
  'CapsLock',
  'Process',
  'Unidentified',
]);

const place = ({ docId, blockId, offset }: TextRange) =>
  [docId, blockId, offset].join();

/**
 * Suggestions beside the caret while the user types.
 *
 * As long as the list is on the screen, arrows, Enter and Tab belong to it. The
 * last list can stay while the plugins look for new items. Keys then wait too,
 * and act on the new items in the order in which they came.
 *
 * Without an item, Enter and Tab do what they do in a note without a list, and
 * end the list. That is so when there is no answer in time, when it is empty,
 * and while the list only says that it is loading. An arrow that has waited then
 * does nothing. As soon as one plugin has items, they can be taken, although
 * another one is still loading.
 *
 * Any other key, text or press comes after the keys that wait: these are used
 * up first, without an item.
 */
export class Completions {
  private readonly providers = new Ordered<Provider>();
  private note?: EditorHost;
  private searches: Search[] = [];
  /** Where the user has closed the list, until that text is gone. */
  private readonly dismissed = new Set<string>();
  private list?: List;
  private timer?: ReturnType<typeof setTimeout>;
  /** There was no answer in time. */
  private late = false;
  private readonly held: Held[] = [];
  private isSettling = false;
  /** The chosen item is being put into the text. */
  private writing?: Promise<void>;
  /** An input is on its way into the text, which takes a while on Android. */
  private expecting = false;
  private frame = 0;
  /** The caret moves while an item is put into the text. */
  private accepting = false;

  constructor(
    private readonly page: () => Page | undefined,
    binding: WorkspaceBinding
  ) {
    binding.closed.subscribe(() => {
      this.held.length = 0;
      this.close();
    });
  }

  get any() {
    return this.providers.all.length > 0;
  }

  add(options: CompletionOptions<Item>, owner: Owner) {
    const { trigger, provide, apply } = options;
    checkFunction(provide, 'provide');
    if (apply !== undefined) {
      checkFunction(apply, 'apply');
    }
    const checked = checkOptions(options);
    refuseCells(checked);
    const { lifetime } = owner;
    const provider: Provider = {
      ...checked,
      owner,
      find: completionMatcher(trigger),
      spaces: typeof trigger === 'string',
      provide: lifetime.timed('editor:completion', (query, context) =>
        provide(query, context)
      ),
      apply:
        apply &&
        lifetime.timed('editor:completion.apply', (item, context) =>
          apply(item, context)
        ),
    };
    const remove = this.providers.add(provider);
    return () => {
      remove();
      this.drop(search => search.provider === provider);
    };
  }

  /** The text will change, so the items are no longer those for it. */
  expect() {
    if (this.list) {
      this.expecting = true;
      this.wait();
    }
  }

  /** The text before the caret has changed. */
  typed(note: EditorHost) {
    this.expecting = false;
    if (!this.accepting) {
      this.update(note, true);
    }
  }

  /** The caret can be elsewhere now, or the text can have changed. */
  moved() {
    if (this.note && !this.frame) {
      // The text field learns of the new caret after the editor does.
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        if (this.note && !this.accepting && !this.expecting) {
          this.update(this.note, false);
        }
      });
    }
  }

  private update(note: EditorHost, typed: boolean) {
    const page = this.page();
    const caret = page?.caret(note, true);
    if (
      !page ||
      !caret?.at.writable ||
      !page.hasFocus(note) ||
      hasPicker(note)
    ) {
      this.close();
      return;
    }
    const { start, line } = lineBefore(caret.text, caret.offset);
    const found: Search[] = [];
    const seen = new Set<string>();
    for (const provider of this.providers.all) {
      const match = accepts(provider, [caret.at]) && provider.find(line);
      if (!match) {
        continue;
      }
      const range: TextRange = {
        docId: caret.at.doc,
        blockId: caret.id,
        flavour: caret.at.flavour,
        offset: start + match.start,
        length: line.length - match.start,
      };
      const at = place(range);
      seen.add(at);
      const { query } = match;
      const previous = this.searches.find(
        search => search.provider === provider && place(search.range) === at
      );
      if (previous?.query === query) {
        found.push(previous);
        continue;
      }
      const searching = provider.spaces && /\s/.test(query);
      if (
        this.dismissed.has(at) ||
        // Only typing opens a list, and only at a new word.
        (!previous && (!typed || searching)) ||
        (previous?.items?.length === 0 && searching) ||
        !isPlainText(note, range.blockId, range.offset, range.length)
      ) {
        continue;
      }
      found.push({
        provider,
        range,
        query,
        text: line.slice(match.start),
        abort: new AbortController(),
      });
    }
    for (const at of this.dismissed) {
      if (!seen.has(at)) {
        this.dismissed.delete(at);
      }
    }
    const started = found.filter(search => !this.searches.includes(search));
    if (started.length && !typed) {
      // Not by typing, so the keys that wait were meant for another text.
      this.settle();
      if (!this.note) {
        return;
      }
    }
    this.searches
      .filter(search => !found.includes(search))
      .forEach(({ abort }) => abort.abort());
    this.searches = found;
    this.note = note;
    if (!found.length) {
      this.close();
      return;
    }
    started.forEach(search => this.start(search, caret.at));
    if (started.length) {
      this.stopWaiting();
    }
    if (started.length || !this.list?.ready) {
      this.show();
    }
  }

  private start(search: Search, selection: Target) {
    const { provider, query, abort } = search;
    const { lifetime } = provider.owner;
    const signal = AbortSignal.any([abort.signal, lifetime.signal]);
    const answer = (items: readonly Item[]) => {
      // An answer to an older question is not shown.
      if (!signal.aborted && this.searches.includes(search)) {
        search.items = items;
        this.show();
      }
    };
    (async () =>
      abortable(
        signal,
        Promise.resolve(
          provider.provide(query, { signal, selection: copy(selection) })
        )
      ))()
      .then(items => answer(checkItems(items)))
      .catch(error => {
        if (!signal.aborted) {
          if (error instanceof PluginError && error.code === 'invalid') {
            lifetime.report('editor:completion', error);
          }
          answer([]);
        }
      });
  }

  private wait() {
    this.list?.wait();
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      if (this.expecting && this.note) {
        this.expecting = false;
        this.update(this.note, false);
      } else {
        this.late = true;
        this.show();
      }
    }, patience);
  }

  private stopWaiting() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.late = false;
  }

  private show() {
    const { note, searches } = this;
    const page = this.page();
    const isWaiting = searches.some(({ items }) => !items);
    const rows = searches.flatMap(search =>
      (search.items ?? []).map((item): Row => ({ search, item }))
    );
    if (isWaiting && !this.late && !rows.length) {
      // Answers often come at once. The last list stays until then, so that it
      // does not flicker, but nothing in it can be chosen.
      this.wait();
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!page || !note || (!rows.length && !isWaiting)) {
      this.list?.close();
      this.list = undefined;
      this.settle();
      return;
    }
    const { range } = searches[0];
    this.list ??= new List(
      note,
      () => {
        const at = this.searches[0]?.range ?? range;
        const caret = page.caret(note, true);
        return caret
          ? page.rects(note, {
              ...caret.at,
              id: at.blockId,
              offset: at.offset,
              length: 0,
            })[0]
          : undefined;
      },
      row => this.choose(row),
      () => this.dismiss(),
      event => this.onKeyDown(event)
    );
    this.list.show(rows, isWaiting);
    this.settle();
  }

  private onKeyDown(event: KeyboardEvent) {
    const { key, ctrlKey, metaKey, altKey, shiftKey } = event;
    if (silentKeys.has(key)) {
      return;
    }
    const isPlain =
      !event.isComposing && !ctrlKey && !metaKey && !altKey && !shiftKey;
    if (isPlain && listKeys.has(key)) {
      if (this.press(key, event)) {
        event.preventDefault();
      }
      return;
    }
    this.settle();
    if (isPlain && key === 'Escape') {
      this.dismiss();
      event.preventDefault();
    }
  }

  /** Whether the list takes a key, now or when its items come. */
  press(key: string, event: Held['event']) {
    const { note } = this;
    if (note && !this.expecting && this.page()?.caret(note, true)) {
      // The caret can have moved in this frame.
      this.update(note, false);
    }
    if (!this.list) {
      return false;
    }
    if (this.list.ready) {
      return this.use(key);
    }
    // Enter and Tab end the list, so an arrow after them is not for it.
    if (isArrow(key) && this.held.some(held => !isArrow(held.key))) {
      this.settle();
      return false;
    }
    this.held.push({ key, event, target: event.target });
    return true;
  }

  /** Do what a key does in the list. False if there is no item for it. */
  private use(key: string) {
    const row = this.list?.active;
    if (isArrow(key)) {
      this.list?.step(key === 'ArrowDown' ? 1 : -1);
    } else if (row) {
      this.choose(row);
    } else {
      this.close();
    }
    return !!row;
  }

  /**
   * Let the keys that wait act on what there is now. Each one waits until the
   * page shows what the last one did. That takes no longer than until the next
   * listener or event, unless an input method still composes the text.
   */
  settle() {
    if (this.held.length && !this.isSettling) {
      this.isSettling = true;
      this.useHeld()
        .catch(console.error)
        .finally(() => {
          this.isSettling = false;
        });
    }
  }

  private async useHeld() {
    for (let next = this.held.shift(); next; next = this.held.shift()) {
      const { key, event, target } = next;
      if (this.use(key)) {
        await this.writing;
      } else if (
        !isArrow(key) &&
        target &&
        // Another field may have the focus by now, and the key is not for it.
        target === document.activeElement
      ) {
        giveBack(event, target);
        await untilDrawn();
      }
    }
  }

  private choose({ search, item }: Row) {
    const { note } = this;
    const page = this.page();
    const { provider, range, text } = search;
    const { owner, apply } = provider;
    this.close();
    if (!page || !note) {
      return;
    }
    this.accepting = true;
    // The note does not have a word yet that is being composed.
    const hasText = () =>
      note.store
        .getBlock(range.blockId)
        ?.model.text?.yText.toString()
        .slice(range.offset, range.offset + range.length) === text;
    const write = (doc: DocHandle) => {
      if (apply) {
        assertSynchronous(apply(item, { doc, range: { ...range } }), 'apply');
      } else {
        doc.replaceText(
          range.blockId,
          range.offset,
          range.length,
          item.text ?? item.title,
          { inherit: 'left' }
        );
      }
    };
    const written = endComposition(note, hasText)
      .then(() => replaceTyped(page, note, range, text, owner, write))
      .then(() => untilDrawn())
      .catch(error => owner.lifetime.report('editor:completion', error));
    this.writing = Promise.race([
      written,
      new Promise<void>(resolve => setTimeout(resolve, writingTime)),
    ]).finally(() => {
      this.accepting = false;
    });
  }

  private dismiss() {
    this.searches.forEach(({ range }) => this.dismissed.add(place(range)));
    this.close();
  }

  private drop(isGone: (search: Search) => boolean) {
    const gone = this.searches.filter(isGone);
    if (gone.length) {
      gone.forEach(({ abort }) => abort.abort());
      this.searches = this.searches.filter(search => !gone.includes(search));
      this.show();
    }
  }

  close() {
    this.stopWaiting();
    this.expecting = false;
    this.searches.forEach(({ abort }) => abort.abort());
    this.searches = [];
    this.note = undefined;
    this.list?.close();
    this.list = undefined;
    this.settle();
  }
}

/** Let the note have a key that the list has kept from it. */
function giveBack(event: Held['event'], target: EventTarget) {
  if (event instanceof InputEvent) {
    target.dispatchEvent(new InputEvent(event.type, event));
  } else if (
    target.dispatchEvent(new KeyboardEvent(event.type, event)) &&
    event.key === 'Enter'
  ) {
    // What the browser makes of the key if no block does anything with it.
    target.dispatchEvent(
      new InputEvent('beforeinput', {
        inputType: 'insertParagraph',
        bubbles: true,
        cancelable: true,
        composed: true,
      })
    );
  }
}

let lists = 0;

/** A listbox that leaves the focus in the text. */
export class List<R extends { item: Item; search: unknown } = Row> {
  private readonly dialog = document.createElement('div');
  private readonly body = document.createElement('div');
  private readonly id = `affine-ext-completions-${++lists}`;
  private readonly focused = document.activeElement;
  private readonly attributes: [string, string | null][];
  private readonly stop: () => void;
  private rows: R[] = [];
  private index = 0;
  /** Whether its items are those for the text. */
  ready = false;

  constructor(
    note: Element,
    position: () => DOMRect | undefined,
    private readonly choose: (row: R) => void,
    dismiss: () => void,
    onKeyDown: (event: KeyboardEvent) => void
  ) {
    const { dialog, body, focused, id } = this;
    dialog.className = 'affine-ext-completions';
    const css = document.createElement('style');
    css.textContent = style;
    body.id = id;
    body.setAttribute('role', 'listbox');
    body.setAttribute('aria-label', I18n['com.affine.plugins.suggestions']());
    dialog.append(css, body);
    // A press must not take the focus, which also closes on-screen keyboards.
    dialog.addEventListener('pointerdown', event => event.preventDefault());
    dialog.addEventListener('mousedown', event => event.preventDefault());
    this.attributes = [
      'aria-controls',
      'aria-activedescendant',
      'aria-autocomplete',
    ].map(name => [name, focused?.getAttribute(name) ?? null]);
    focused?.setAttribute('aria-controls', id);
    focused?.setAttribute('aria-autocomplete', 'list');
    (topModal() ?? document.body).append(dialog);
    const layer: Layer = {
      dialog,
      popover: true,
      origin: note,
      onKeyDown,
      requestClose: dismiss,
      asks: () => false,
    };
    const closeLayer = openLayer(layer);
    const unfollow = follow({
      layer,
      header: css,
      body,
      first: position(),
      place: position,
      lost: dismiss,
      keep: false,
    });
    this.stop = () => {
      unfollow();
      closeLayer();
    };
  }

  /** The item that Enter takes. */
  get active(): R | undefined {
    return this.ready ? this.rows[this.index] : undefined;
  }

  wait() {
    this.ready = false;
    // Nothing on the screen can be chosen now.
    this.focused?.removeAttribute('aria-activedescendant');
    this.dialog.setAttribute('aria-busy', 'true');
  }

  show(rows: R[], isWaiting: boolean, advisory?: string) {
    // More answers keep what the user has moved to.
    const last: R | undefined = this.rows[this.index];
    this.rows = rows;
    this.index = Math.max(
      rows.findIndex(
        ({ search, item }) => search === last?.search && item === last.item
      ),
      0
    );
    this.ready = true;
    this.dialog.removeAttribute('aria-busy');
    const options = rows.map(({ item }, index) => {
      const option = document.createElement('div');
      option.id = `${this.id}-${index}`;
      option.setAttribute('role', 'option');
      if (item.icon) {
        option.append(glyph(item.icon));
      }
      const label = document.createElement('span');
      label.dir = 'auto';
      label.textContent = item.title;
      if (item.description) {
        const description = document.createElement('small');
        description.dir = 'auto';
        description.textContent = item.description;
        label.append(description);
      }
      option.append(label);
      option.addEventListener('pointermove', () => this.move(index, false));
      option.addEventListener('click', () => {
        const row = this.ready ? this.rows[index] : undefined;
        if (row) {
          this.choose(row);
        }
      });
      return option;
    });
    this.body.replaceChildren(...options);
    this.dialog.querySelector('[role=status]')?.remove();
    if (advisory || isWaiting) {
      const status = document.createElement('div');
      status.setAttribute('role', 'status');
      status.dir = 'auto';
      this.dialog.append(status);
      status.textContent = advisory ?? I18n['com.affine.loading']();
    }
    this.move(this.index);
    // Validation by itself has no suggestions and should never announce
    // or take keys as an empty listbox.
    if (advisory && !rows.length) {
      this.body.hidden = true;
      this.restoreAttributes();
    } else if (this.body.hidden) {
      this.body.hidden = false;
      this.focused?.setAttribute('aria-controls', this.id);
      this.focused?.setAttribute('aria-autocomplete', 'list');
    }
  }

  private move(index: number, scroll = true) {
    this.index = index;
    [...this.body.children].forEach((option, i) => {
      option.setAttribute('aria-selected', String(i === index));
      if (i === index && scroll) {
        option.scrollIntoView({ block: 'nearest' });
      }
    });
    const option = this.body.children[index];
    if (option) {
      this.focused?.setAttribute('aria-activedescendant', option.id);
    } else {
      this.focused?.removeAttribute('aria-activedescendant');
    }
  }

  step(by: 1 | -1) {
    const { length } = this.rows;
    if (this.active) {
      this.move((this.index + by + length) % length);
    }
  }

  close() {
    this.stop();
    this.dialog.remove();
    this.restoreAttributes();
  }

  private restoreAttributes() {
    for (const [name, value] of this.attributes) {
      if (value === null) {
        this.focused?.removeAttribute(name);
      } else {
        this.focused?.setAttribute(name, value);
      }
    }
  }
}

function glyph(path: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const shape = document.createElementNS(svg.namespaceURI, 'path');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24',
    width: '20',
    height: '20',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.75',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  })) {
    svg.setAttribute(name, value);
  }
  shape.setAttribute('d', path);
  svg.append(shape);
  return svg;
}
