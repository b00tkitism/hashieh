import { topModal } from './toasts';

export type CloseReason = 'escape' | 'backdrop' | 'button' | 'back';

type Layer = {
  dialog: HTMLElement;
  /** Leaves the page usable, which then keeps the focus and its events. */
  popover: boolean;
  /** Where the user was when the popover opened, such as an editor. */
  origin?: Element | null;
  onKeyDown(event: KeyboardEvent): void;
  requestClose(reason: CloseReason): void;
  /** Whether closing may ask the user something first. */
  asks(): boolean;
};

const appDialog = '[role="dialog"],[role="alertdialog"]';

// Open panels, oldest first. The keys and clicks that concern a popover have
// to be found among those of the page. A panel can also be above a dialog of
// the app, which listens on the document as if nothing could be above it.
const layers: Layer[] = [];
// The app dialogs that were open before each panel.
const below = new WeakMap<Layer, Set<Element>>();
const popovers = () => layers.filter(layer => layer.popover);

// A modal dialog above a popover makes it inert until the dialog closes.
function isReachable({ dialog }: Layer) {
  const modal = topModal();
  return !modal || modal.contains(dialog);
}

// In a dialog of the app that opened after the popover, and so is above it.
function isAbove(target: Node, layer: Layer) {
  const dialog = target instanceof Element ? target.closest(appDialog) : null;
  return !!dialog && !below.get(layer)?.has(dialog);
}

/** The popover that may answer a key pressed in the page. */
function answering(event: KeyboardEvent) {
  const open = popovers();
  const layer = open.at(-1);
  return layer &&
    !event.defaultPrevented &&
    !open.some(({ dialog }) => dialog.contains(event.target as Node)) &&
    isReachable(layer)
    ? layer
    : undefined;
}

let hidden: KeyboardEvent | undefined;
const setKey = (event: KeyboardEvent, value: string) =>
  Object.defineProperty(event, 'key', { value, configurable: true });

function onKeyDown(event: KeyboardEvent) {
  const target = event.target as Node;
  const escape = event.key === 'Escape';
  const popover = answering(event);
  if (
    popover &&
    // Typing in another part of the app has nothing to do with it.
    (target === document.body ||
      popover.origin?.contains(target) ||
      // An editor uses up every Escape, and a dialog below closes with it, so
      // they cannot have this one first.
      (escape &&
        target instanceof Element &&
        target.closest(`editor-host,${appDialog}`) &&
        !isAbove(target, popover)))
  ) {
    popover.onKeyDown(event);
    if (event.defaultPrevented) {
      event.stopImmediatePropagation();
    }
    return;
  }
  if (!escape || event.defaultPrevented) {
    return;
  }
  const inside = layers.findLast(({ dialog }) => dialog.contains(target));
  if (inside) {
    // Radix answers Escape on the document, before the panel that has it, and
    // closes the dialog below. Hide the key on the way to the panel.
    setKey(event, 'Unidentified');
    hidden = event;
    return;
  }
  // Nothing in the topmost panel has the focus.
  const modal = topModal();
  const layer = layers.find(({ dialog }) => dialog === modal);
  if (layer) {
    layer.onKeyDown(event);
    event.stopImmediatePropagation();
  }
}

// Escape in a control that had no use for it, such as a field of the app.
function onUnusedKeyDown(event: KeyboardEvent) {
  const popover = event.key === 'Escape' ? answering(event) : undefined;
  if (popover && !isAbove(event.target as Node, popover)) {
    popover.onKeyDown(event);
  }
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
let released = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function forget() {
  clearTimeout(timer);
  pressed = [];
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
  pressed = outside(event);
  // A touch may be the start of a scroll. The browser cancels the pointer then.
  if (event.pointerType !== 'touch') {
    dismissSilent();
  }
}
function onPointerUp(event: PointerEvent) {
  if (pressed.length) {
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
  focusout: onFocusOut,
  pointerdown: onPointerDown,
  pointerup: onPointerUp,
  pointercancel: forget,
  click: onClick,
};

export function openLayer(layer: Layer) {
  const { dialog } = layer;
  if (!layers.length) {
    for (const [name, listener] of Object.entries(events)) {
      window.addEventListener(name, listener as EventListener, true);
    }
    window.addEventListener('keydown', onUnusedKeyDown);
  }
  below.set(layer, new Set(document.querySelectorAll(appDialog)));
  layers.push(layer);
  dialog.addEventListener(
    'keydown',
    event => {
      if (event === hidden) {
        hidden = undefined;
        setKey(event, 'Escape');
      }
    },
    true
  );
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
      for (const [name, listener] of Object.entries(events)) {
        window.removeEventListener(name, listener as EventListener, true);
      }
      window.removeEventListener('keydown', onUnusedKeyDown);
    }
  };
}

/**
 * Keep a dialog next to a place on the page. Scrolling, canvas gestures,
 * typing and layout can all move that place, and only some of them send an
 * event, so read it once per frame. Hidden pages have no frames.
 */
export function follow({
  dialog,
  header,
  body,
  popover,
  place,
  lost,
  keep,
}: {
  dialog: HTMLElement;
  header: HTMLElement;
  body: HTMLElement;
  popover: boolean;
  place(): DOMRect | undefined;
  lost(): void;
  /** Stay put when the place is lost while the focus is inside. */
  keep: boolean;
}) {
  let frame = 0;
  let previous = '';
  let known = false;
  let failing = 0;
  // The page can be between two states when the frame starts. A place that
  // stays unknown is gone. The first failure is for whoever opens the panel.
  function read() {
    try {
      const box = place() ?? undefined;
      failing = 0;
      return box;
    } catch (error) {
      if (!frame) {
        throw error;
      }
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
    const focused = dialog.contains(document.activeElement);
    if (!box) {
      if (keep && known && focused) {
        return true;
      }
      lost();
      return false;
    }
    // An empty line has a caret without a rectangle.
    if (!box.top && !box.left && !box.width && !box.height) {
      return true;
    }
    known = true;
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
