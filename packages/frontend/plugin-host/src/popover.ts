import { topModal } from './toasts';

export type CloseReason = 'escape' | 'backdrop' | 'button' | 'back';

type Layer = {
  dialog: HTMLElement;
  /** Where the user was when the popover opened, such as an editor. */
  origin: Element | null | undefined;
  onKeyDown(event: KeyboardEvent): void;
  requestClose(reason: CloseReason): void;
};

// Open popovers, oldest first. The page keeps the focus and its events, so
// the keys and clicks that concern a popover have to be found among them.
const layers: Layer[] = [];
let touched: Layer[] = [];

// A modal dialog above a popover makes it inert until the dialog closes.
function isReachable({ dialog }: Layer) {
  const modal = topModal();
  return !modal || modal.contains(dialog);
}

function onKeyDown(event: KeyboardEvent) {
  const layer = layers.at(-1);
  const target = event.target as Node;
  if (
    !layer ||
    event.defaultPrevented ||
    layers.some(({ dialog }) => dialog.contains(target)) ||
    // Typing in another part of the app has nothing to do with it.
    (target !== document.body && !layer.origin?.contains(target)) ||
    !isReachable(layer)
  ) {
    return;
  }
  layer.onKeyDown(event);
  if (event.defaultPrevented) {
    event.stopImmediatePropagation();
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
  const pressed = layers.findLastIndex(({ dialog }) => path.includes(dialog));
  return layers
    .slice(pressed + 1)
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

function onPointerDown(event: PointerEvent) {
  const items = outside(event);
  if (event.pointerType === 'touch') {
    // This may be the start of a scroll. The browser cancels the pointer then.
    touched = items;
  } else {
    dismiss(items);
  }
}
function onPointerUp() {
  dismiss(touched);
  touched = [];
}
function onPointerCancel() {
  touched = [];
}

const events = {
  keydown: onKeyDown,
  pointerdown: onPointerDown,
  pointerup: onPointerUp,
  pointercancel: onPointerCancel,
};

export function openLayer(layer: Layer) {
  if (!layers.length) {
    for (const [name, listener] of Object.entries(events)) {
      window.addEventListener(name, listener as EventListener, true);
    }
  }
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index < 0) {
      return;
    }
    layers.splice(index, 1);
    if (!layers.length) {
      touched = [];
      for (const [name, listener] of Object.entries(events)) {
        window.removeEventListener(name, listener as EventListener, true);
      }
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
  function layout() {
    const box = place();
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
