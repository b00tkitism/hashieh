import { topModal } from './toasts';

export type CloseReason = 'escape' | 'backdrop' | 'button' | 'back';

export type Layer = {
  dialog: HTMLElement;
  /** Leaves the page usable, which then keeps the focus and its events. */
  popover: boolean;
  /** Where the user was when the popover opened, such as an editor. */
  origin?: Element | null;
  onKeyDown(event: KeyboardEvent): void;
  requestClose(reason: CloseReason): void;
  /** Whether closing may ask the user something first. */
  asks(): boolean;
  /** A close check has not answered yet. */
  asking?: boolean;
  /** The user was last working in it. The focus may be nowhere since. */
  used?: boolean;
  /** Where the focus was when closing was refused. */
  refused?: Element | null;
};

const appDialog = '[role="dialog"],[role="alertdialog"]';
const appLayer = `${appDialog},[role="menu"],[role="listbox"]`;

// Open panels, oldest first. The keys and clicks that concern a popover have
// to be found among those of the page. A panel can also be above a dialog of
// the app, which listens on the document as if nothing could be above it.
const layers: Layer[] = [];
// The app dialogs and menus that were open before each panel.
const below = new WeakMap<Layer, Set<Element>>();
const popovers = () => layers.filter(layer => layer.popover);

// A modal dialog above a popover makes it inert until the dialog closes.
function isReachable({ dialog }: Layer) {
  const modal = topModal();
  return !modal || modal.contains(dialog);
}

// In a dialog of the app that opened after the panel, and so is above it.
function isAbove(target: Node, layer: Layer, kind = appDialog) {
  const dialog = target instanceof Element ? target.closest(kind) : null;
  return !!dialog && !below.get(layer)?.has(dialog);
}

const layerOf = (target: Node) =>
  layers.findLastIndex(({ dialog }) => dialog.contains(target));

/** The popover that may answer a key pressed in the page or in a panel. */
function answering(event: KeyboardEvent) {
  if (event.defaultPrevented) {
    return undefined;
  }
  // Only what is above the panel in use. The panel itself comes after that.
  const layer = layers
    .slice(layerOf(event.target as Node) + 1)
    .findLast(item => item.popover);
  return layer && isReachable(layer) ? layer : undefined;
}

// Dialogs of the app answer Escape on the document, before anything in them
// or above them. Hide the key from there, and show it from the next element.
let hidden: KeyboardEvent | undefined;
const setKey = (event: KeyboardEvent, value: string) =>
  Object.defineProperty(event, 'key', { value, configurable: true });

function answer(event: KeyboardEvent, layer = answering(event)) {
  layer?.onKeyDown(event);
  if (layer && event.defaultPrevented) {
    event.stopImmediatePropagation();
  }
}

function onKeyDown(event: KeyboardEvent) {
  hidden = undefined;
  const target = event.target as Node;
  const popover = answering(event);
  const origin =
    popover && (target === document.body || popover.origin?.contains(target));
  if (event.key !== 'Escape') {
    // Typing in another part of the app has nothing to do with it.
    if (origin) {
      answer(event, popover);
    }
    return;
  }
  if (event.defaultPrevented) {
    return;
  }
  if (
    layerOf(target) >= 0 ||
    origin ||
    (popover &&
      target instanceof Element &&
      target.closest(`editor-host,${appDialog}`) &&
      !isAbove(target, popover))
  ) {
    setKey(event, 'Unidentified');
    hidden = event;
    return;
  }
  // Nothing in the topmost panel has the focus.
  const modal = topModal();
  const layer = popover
    ? undefined
    : layers.find(({ dialog }) => dialog === modal);
  if (layer) {
    layer.onKeyDown(event);
    event.stopImmediatePropagation();
  }
}

function showKey(event: KeyboardEvent) {
  if (event === hidden) {
    setKey(event, 'Escape');
  }
}

// A menu of the editor leaves the focus in the text and uses the key there.
// The editor itself and the app listen on the document, where every Escape is
// used up. So a popover answers between the two.
function onEscape(event: KeyboardEvent) {
  if (event === hidden) {
    answer(event);
  }
}

// Escape in a control that had no use for it, such as a field of the app.
function onUnusedKeyDown(event: KeyboardEvent) {
  const popover = event.key === 'Escape' ? answering(event) : undefined;
  if (popover && !isAbove(event.target as Node, popover)) {
    popover.onKeyDown(event);
  }
}

