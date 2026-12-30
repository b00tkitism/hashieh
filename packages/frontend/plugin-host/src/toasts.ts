import { I18n } from '@affine/i18n';

import { PluginError } from './errors';
import { giveFocusBack, rememberItem } from './give-focus';
import { type Disposable, invoke } from './lifetime';

const icons = {
  info: 'M12 11v5m0-8.5v.1M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  success: 'm8 12.5 2.8 2.8L16 9.5M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  warning: 'M12 9.5v4m0 3v.1M12 3.5 2.5 20h19L12 3.5Z',
  error: 'm9 9 6 6m0-6-6 6M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
};

export type NotifyOptions = {
  kind?: keyof typeof icons;
  durationMs?: number | null;
  action?: { label: string; run(): unknown };
};
export type Notice = Disposable & {
  update(message: string, options?: NotifyOptions): void;
};

// The class is doubled to win over the styles of a panel that contains this.
const css = `
.affine-ext-toasts.affine-ext-toasts {
  position: fixed;
  inset: auto;
  inset-block-end: calc(16px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)));
  inset-inline-end: calc(16px + env(safe-area-inset-right, 0px));
  z-index: 2147483647;
  box-sizing: border-box;
  width: 400px;
  max-width: calc(100vw - 32px);
  height: auto;
  /* Leaves most of the window free. The rest of the messages wait for room. */
  max-height: max(60dvh, 160px);
  margin: 0;
  padding: 0;
  border: 0;
  background: none;
  overflow: visible;
  pointer-events: none;
  text-align: start;
  font: 400 14px/1.5 var(--affine-font-family, system-ui);
  -webkit-app-region: no-drag;
}
.affine-ext-toasts .ext-toast-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  box-sizing: border-box;
  max-height: inherit;
  /* Room for the shadows, which scrolling would cut off. */
  margin: -12px;
  padding: 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.affine-ext-toasts [aria-live] {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.affine-ext-toasts .ext-toast {
  --ext-kind: var(--affine-v2-icon-primary, #777);
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  box-sizing: border-box;
  padding: 10px 10px 10px 14px;
  border: 1px solid var(--affine-v2-layer-insideBorder-border, #8884);
  border-radius: 10px;
  background: var(--affine-v2-dialog-background-primary, Canvas);
  color: var(--affine-v2-text-primary, CanvasText);
  box-shadow: var(--affine-menu-shadow, 0 8px 32px #0003);
  pointer-events: auto;
}
.affine-ext-toasts:dir(rtl) .ext-toast { padding-inline: 14px 10px }
.affine-ext-toasts [data-kind=success] { --ext-kind: var(--affine-success-color, #2e9e5b) }
.affine-ext-toasts [data-kind=warning] { --ext-kind: var(--affine-warning-color, #b77a00) }
.affine-ext-toasts [data-kind=error] { --ext-kind: var(--affine-error-color, #d64545) }
.affine-ext-toasts svg { flex: none; margin-block-start: 5px; color: var(--ext-kind) }
/* The action is beside a short text, and below one that needs the width. */
.affine-ext-toasts .ext-toast-main {
  flex: 1;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  column-gap: 10px;
  min-width: 0;
}
.affine-ext-toasts .ext-toast-text {
  flex: 1 1 auto;
  min-width: 0;
  max-height: 30dvh;
  padding-block: 3px;
  overflow: auto;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}
.affine-ext-toasts.affine-ext-toasts button {
  flex: none;
  min-width: 28px;
  min-height: 28px;
  margin: 0;
  padding: 2px 8px;
  border: 0;
  border-radius: 6px;
  background: none;
  color: inherit;
  font: inherit;
  font-weight: 500;
  cursor: pointer;
}
.affine-ext-toasts.affine-ext-toasts button:hover { background: var(--affine-v2-layer-background-hoverOverlay, #8882) }
.affine-ext-toasts.affine-ext-toasts button:focus-visible { outline: 2px solid var(--affine-v2-button-primary, #1e96eb); outline-offset: -2px }
.affine-ext-toasts.affine-ext-toasts .ext-toast-action { flex: 0 1 auto; max-width: 100%; margin-inline-start: auto; overflow-wrap: anywhere }
@media (pointer: coarse), (max-width: 640px) {
  /* Clear of the page's header, its navigation, the keyboard and the buttons of a sheet. */
  .affine-ext-toasts.affine-ext-toasts {
    inset-block: calc(56px + var(--ext-toast-shift, 0px) + var(--safe-area-inset-top, env(safe-area-inset-top, 0px))) auto;
    inset-inline: 12px;
    width: auto;
    max-width: 480px;
    max-height: max(40dvh, 160px);
    margin-inline: auto;
  }
  .affine-ext-toasts.affine-ext-toasts button { min-width: 44px; min-height: 44px }
  .affine-ext-toasts svg { margin-block-start: 13px }
  .affine-ext-toasts .ext-toast-text { margin-block-start: 8px }
}
@media (prefers-reduced-motion: no-preference) {
  .affine-ext-toasts .ext-toast { animation: ext-toast .16s ease-out }
  @keyframes ext-toast { from { opacity: 0; transform: translateY(6px) } }
}`;

