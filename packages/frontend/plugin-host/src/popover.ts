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
  /** Places in the panel that an anchor may have read at the last selection. */
  places?: DOMRect[];
  /** When it opened. A key pressed before that is not meant to close it. */
  opened?: number;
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

// The target of an event can also be the window.
const nodeOf = (target: EventTarget | null | undefined) =>
  target && 'nodeType' in target ? (target as Node) : null;
const elementOf = (target: EventTarget | null | undefined) => {
  const node = nodeOf(target);
  return node?.nodeType === 1 ? (node as Element) : node?.parentElement;
};

// In a dialog of the app that opened after the panel, and so is above it.
function isAbove(target: Node, layer: Layer, kind = appDialog) {
  const dialog = elementOf(target)?.closest(kind);
  return !!dialog && !below.get(layer)?.has(dialog);
}

// Messages lie above every panel and belong to none of them.
const isMessage = (target: EventTarget | null | undefined) =>
  !!elementOf(target)?.closest('.affine-ext-toasts');

const layerOf = (target: EventTarget | null) => {
  const node = nodeOf(target);
  return node
    ? layers.findLastIndex(({ dialog }) => dialog.contains(node))
    : -1;
};

/** In the panel, or in something above it that is not the page. */
const isPart = (target: Node, layer: Layer) =>
  isMessage(target) ||
  layerOf(target) >= layers.indexOf(layer) ||
  isAbove(target, layer, appLayer);

/** The popovers above the panel in use, or above the page, newest first. */
const popoversAbove = (event: KeyboardEvent) =>
  layers
    .slice(layerOf(event.target) + 1)
    .filter(layer => layer.popover && isReachable(layer))
    .reverse();

/** The popover that Escape in the page or in a panel would close. */
const answering = (event: KeyboardEvent) =>
  event.defaultPrevented
    ? undefined
    : popoversAbove(event).find(
        ({ opened = 0 }) => !(event.timeStamp <= opened)
      );

// Enter and Space press what has the focus. One that has been down since before
// must not do so in a panel that it opened or that came back into use: the user
// has not seen what it would answer there. Holds where the last press began.
const presses = new Map<string, { at?: Layer; open: Layer[] }>();
const isPress = ({ key }: KeyboardEvent) => key === 'Enter' || key === ' ';