function onFocusIn({ target }: FocusEvent) {
  const index = layerOf(target as Node);
  layers.forEach((layer, i) => {
    if (i === index) {
      layer.used = true;
    } else if (i > index && !isAbove(target as Node, layer, appLayer)) {
      layer.used = false;
    }
  });
}

/**
 * Whether the user is busy with a panel, or with something that belongs to it.
 * The place of a panel is often the caret, which goes away meanwhile.
 */
export function isInUse(layer: Layer) {
  const now = document.activeElement ?? document.body;
  return (
    !!layer.asking ||
    !!layer.used ||
    pressing ||
    layer.refused === now ||
    layerOf(now) >= layers.indexOf(layer) ||
    isAbove(now, layer, appLayer) ||
    !isReachable(layer)
  );
}

// A modal dialog of the app takes the focus back when it moves elsewhere. For
// listeners in the page, let it move to that dialog and no further.
function onFocusOut(event: FocusEvent) {
  const from = event.target;
  const to = event.relatedTarget;
  if (
    from instanceof Element &&
    to instanceof Node &&
    popovers().some(
      ({ dialog }) => dialog.contains(to) && !dialog.contains(from)
    )
  ) {
    const dialog = from.closest(appDialog);
    if (dialog && !dialog.contains(to)) {
      Object.defineProperty(event, 'relatedTarget', { value: dialog });
    }
  }
}

// An anchor that follows the selection finds the one in the panel itself, or in
// a panel above it, as soon as the user presses or selects something there.
function isOwnSelection(box: DOMRect, layer: Layer) {
  const node = document.getSelection()?.anchorNode;
  const index = node ? layerOf(node) : -1;
  if (index < 0 || index < layers.indexOf(layer)) {
    return false;
  }
  const panel = layers[index].dialog.getBoundingClientRect();
  return (
    box.left >= panel.left &&
    box.right <= panel.right &&
    box.top >= panel.top &&
    box.bottom <= panel.bottom
  );
}

// The popovers above the one that was pressed, or all of them.
function outside(event: Event) {
  const path = event.composedPath();
  if (
    path.some(
      node =>
        node instanceof Element && node.classList.contains('affine-ext-toasts')
    )
  ) {
    return [];
  }
  const open = popovers();
  const index = open.findLastIndex(({ dialog }) => path.includes(dialog));
  return open
    .slice(index + 1)
    .filter(isReachable)
    .reverse();
}

const dismiss = (items: Layer[]) => {
  for (const item of items) {
    if (layers.includes(item)) {
      item.requestClose('backdrop');
    }
  }
};

// A press goes on after pointerdown and pointerup: it moves the focus and ends
// with a click. A question that opened before that would lose its focus, or be
// answered by the click. So ask once the press is over.
let pressed: Layer[] = [];
let pressing = false;
let released = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function forget() {
  clearTimeout(timer);
  pressed = [];
  pressing = false;
  released = false;
}
function ask() {
  const items = pressed.filter(isReachable);
  forget();
  dismiss(items);
}
const dismissSilent = () => dismiss(pressed.filter(item => !item.asks()));

function onPointerDown(event: PointerEvent) {
  forget();
  pressing = true;
  pressed = outside(event);
  // A touch may be the start of a scroll. The browser cancels the pointer then.
  if (event.pointerType !== 'touch') {
    dismissSilent();
  }
}
function onPointerUp(event: PointerEvent) {
  if (pressing) {
    clearTimeout(timer);
    dismissSilent();
    released = true;
    // Not every press ends with a click. After a touch it can take a while.
    timer = setTimeout(ask, event.pointerType === 'mouse' ? 0 : 500);
  }
}
function onClick() {
  if (released) {
    ask();
  }
}

const events = {
  keydown: onKeyDown,
  focusin: onFocusIn,
  focusout: onFocusOut,
  pointerdown: onPointerDown,
  pointerup: onPointerUp,
  pointercancel: forget,
  click: onClick,
};

function listen(change: 'addEventListener' | 'removeEventListener') {
  const root = document.documentElement;
  for (const [name, listener] of Object.entries(events)) {
    window[change](name, listener as EventListener, true);
  }
  window[change]('keydown', onUnusedKeyDown as EventListener);
  root[change]('keydown', showKey as EventListener, true);
  root[change]('keydown', onEscape as EventListener);
}