const isModal = (dialog: Element | null | undefined) =>
  !!dialog && dialog.matches(':modal');

/**
 * The dialog that currently makes the rest of the page inert. Elements
 * outside it may be visible in the top layer but cannot be used.
 */
export function topModal() {
  let owner = document.activeElement?.closest('dialog');
  while (owner && !isModal(owner)) {
    owner = owner.parentElement?.closest('dialog');
  }
  return (
    owner ??
    [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].findLast(
      isModal
    )
  );
}

const buttons =
  'button,a[href],summary,[role=button],[role=switch],[role=checkbox],[role=tab],[role=menuitem],[role=option],input:is([type=checkbox],[type=radio],[type=button],[type=submit],[type=reset],[type=image],[type=file],[type=color],[type=range])';
const fields = `${buttons},input:not([type=hidden]),select,textarea,[contenteditable=true]`;

/** What the user has to answer now: a dialog, a panel or a menu of the app. */
export const topDialog = () =>
  topModal() ??
  [
    ...document.querySelectorAll(
      'dialog[open],:is([role=dialog],[role=alertdialog],[role=menu])[data-state=open]'
    ),
  ].at(-1);

type Box = { left: number; top: number; right: number; bottom: number };

/** The visible parts of the controls in a dialog, without those of `except`. */
function controlBoxes(dialog: Element, selector: string, except: Element) {
  const boxes: Box[] = [];
  const views = new Map<Element, Box>();
  // What a part of the dialog cuts off cannot be pressed until it is scrolled.
  const viewOf = (element: Element | null): Box => {
    if (!element || !dialog.contains(element)) {
      return {
        left: 0,
        top: 0,
        right: window.innerWidth,
        bottom: window.innerHeight,
      };
    }
    let view = views.get(element);
    if (!view) {
      view = viewOf(element.parentElement);
      if (getComputedStyle(element).overflowY !== 'visible') {
        view = overlap(view, element.getBoundingClientRect());
      }
      views.set(element, view);
    }
    return view;
  };
  for (const control of dialog.querySelectorAll(selector)) {
    if (except.contains(control)) {
      continue;
    }
    const box = overlap(
      viewOf(control.parentElement),
      control.getBoundingClientRect()
    );
    if (box.right > box.left && box.bottom > box.top) {
      boxes.push(box);
    }
  }
  return boxes;
}

const overlap = (a: Box, b: Box): Box => ({
  left: Math.max(a.left, b.left),
  top: Math.max(a.top, b.top),
  right: Math.min(a.right, b.right),
  bottom: Math.min(a.bottom, b.bottom),
});