function isLeftOver(event: KeyboardEvent) {
  if (!isPress(event)) {
    return false;
  }
  const at = layers[layerOf(event.target)];
  if (event.type === 'keydown' && !event.repeat) {
    presses.set(event.key, { at, open: [...layers] });
  }
  return !!at && presses.get(event.key)?.at !== at;
}
function onKeyPress(event: KeyboardEvent) {
  if (isLeftOver(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}
function onKeyUp(event: KeyboardEvent) {
  if (isLeftOver(event)) {
    event.preventDefault();
  }
  presses.delete(event.key);
}

// Dialogs of the app answer Escape on the document, before anything in them
// or above them. Hide the key from there, and show it from the next element.
let hidden: KeyboardEvent | undefined;
const setKey = (event: KeyboardEvent, value: string) =>
  Object.defineProperty(event, 'key', { value, configurable: true });

// Offer a key to one popover after the other, until one of them uses it.
function answer(event: KeyboardEvent, items: Layer[]) {
  for (const layer of items) {
    if (event.defaultPrevented) {
      return;
    }
    if (layers.includes(layer)) {
      layer.onKeyDown(event);
      if (event.defaultPrevented) {
        event.stopImmediatePropagation();
      }
    }
  }
}

function onKeyDown(event: KeyboardEvent) {
  hidden = undefined;
  if (isLeftOver(event)) {
    event.preventDefault();
    event.stopImmediatePropagation();
    return;
  }
  const target = nodeOf(event.target);
  // Typing in another part of the app has nothing to do with a popover.
  const isOrigin = ({ origin }: Layer) =>
    target === document.body || !!origin?.contains(target);
  if (event.key !== 'Escape') {
    const known = isPress(event)
      ? (presses.get(event.key)?.open ?? [])
      : layers;
    answer(
      event,
      popoversAbove(event).filter(
        layer => isOrigin(layer) && known.includes(layer)
      )
    );
    return;
  }
  if (event.defaultPrevented) {
    return;
  }
  const popover = answering(event);
  if (
    layerOf(target) >= 0 ||
    (popover &&
      (isOrigin(popover) ||
        (target instanceof Element &&
          target.closest(`editor-host,${appDialog}`) &&
          !isAbove(target, popover))))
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
  const popover = event === hidden ? answering(event) : undefined;
  if (popover) {
    answer(event, [popover]);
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
  const index = layerOf(target);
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
  const node = document.getSelection()?.anchorNode;
  return (
    !!layer.asking ||
    !!layer.used ||
    pressing ||
    layer.refused === now ||
    isPart(now, layer) ||
    // Reading a message. Its text takes the selection but not the focus.
    (!!node && now.contains(node) && isMessage(node)) ||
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

// An anchor that follows the selection or the focus finds the one in the panel
// itself, or in something above it, as soon as the user works there. These are
// the rectangles it can return then. Whether they lie in the panel says nothing:
// the text can be scrolled out of it or be longer, and the place that the panel
// belongs to can be under it.
function ownPlaces(layer: Layer) {
  const selection = document.getSelection();
  const selected = [selection?.anchorNode, selection?.focusNode].filter(
    node => !!node && isPart(node, layer)
  );
  let places: DOMRect[] = [];
  if (selection?.rangeCount && selected.length) {
    const range = selection.getRangeAt(0);
    const start = range.cloneRange();
    const end = range.cloneRange();
    start.collapse(true);
    end.collapse(false);
    places = [
      ...[range, start, end].map(item => item.getBoundingClientRect()),
      ...range.getClientRects(),
    ];
  }
  for (const node of [...selected, document.activeElement]) {
    let element = elementOf(node);
    while (element && isPart(element, layer)) {
      places.push(element.getBoundingClientRect());
      element = element.parentElement;
    }
  }
  return places;
}

function isOwnPlace(box: DOMRect, layer: Layer) {
  // Its edges, or a corner or side of it, such as the end of a selection.
  const near = (value: number, a: number, b: number) =>
    Math.min(Math.abs(value - a), Math.abs(value - b)) <= 1;
  return [...ownPlaces(layer), ...(layer.places ?? [])].some(
    own =>
      near(box.left, own.left, own.right) &&
      near(box.right, own.left, own.right) &&
      near(box.top, own.top, own.bottom) &&
      near(box.bottom, own.top, own.bottom)
  );
}

// A plugin can read the selection when it changes, and its text can scroll
// before the next frame. The window hears of the change first.
function onSelectionChange() {
  for (const layer of layers) {
    if (layer.places) {
      layer.places = ownPlaces(layer);
    }
  }
}

// The popovers above the one that was pressed, or all of them.
function outside(event: Event) {
  const path = event.composedPath();
  if (isMessage(path[0])) {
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
  keypress: onKeyPress,
  keyup: onKeyUp,
  selectionchange: onSelectionChange,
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
  layer.opened = performance.now();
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
      presses.clear();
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
  if (keep) {
    layer.places = [];
  }
  let frame = 0;
  let previous = '';
  let failing = 0;
  let followed = '';
  let own = '';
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
    // The callback can close the panel or stop the plugin.
    if (!layers.includes(layer)) {
      return false;
    }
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
    // A block is where it is, whatever the user selects. A callback may also
    // return what it read earlier, so its last answer keeps its meaning.
    const at = [box.left, box.top, box.right, box.bottom].join();
    if (
      keep &&
      frame &&
      at !== followed &&
      (at === own || isOwnPlace(box, layer))
    ) {
      own = at;
      return true;
    }
    followed = at;
    own = '';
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
      at,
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