export function openLayer(layer: Layer) {
  const { dialog } = layer;
  if (!layers.length) {
    listen('addEventListener');
  }
  below.set(layer, new Set(document.querySelectorAll(appLayer)));
  // The page behind a modal panel cannot be used.
  layer.used = !layer.popover;
  layers.push(layer);
  dialog.addEventListener('keydown', event => {
    event.stopPropagation();
    const above = event.key === 'Escape' ? answering(event) : undefined;
    (above ?? layer).onKeyDown(event);
  });
  if (layer.popover) {
    for (const name of ['focusin', 'focusout']) {
      dialog.addEventListener(name, event => event.stopPropagation());
    }
  }
  return () => {
    const index = layers.indexOf(layer);
    if (index < 0) {
      return;
    }
    layers.splice(index, 1);
    if (!layers.length) {
      forget();
      listen('removeEventListener');
    }
  };
}

/**
 * Keep a dialog next to a place on the page. Scrolling, canvas gestures,
 * typing and layout can all move that place, and only some of them send an
 * event, so read it once per frame. Hidden pages have no frames.
 */
export function follow({
  layer,
  header,
  body,
  first,
  place,
  lost,
  keep,
}: {
  layer: Layer;
  header: HTMLElement;
  body: HTMLElement;
  /** The place before the panel opened, which can take the caret from it. */
  first: DOMRect | undefined;
  place(): DOMRect | undefined;
  lost(): void;
  /** Stay put when the place is lost while the panel is in use. */
  keep: boolean;
}) {
  const { dialog, popover } = layer;
  let frame = 0;
  let previous = '';
  let failing = 0;
  // The page can be between two states when the frame starts. A place that
  // stays unknown is gone.
  function read() {
    if (!frame) {
      return first;
    }
    try {
      const box = place() ?? undefined;
      failing = 0;
      return box;
    } catch (error) {
      if (!failing) {
        failing = performance.now();
        console.error('Panel anchor failed', error);
      }
      return performance.now() - failing < 1000 ? null : undefined;
    }
  }
  function layout() {
    const box = read();
    if (box === null) {
      return true;
    }
    if (!box) {
      if (keep && frame && isInUse(layer)) {
        return true;
      }
      lost();
      return false;
    }
    // An empty line has a caret without a rectangle.
    if (!box.top && !box.left && !box.width && !box.height) {
      return true;
    }
    if (isOwnSelection(box, layer)) {
      return true;
    }
    layer.refused = undefined;
    const focused = dialog.contains(document.activeElement);
    const width = window.innerWidth;
    const height = window.innerHeight;
    const view = window.visualViewport;
    const unscaled = view && Math.abs(view.scale - 1) < 0.01;
    // Without the part that an on-screen keyboard covers.
    const top = unscaled ? view.offsetTop : 0;
    const bottom = unscaled ? top + view.height : height;
    const wanted = Math.min(380, header.offsetHeight + body.scrollHeight);
    const state = [
      box.left,
      box.top,
      box.right,
      box.bottom,
      width,
      height,
      top,
      bottom,
      dialog.offsetWidth,
      wanted,
      focused,
    ].join();
    if (state === previous) {
      return true;
    }
    previous = state;
    const below = bottom - box.bottom - 20;
    const above = box.top - top - 20;
    const space = Math.max(below, above);
    const away =
      box.bottom < top || box.top > bottom || box.right < 0 || box.left > width;
    const anchored = popover || (width > 640 && space >= 225 && !away);
    dialog.classList.toggle('ext-anchored', anchored);
    dialog.classList.toggle('ext-away', popover && away && !focused);
    if (!anchored) {
      return true;
    }
    const down = below >= (popover ? wanted : 380) || below >= above;
    const start =
      getComputedStyle(dialog).direction === 'rtl'
        ? box.right - dialog.offsetWidth
        : box.left;
    const limit = (value: number, min: number, max: number) =>
      Math.max(min, Math.min(value, max));
    const set = (name: string, value: string) =>
      dialog.style.setProperty(`--panel-${name}`, value);
    set('left', `${limit(start, 12, width - dialog.offsetWidth - 12)}px`);
    set(
      'top',
      down ? `${limit(box.bottom + 8, top + 8, bottom - 128)}px` : 'auto'
    );
    set(
      'bottom',
      down ? 'auto' : `${limit(height - box.top + 8, 8, height - top - 128)}px`
    );
    set(
      'space',
      `${limit(Math.floor(down ? below : above), 120, bottom - top)}px`
    );
    return true;
  }
  const tick = () => {
    if (layout()) {
      frame = window.requestAnimationFrame(tick);
    }
  };
  tick();
  return () => window.cancelAnimationFrame(frame);
}