/** The app stops scrolling outside its own modal dialogs, on the document. */
export function keepScrolling(element: HTMLElement) {
  for (const name of ['wheel', 'touchstart', 'touchmove']) {
    element.addEventListener(name, event => event.stopPropagation(), {
      passive: true,
    });
  }
}

function region(role: 'status' | 'alert') {
  const element = document.createElement('div');
  element.setAttribute('role', role);
  element.setAttribute('aria-live', role === 'alert' ? 'assertive' : 'polite');
  // Read each new message, not the ones before it again.
  element.setAttribute('aria-atomic', 'false');
  return element;
}

// One container for every plugin and the host. It moves into the topmost
// modal dialog, because everything outside that is inert, and leaves again
// when the dialog closes, so a message never depends on who was open.
function createStack() {
  const root = document.createElement('div');
  const list = document.createElement('div');
  const style = document.createElement('style');
  const regions = { status: region('status'), alert: region('alert') };
  let announcing = 0;
  const scoped = new Map<() => void, Element | undefined>();
  let watching = false;
  root.className = 'affine-ext-toasts';
  list.className = 'ext-toast-list';
  style.textContent = css;
  root.append(style, regions.status, regions.alert, list);
  // A message is not part of the panel or menu that it covers. Keep the
  // editor's focus and selection when someone presses a button in it.
  root.addEventListener('pointerdown', event => event.stopPropagation());
  keepScrolling(root);
  root.addEventListener('mousedown', event => {
    if ((event.target as Element).closest('button')) {
      event.preventDefault();
    }
  });

  function place() {
    const parent = topModal() ?? document.body;
    if (root.parentNode === parent) {
      return;
    }
    parent.append(root);
    if (typeof root.showPopover === 'function') {
      root.popover = 'manual';
      root.showPopover();
    }
    // Moving an element resets its scroll position.
    list.scrollTop = list.scrollHeight;
  }
  // iOS moves the page up behind its keyboard without scrolling it.
  function followView() {
    const view = window.visualViewport;
    const shift = view && Math.abs(view.scale - 1) < 0.01 ? view.offsetTop : 0;
    root.style.setProperty('--ext-toast-shift', `${shift}px`);
  }
  let avoided: Element | undefined;
  let frame = 0;
  let scrolling: ReturnType<typeof setTimeout> | undefined;
  // A test can take its page away before the observer has reported the last
  // change.
  const page = window;
  function reset() {
    avoided = undefined;
    for (const name of ['inset', 'width', 'max-width', 'max-height']) {
      root.style.removeProperty(name);
    }
  }
  // The one rule for every message: it never lies over a control of the dialog
  // that waits for an answer, as long as the window has any other room.
  function avoid() {
    // Not away from under the mouse of someone who reads or is about to press
    // it. To press what is below, they have to leave it. A finger does not.
    if (
      !root.isConnected ||
      (list.matches(':hover') && window.matchMedia('(hover: hover)').matches)
    ) {
      return;
    }
    const dialog = topDialog();
    const view = window.visualViewport;
    // Without the part behind the keyboard, unless the user has zoomed in.
    const { offsetTop: start, height } =
      view && Math.abs(view.scale - 1) < 0.01
        ? view
        : { offsetTop: 0, height: window.innerHeight };
    const end = start + height;
    const isFree = (boxes: Box[]) => {
      const box = root.getBoundingClientRect();
      // Another message can have made the list too long for its new place, or
      // a keyboard has opened over it.
      return (
        box.top >= start &&
        box.bottom <= end &&
        !boxes.some(other => {
          const { left, top, right, bottom } = overlap(box, other);
          return right > left && bottom > top;
        })
      );
    };
    if (!dialog) {
      reset();
      return;
    }
    const all = controlBoxes(dialog, fields, root);
    // Stay where it is, also when there is room at the usual place again.
    if (avoided === dialog && !root.style.maxHeight && isFree(all)) {
      return;
    }
    // Resizing the list can move what someone reads in it.
    const isAtEnd =
      list.scrollTop + list.clientHeight >= list.scrollHeight - 12;
    const { scrollTop } = list;
    reset();
    if (isFree(all)) {
      return;
    }
    const usual = root.getBoundingClientRect();
    const gap = 8;
    // One message with two lines and an action.
    const least = Math.min(usual.height, 90);
    // The other side of the window, which on a phone is the same.
    const sides = [usual.left, window.innerWidth - usual.right];
    // Rather over a text field than over a button.
    for (const boxes of [all, controlBoxes(dialog, buttons, root)]) {
      const rooms = sides.flatMap((left, side) => {
        const right = left + usual.width;
        const found: {
          left: number;
          side: number;
          top: number;
          bottom: number;
        }[] = [];
        // Below the header of the page and the buttons of the window.
        let top = start + 56;
        const add = (bottom: number) => {
          if (bottom - top >= least) {
            found.push({ left, side, top, bottom });
          }
        };
        for (const box of boxes
          .filter(box => box.right > left && box.left < right)
          .sort((a, b) => a.top - b.top)) {
          add(box.top - gap);
          top = Math.max(top, box.bottom + gap);
        }
        add(end - 16);
        return found;
      });
      const topIn = (room: { top: number; bottom: number }) =>
        Math.max(room.top, Math.min(usual.top, room.bottom - usual.height));
      const size = (room: { top: number; bottom: number }) =>
        Math.min(usual.height, room.bottom - room.top);
      // The most messages, then the usual side, then the shortest way.
      const [room] = rooms.sort(
        (a, b) =>
          size(b) - size(a) ||
          a.side - b.side ||
          Math.abs(topIn(a) - usual.top) - Math.abs(topIn(b) - usual.top)
      );
      if (room) {
        avoided = dialog;
        root.style.inset = `${topIn(room)}px auto auto ${room.left}px`;
        root.style.width = `${usual.width}px`;
        root.style.maxWidth = 'none';
        if (size(room) < usual.height) {
          // The other messages wait for room, as they always do.
          root.style.maxHeight = `${size(room)}px`;
          list.scrollTop = isAtEnd ? list.scrollHeight : scrollTop;
        }
        return;
      }
    }
  }
  function avoidSoon(event?: Event) {
    // Someone who scrolls the messages themselves is reading them.
    // The target can also be the window, which has no `closest`.
    if (
      (event?.target as Partial<Element> | null)?.closest?.('.ext-toast-list')
    ) {
      return;
    }
    page.cancelAnimationFrame(frame);
    if (event?.type === 'scroll' || scrolling !== undefined) {
      avoidWhenStill();
    } else {
      frame = page.requestAnimationFrame(avoid);
    }
  }
  // A message that jumps along with each step of a scroll cannot be read, and
  // measuring a long form each time makes the scroll stutter.
  function avoidWhenStill() {
    clearTimeout(scrolling);
    scrolling = setTimeout(() => {
      scrolling = undefined;
      avoid();
    }, 150);
  }
  function viewChanged() {
    followView();
    // A keyboard opens in steps, and only the page's own view tells of it.
    page.cancelAnimationFrame(frame);
    avoidWhenStill();
  }
  const moves = ['scroll', 'transitionend', 'animationend', 'resize'];
  list.addEventListener('mouseleave', () => avoidSoon());
  const observer = new MutationObserver(() => {
    if (scoped.size) {
      const current = topDialog();
      for (const [cancel, owner] of scoped) {
        if (owner !== current) cancel();
      }
    }
    if (!watching) return;
    place();
    avoidSoon();
  });
  function show() {
    // Each time, as it stays for a while and the user can change the language.
    root.dir = getComputedStyle(document.documentElement).direction || 'ltr';
    place();
    if (!watching) {
      watching = true;
      observer.observe(document, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['open', 'data-state', 'aria-modal'],
      });
      window.visualViewport?.addEventListener('resize', viewChanged);
      window.visualViewport?.addEventListener('scroll', viewChanged);
      for (const name of moves) {
        window.addEventListener(name, avoidSoon, true);
      }
      followView();
    }
    avoid();
  }
  // Scroll only this list, and not under the pointer of someone who reads it.
  function reveal(toast: HTMLElement) {
    if (list.matches(':hover,:focus-within')) {
      return;
    }
    const box = toast.getBoundingClientRect();
    const view = list.getBoundingClientRect();
    if (box.bottom > view.bottom) {
      list.scrollTop += box.bottom - view.bottom + 12;
    } else if (box.top < view.top) {
      list.scrollTop -= view.top - box.top + 12;
    }
  }
  function settle() {
    if (!list.childElementCount && !announcing) {
      watching = false;
      observer.disconnect();
      window.visualViewport?.removeEventListener('resize', viewChanged);
      window.visualViewport?.removeEventListener('scroll', viewChanged);
      for (const name of moves) {
        window.removeEventListener(name, avoidSoon, true);
      }
      page.cancelAnimationFrame(frame);
      clearTimeout(scrolling);
      scrolling = undefined;
      reset();
      root.remove();
    }
  }
  return {
    list,
    show,
    reveal,
    settle,
    // Screen readers report changes to a region they already know, so one
    // that has just been added or moved needs a moment before its text.
    announce(
      role: keyof typeof regions,
      message: string,
      scope?: AnnouncementScope
    ) {
      const line = document.createElement('div');
      line.textContent = message;
      show();
      announcing++;
      let closed = false;
      function cancel() {
        if (closed) return;
        closed = true;
        clearTimeout(publish);
        clearTimeout(expire);
        scoped.delete(cancel);
        line.remove();
        announcing--;
        settle();
        scope?.released();
      }
      if (scope) scoped.set(cancel, scope.dialog);
      const publish = setTimeout(() => {
        if (scope && (scope.dialog !== topDialog() || !scope.current())) {
          cancel();
          return;
        }
        regions[role].append(line);
      }, 100);
      const expire = setTimeout(cancel, 5000);
      return cancel;
    },
  };
}

let stack: ReturnType<typeof createStack> | undefined;

type AnnouncementScope = {
  dialog: Element | undefined;
  current(): boolean;
  released(): void;
};

/** Use the same live regions and dialog ownership as host notifications. */
export function announceScoped(
  priority: 'polite' | 'assertive',
  message: string,
  scope: AnnouncementScope
) {
  return (stack ??= createStack()).announce(
    priority === 'assertive' ? 'alert' : 'status',
    message,
    scope
  );
}

function check({ kind, durationMs, action }: NotifyOptions) {
  if (kind !== undefined && !Object.hasOwn(icons, kind)) {
    throw new PluginError('invalid', `Unknown notification kind ${kind}`);
  }
  if (typeof durationMs === 'number' && !(durationMs > 0)) {
    throw new PluginError('invalid', 'Notification time must be positive');
  }
  if (action && (!action.label?.trim() || typeof action.run !== 'function')) {
    throw new PluginError(
      'invalid',
      'A notification action needs a label and a function'
    );
  }
}

/** Show a message above everything else. Closed runs once, however it ends. */
export function notify(
  message: string,
  options: NotifyOptions = {},
  closed?: () => void
): Notice {
  check(options);
  if (typeof document === 'undefined' || !document.body) {
    console.warn(message);
    return { dispose() {}, update: text => console.warn(text) };
  }
  const { list, show, reveal, settle, announce } = (stack ??= createStack());
  const toast = document.createElement('div');
  toast.className = 'ext-toast';
  let current = options;
  let body = document.createElement('div');
  let open = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = true;
  let left = 0;
  let since: number | undefined;
  let speaking: ReturnType<typeof setTimeout> | undefined;
  let cameFrom: EventTarget | null = null;
  let isSameItem = () => true;
  toast.addEventListener('focusin', event => {
    if (!toast.contains(event.relatedTarget as Node | null)) {
      cameFrom = event.relatedTarget;
      if (cameFrom instanceof Element) {
        isSameItem = rememberItem(cameFrom);
      }
    }
  });

  function close() {
    if (!open) {
      return;
    }
    open = false;
    clearTimeout(timer);
    observer?.disconnect();
    document.removeEventListener('visibilitychange', resume);
    clearTimeout(speaking);
    const focused = toast.contains(document.activeElement);
    toast.remove();
    if (
      focused &&
      cameFrom instanceof HTMLElement &&
      cameFrom.isConnected &&
      isSameItem()
    ) {
      giveFocusBack(cameFrom, { preventScroll: true });
    }
    settle();
    closed?.();
  }
  // The time of a message runs only while there is room for it in the list and
  // the window is shown.
  const observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(
          entries => {
            visible = (entries.at(-1)?.intersectionRatio ?? 1) >= 0.5;
            resume();
          },
          { root: list, threshold: 0.5 }
        );
  function pause() {
    clearTimeout(timer);
    if (since !== undefined) {
      left -= performance.now() - since;
      since = undefined;
    }
  }
  function resume() {
    pause();
    if (visible && !document.hidden && left < Infinity) {
      since = performance.now();
      timer = setTimeout(expire, Math.min(left, 2 ** 31 - 1));
    }
  }
  function expire() {
    // Someone is reading or about to press it.
    if (toast.matches(':hover,:focus-within')) {
      timer = setTimeout(expire, 1000);
    } else {
      close();
    }
  }
  function button(label: string, run: () => void) {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.onclick = run;
    return element;
  }
  function render(text: string) {
    const { kind = 'info', action } = current;
    toast.dataset.kind = kind;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [name, value] of Object.entries({
      width: '18',
      height: '18',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    })) {
      icon.setAttribute(name, value);
    }
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', icons[kind]);
    icon.append(path);
    body = document.createElement('div');
    body.className = 'ext-toast-text';
    body.dir = 'auto';
    body.textContent = text;
    const dismiss = button('×', close);
    dismiss.setAttribute('aria-label', I18n['com.affine.plugins.close']());
    const main = document.createElement('div');
    main.className = 'ext-toast-main';
    main.append(body);
    if (action) {
      const run = button(action.label, () => {
        close();
        invoke(() => action.run(), 'Notification action failed');
      });
      run.className = 'ext-toast-action';
      main.append(run);
    }
    toast.replaceChildren(icon, main, dismiss);
  }
  function restart() {
    const { kind, action, durationMs } = current;
    // Errors and actions need time to read and to reach.
    const time = durationMs ?? (action || kind === 'error' ? 12_000 : 6000);
    pause();
    left = durationMs === null ? Infinity : time;
    resume();
  }
  const speak = (text: string) =>
    announce(current.kind === 'error' ? 'alert' : 'status', text);

  message = String(message);
  render(message);
  restart();
  list.append(toast);
  show();
  observer?.observe(toast);
  document.addEventListener('visibilitychange', resume);
  reveal(toast);
  speak(message);
  return {
    dispose: close,
    update(next, changes) {
      if (changes) {
        check(changes);
      }
      if (!open) {
        return;
      }
      const text = String(next);
      if (changes) {
        current = changes;
        render(text);
        reveal(toast);
      } else {
        // Progress can change many times a second. Keep the buttons, and
        // with them the keyboard focus, in place.
        body.textContent = text;
      }
      restart();
      clearTimeout(speaking);
      if (changes) {
        speak(text);
      } else {
        speaking = setTimeout(() => speak(text), 1000);
      }
    },
  };
}
