import { I18n } from '@affine/i18n';

import { installControlStyle } from './control-style';
import { PluginError } from './errors';
import { giveFocusBack, rememberItem } from './give-focus';
import {
  assertSynchronous,
  type Disposable,
  invoke,
  type Lifetime,
} from './lifetime';
import { drawIcon } from './menus';
import { type DraftStore, keepDraft } from './panel-drafts';
import { panelStyle } from './panel-style';
import { type CloseReason, follow, type Layer, openLayer } from './popover';
import {
  pickerList,
  type PickItem,
  type PickOptions,
  type PickSource,
} from './quick-pick';
import { keepScrolling, notify, type NotifyOptions, topModal } from './toasts';

export { notify };

type Panel = Disposable & {
  signal: AbortSignal;
  close(): void;
  focus(): void;
  setTitle(title: string): void;
  onKeyDown(callback: (event: KeyboardEvent) => void): Disposable;
  onBeforeClose(
    callback: (reason: CloseReason) => boolean | Promise<boolean>
  ): Disposable;
};
type Presentation = 'dialog' | 'popover' | 'fullscreen' | 'auto';
type PanelOptions = {
  presentation?: Presentation;
  anchor?: { blockId: string } | (() => DOMRect | undefined);
  focus?: boolean;
  blockId?: string;
  width?: number;
  sheet?: boolean;
  draft?: string;
};
/** Where the plugin's drafts are, and how to ask before the page closes. */
export type PanelDrafts = DraftStore & {
  hold(label: string): () => void;
};
type Question = {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  signal?: AbortSignal;
};

const presentations = new Set<Presentation>([
  'dialog',
  'popover',
  'fullscreen',
  'auto',
]);
const smallScreen =
  '(max-width: 640px), (pointer: coarse) and (max-height: 500px)';
let messages = 0;
/** `ctx.ui.dismiss` tells a panel that its plugin closes it. */
export const dismissed = 'affine-ext-dismissed';

// A live announcement or focus bookmark must not enter another extension's
// panel or a host decision dialog, even if they look alike.
const panelOwners = new WeakMap<Element, Lifetime>();
export const mobileSheets = new WeakSet<Element>();
export const ownsPanel = (scope: Element, lifetime: Lifetime) =>
  panelOwners.get(scope) === lifetime;

export function addStyle(lifetime: Lifetime, css: string, kind = 'host:style') {
  lifetime.assertActive();
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  return lifetime.add(() => style.remove(), kind);
}

// The page has one selection, and a field in a panel takes it over. The editor
// puts its own back when it gets the focus. Other text needs help with that.
function rememberFocus() {
  const element = document.activeElement;
  // On a canvas nothing has the focus, but BlockSuite gives its editor the keys
  // until something else gets the focus.
  const active =
    element === document.body
      ? [...document.querySelectorAll('editor-host')].find(
          host => host.std?.event.active
        )
      : undefined;
  const editor = element?.closest('editor-host');
  const selected = () => {
    const selection = document.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    const start = range?.startContainer;
    // A text has no `closest`.
    const parent =
      start && 'closest' in start ? (start as Element) : start?.parentElement;
    return start &&
      element?.contains(start) &&
      !parent?.closest('[data-v-root]')
      ? {
          range: range.cloneRange(),
          // A range does not know at which end the user was.
          reverse:
            selection?.focusNode === start &&
            selection.focusOffset === range.startOffset,
        }
      : undefined;
  };
  let saved = selected();
  const isSameItem = element ? rememberItem(element) : () => true;
  return {
    element,
    /** The user can go on typing next to a popover. */
    update() {
      saved = selected() ?? saved;
    },
    /** Call before the panel closes, which can already move the selection. */
    prepare() {
      // It may have been set on purpose while the panel was open.
      const text = selected() ? undefined : saved;
      const same = isSameItem();
      return function restore() {
        // A cell of a database goes away when something else is selected.
        const target = same && element?.isConnected ? element : editor;
        if (!same && document.activeElement === element) {
          // The browser gave it back.
          (element as HTMLElement).blur();
        }
        if (!(target instanceof HTMLElement) || !target.isConnected) {
          return;
        }
        giveFocusBack(target, { preventScroll: true });
        if (!target.isConnected) {
          // It went away with that. A list may have drawn it again, and is
          // asked first.
          queueMicrotask(() => {
            if (document.activeElement === document.body) {
              restore();
            }
          });
          return;
        }
        // In the text of a note, browsers would type at its start then.
        const isNothingSelected =
          !!target.querySelector('[data-block-id]') &&
          !editor?.std?.selection.value.some(({ type }) => type !== 'cursor');
        if (
          editor?.isConnected &&
          (isNothingSelected || !editor.contains(document.activeElement))
        ) {
          editor.focus({ preventScroll: true });
          if (isNothingSelected) {
            document.getSelection()?.removeAllRanges();
          }
        }
        if (active?.isConnected && document.activeElement === element) {
          // As if the pointer came back to it.
          active.dispatchEvent(new Event('pointerenter'));
        }
        if (text && target.isContentEditable) {
          const { startContainer, startOffset, endContainer, endOffset } =
            text.range;
          const start = [startContainer, startOffset] as const;
          const end = [endContainer, endOffset] as const;
          const [anchor, focus] = text.reverse ? [end, start] : [start, end];
          document.getSelection()?.setBaseAndExtent(...anchor, ...focus);
        }
      };
    },
  };
}

export type DecisionField = {
  label: string;
  value:
    | string
    | ({ before: string; after: string } & (
        | { mention: string }
        | { match: string }
      ));
  id?: string;
  reveal?: { label: string; read: () => string | undefined };
};

/** This rich description is supplied only by the host. A plugin's question
 * may contain arbitrary text, but cannot supply a decision or its fields. */
function decisionDetails(
  fields: readonly DecisionField[],
  message: string,
  revealed: () => void,
  cleanup: (() => void)[]
) {
  const description = document.createElement('div');
  description.className = 'ext-decision';
  const warning = document.createElement('p');
  warning.className = 'ext-message';
  warning.textContent = message;
  const list = document.createElement('dl');
  for (const field of fields) {
    const row = document.createElement('div');
    const label = document.createElement('dt');
    label.textContent = field.label;
    const value = document.createElement('dd');
    const name = document.createElement('bdi');
    if (typeof field.value === 'string') name.textContent = field.value;
    else {
      const { before, after } = field.value;
      const member = document.createElement('bdi');
      member.className = 'ext-decision-mention';
      member.textContent =
        'mention' in field.value
          ? '@' + field.value.mention
          : field.value.match;
      name.className = 'ext-decision-excerpt';
      // Isolate names from both surrounding fragments and remove embedded
      // direction overrides while preserving line breaks in the draft.
      const fragment = (part: string) => {
        const element = document.createElement('bdi');
        element.textContent = part
          .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
          .replaceAll('\0', '\ufffc');
        return element;
      };
      name.append(fragment(before), member, fragment(after));
    }
    value.append(name);
    if (field.reveal) {
      // The public review and its accessible description contain instructions
      // only. A trusted click moves focus into a private, read-only input.
      const display = document.createElement('span');
      const show = document.createElement('button');
      show.type = 'button';
      show.className = 'ext-button';
      show.dataset.revealCredential = '';
      show.textContent = field.reveal.label;
      display.append(show);
      value.append(display);
      show.addEventListener('click', event => {
        if (
          !event.isTrusted ||
          !show.isConnected ||
          !show.closest('dialog[open]')
        )
          return;
        const token = field.reveal?.read();
        if (!token) return;
        const input = document.createElement('input');
        input.type = 'text';
        input.dir = 'ltr';
        input.autocomplete = 'off';
        input.spellcheck = false;
        input.readOnly = true;
        input.setAttribute('aria-label', field.label);
        input.style.cssText = 'box-sizing:border-box;width:100%;font:inherit';
        input.value = token;
        cleanup.push(() => {
          input.value = '';
          input.remove();
        });
        show.remove();
        display.attachShadow({ mode: 'closed' }).append(input);
        revealed();
        input.focus();
      });
    }
    if (field.id) {
      const id = document.createElement('bdi');
      id.dir = 'ltr';
      id.className = 'ext-decision-id';
      id.textContent = field.id;
      value.append(id);
    }
    row.append(label, value);
    list.append(row);
  }
  description.append(warning, list);
  return description;
}

export function ui(
  lifetime: Lifetime,
  anchor?: (blockId: string) => HTMLElement | undefined,
  /** Calls back when another note becomes active. */
  navigated?: (callback: () => void) => () => void,
  drafts?: PanelDrafts,
  /** Only the host asks for authorization. Plugin questions cannot grant it. */
  decision?: readonly DecisionField[]
) {
  function createSandbox(options: { html?: string; allow?: string } = {}) {
    lifetime.assertActive();
    const frame = document.createElement('iframe');
    // An opaque origin: no access to the app, its storage or its cookies.
    frame.sandbox.add('allow-scripts');
    if (options.allow) {
      frame.allow = options.allow;
    }
    if (options.html !== undefined) {
      frame.srcdoc = options.html;
    }
    const channel = new MessageChannel();
    const { promise: ready, resolve, reject } = Promise.withResolvers<void>();
    // Not every caller waits for it.
    ready.catch(() => {});
    const connect = () => {
      // A frame that is attached before it has content first reports an empty
      // document. The port can be sent only once, so keep it for the content.
      if (!frame.hasAttribute('srcdoc') && !frame.hasAttribute('src')) {
        return;
      }
      frame.removeEventListener('load', connect);
      frame.contentWindow?.postMessage({ type: 'connect' }, '*', [
        channel.port2,
      ]);
      resolve();
    };
    frame.addEventListener('load', connect);
    const cleanup = lifetime.add(() => {
      frame.removeEventListener('load', connect);
      frame.remove();
      channel.port1.close();
      channel.port2.close();
      reject(new PluginError('disposed', 'Sandbox disposed'));
    }, 'sandbox');
    return { frame, port: channel.port1, ready, dispose: cleanup.dispose };
  }

  const openPanel = (
    title: string,
    mount: (el: HTMLElement, panel: Panel) => Disposable,
    options?: PanelOptions
  ) => createPanel(title, lifetime.timed('panel', mount), options);

  // The place that a panel stays next to, if it has one.
  function placeOf({ anchor: at, blockId }: PanelOptions) {
    if (typeof at === 'function') {
      return at;
    }
    const id = at?.blockId ?? blockId;
    let element = id ? anchor?.(id) : undefined;
    if (!id || !element) {
      return undefined;
    }
    return () => {
      // The editor can replace the element of a block that still exists.
      if (!element?.isConnected) {
        element = anchor?.(id);
      }
      return element?.isConnected ? element.getBoundingClientRect() : undefined;
    };
  }

  function createPanel(
    title: string,
    mount: (el: HTMLElement, panel: Panel) => Disposable,
    options: PanelOptions = {},
    role?: 'alertdialog'
  ): Panel {
    lifetime.assertActive();
    const { presentation = 'dialog' } = options;
    if (!presentations.has(presentation)) {
      throw new PluginError('invalid', `Unknown presentation ${presentation}`);
    }
    const popover = presentation === 'popover';
    const sheet =
      options.sheet ||
      (presentation === 'auto' && window.matchMedia(smallScreen).matches);
    const dialog = document.createElement('dialog');
    if (!role) panelOwners.set(dialog, lifetime);
    const controller = new AbortController();
    const previous = rememberFocus();
    // The first event comes late, on a busy page after the focus has moved. By
    // focusout WebKit has already cleared the selection.
    for (const name of [
      'selectionchange',
      'input',
      'pointerdown',
      'focusout',
    ]) {
      document.addEventListener(name, previous.update, {
        capture: true,
        signal: controller.signal,
      });
    }
    installControlStyle();
    const style = document.createElement('style');
    const header = document.createElement('div');
    const body = document.createElement('div');
    const heading = document.createElement('h3');
    const close = document.createElement('button');
    style.textContent = panelStyle;
    dialog.className = 'affine-ext-panel';
    if (popover) {
      dialog.classList.add('ext-popover');
    } else if (presentation === 'fullscreen') {
      dialog.classList.add('ext-fullscreen');
    } else if (sheet) {
      dialog.classList.add('affine-ext-sheet');
    }
    if (options.width && Number.isFinite(options.width)) {
      dialog.style.setProperty(
        '--panel-width',
        `${Math.max(260, options.width)}px`
      );
    }
    if (role) {
      dialog.setAttribute('role', role);
    }
    dialog.setAttribute('aria-label', title);
    header.className = 'ext-heading';
    body.className = 'ext-content';
    heading.textContent = title;
    close.type = 'button';
    close.className = 'ext-close';
    // The text names the button. The drawing is what shows.
    close.textContent = I18n['com.affine.plugins.close']();
    close.append(drawIcon('M6 6l12 12M18 6 6 18'));
    header.append(heading, close);
    dialog.append(style, header, body);
    // Everything outside a modal dialog is inert, so a popover joins it.
    const owner = popover ? topModal() : undefined;
    (owner ?? document.body).append(dialog);
    const place =
      popover || (presentation !== 'fullscreen' && !sheet)
        ? placeOf(options)
        : undefined;
    let content: { dispose(): void } | undefined;
    let draft: ReturnType<typeof keepDraft> | undefined;
    const ending: (() => void)[] = [];
    const shortcuts = new Set<(event: KeyboardEvent) => void>();
    const guards = new Set<
      (reason: CloseReason) => boolean | Promise<boolean>
    >();
    const cleanup = lifetime.add(() => {
      controller.abort();
      draft?.dispose();
      shortcuts.clear();
      guards.clear();
      for (const end of ending) {
        end();
      }
      const focused = dialog.contains(document.activeElement);
      const restore = previous.prepare();
      // It would move to the page, where BlockSuite takes the keys from a canvas.
      const selection = document.getSelection();
      if (selection && dialog.contains(selection.anchorNode)) {
        selection.removeAllRanges();
      }
      // A list may have taken the focus from an element that is another item now.
      let given = false;
      const onFocus = () => (given = true);
      previous.element?.addEventListener('focus', onFocus);
      if (dialog.open) {
        dialog.close();
      }
      dialog.remove();
      previous.element?.removeEventListener('focus', onFocus);
      const { activeElement } = document;
      if (given && !previous.element?.isConnected) {
        // It is gone since. A list may have drawn it again, and is asked first.
        queueMicrotask(() => {
          if (document.activeElement === document.body) {
            restore();
          }
        });
      } else if (
        (activeElement === document.body && !given) ||
        (focused && activeElement === previous.element)
      ) {
        restore();
      }
      return content?.dispose();
    }, 'panel');

    let focusWanted = popover && !!options.focus;
    const layer: Layer = {
      dialog,
      popover,
      onKeyDown,
      requestClose,
      asks: () => guards.size > 0,
    };
    // Pressing Close or the backdrop takes the focus from the field in use.
    let used: HTMLElement | undefined;
    let isSameItem = () => true;
    body.addEventListener('focusin', event => {
      used = event.target as HTMLElement;
      isSameItem = rememberItem(used);
    });
    function stay(asked = false) {
      const { activeElement: now } = document;
      if (
        used &&
        isSameItem() &&
        (now === dialog ||
          now === close ||
          // The page keeps the focus next to a popover that only refused.
          ((asked || !popover) && now === document.body))
      ) {
        giveFocusBack(used, { preventScroll: true });
      }
      layer.refused = document.activeElement ?? document.body;
    }
    // Every way in which a user can close the panel ends here. close() and
    // dispose() do not, so a callback can never keep a stopped plugin open.
    function requestClose(reason: CloseReason) {
      if (layer.asking || controller.signal.aborted) {
        return;
      }
      const pending = Array.from(guards);
      // A broken callback must not trap the user in a modal dialog.
      const failed = (error: unknown) => {
        console.error('Panel close check failed', error);
        return true;
      };
      const next = () => {
        for (let guard = pending.shift(); guard; guard = pending.shift()) {
          if (!guards.has(guard)) {
            continue;
          }
          let answer;
          try {
            answer = guard(reason);
          } catch (error) {
            answer = failed(error);
          }
          if (typeof answer === 'object') {
            layer.asking = true;
            Promise.resolve(answer)
              .catch(failed)
              .then(allowed => {
                layer.asking = false;
                if (allowed === false) {
                  stay(true);
                } else {
                  next();
                }
              })
              .catch(console.error);
            return;
          }
          if (answer === false) {
            stay();
            return;
          }
        }
        cleanup.dispose();
      };
      next();
    }

    const panel: Panel = {
      signal: controller.signal,
      dispose: cleanup.dispose,
      // The plugin decided, so nothing is left to come back to. The user, a
      // note that goes away and the end of the plugin only dispose the panel.
      close() {
        draft?.end();
        cleanup.dispose();
      },
      focus() {
        acceptFocus();
        if (dialog.open) {
          const target =
            body.querySelector<HTMLElement>(
              '[autofocus]:not(:disabled):not([hidden])'
            ) ??
            body.querySelector<HTMLElement>(
              'input:enabled,textarea:enabled,button:enabled,[tabindex="0"]'
            );
          (target ?? close).focus();
        } else {
          focusWanted = true;
        }
      },
      setTitle(value) {
        if (!controller.signal.aborted) {
          heading.textContent = value;
          dialog.setAttribute('aria-label', value);
        }
      },
      onKeyDown(callback) {
        if (!controller.signal.aborted) {
          shortcuts.add(callback);
        }
        return { dispose: () => shortcuts.delete(callback) };
      },
      onBeforeClose(callback) {
        if (!controller.signal.aborted) {
          guards.add(callback);
        }
        return { dispose: () => guards.delete(callback) };
      },
    };
    function onKeyDown(event: KeyboardEvent) {
      // WebKit can issue a native dialog cancel even when the shortcut
      // handler ignores Escape. A held key must not dismiss a parent panel.
      if (event.isComposing || (event.repeat && event.key === 'Escape')) {
        if (event.key === 'Escape') {
          event.preventDefault();
        }
        return;
      }
      // Shortcuts registered by a handler start with the next keystroke.
      const callbacks = Array.from(shortcuts);
      for (const callback of callbacks) {
        if (shortcuts.has(callback)) {
          invoke(() => callback(event), 'Panel shortcut failed');
        }
      }
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault();
        requestClose('escape');
      }
    }
    // Let modal content work inside an existing preview or sheet without
    // triggering the underlying editor's outside-click and Escape handlers.
    let pressed: EventTarget | null = null;
    dialog.addEventListener('pointerdown', event => {
      event.stopPropagation();
      pressed = event.target;
      acceptFocus();
    });
    keepScrolling(dialog);
    close.onclick = () => requestClose('button');
    dialog.addEventListener('click', event => {
      // Only a press that also started on the backdrop is meant for it. Others
      // have selected text up to there, or opened this panel.
      if (event.target !== dialog || pressed !== dialog || popover) {
        return;
      }
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      if (
        event.clientX < left ||
        event.clientX > right ||
        event.clientY < top ||
        event.clientY > bottom
      ) {
        requestClose('backdrop');
      }
    });
    // Android Back arrives as this event, from the app or from the browser.
    // Browsers can also send it for an Escape that no page handler saw.
    let reopened: (() => void) | undefined;
    // An Escape that opened the panel is not meant to close it. The browser
    // sends its cancel event a few milliseconds after the key.
    let opening = true;
    dialog.addEventListener('cancel', event => {
      // A file picker inside the panel has a cancel event of its own.
      if (event.target !== dialog) {
        return;
      }
      const reason =
        event.isTrusted && !/Android/i.test(navigator.userAgent ?? '')
          ? 'escape'
          : 'back';
      const early = event.isTrusted && opening;
      if (event.cancelable) {
        event.preventDefault();
        if (!early) {
          requestClose(reason);
        }
      } else if (early) {
        reopened = () => {};
      } else if (guards.size) {
        reopened = () => requestClose(reason);
      }
    });
    dialog.addEventListener(dismissed, () => draft?.end());
    dialog.addEventListener('close', event => {
      if (event.target !== dialog) {
        return;
      }
      const next = reopened;
      reopened = undefined;
      if (next && !controller.signal.aborted) {
        // The browser lets a page refuse only once between two actions of
        // the user. Open the panel again to ask.
        dialog.showModal();
        next();
      } else {
        panel.dispose();
      }
    });

    // WebKit follows the autofocus attribute in the next frame even when the
    // user is typing elsewhere. It is meant for panel.focus() here.
    function refuseAutofocus() {
      body.addEventListener('focusin', refuse);
      requestAnimationFrame(() => requestAnimationFrame(acceptFocus));
    }
    function refuse(event: FocusEvent) {
      if ((event.target as Element).matches('[autofocus]')) {
        previous.prepare()();
      }
    }
    function acceptFocus() {
      body.removeEventListener('focusin', refuse);
    }
    function openPopover() {
      // show() would move the focus into the dialog.
      dialog.setAttribute('open', '');
      layer.origin =
        previous.element === document.body
          ? undefined
          : (previous.element?.closest('editor-host') ?? previous.element);
      ending.push(openLayer(layer));
      if (navigated) {
        ending.push(navigated(() => panel.dispose()));
      }
      if (owner) {
        const end = (event: Event) => {
          if (event.target === owner) {
            panel.dispose();
          }
        };
        owner.addEventListener('close', end);
        ending.push(() => owner.removeEventListener('close', end));
      }
      // Pressing a button must not take the caret out of the text it is for.
      dialog.addEventListener('mousedown', event => {
        if (
          !dialog.contains(document.activeElement) &&
          (event.target as Element).closest('button,a,[role=option]')
        ) {
          event.preventDefault();
        }
      });
      if (!focusWanted) {
        refuseAutofocus();
      }
    }

    try {
      const mounted = mount(body, panel);
      assertSynchronous(mounted, 'Panel mount');
      if (controller.signal.aborted) {
        mounted.dispose();
        return panel;
      }
      content = mounted;
      if (drafts && options.draft) {
        draft = keepDraft(drafts, options.draft, body, () =>
          drafts.hold(title)
        );
      }
      // From here on, the callback of the anchor and the fields that get the
      // focus can close the panel or stop the plugin.
      const first = place?.() ?? undefined;
      if (controller.signal.aborted) {
        return panel;
      }
      if (popover) {
        openPopover();
      } else {
        ending.push(openLayer(layer));
        dialog.showModal();
        setTimeout(() => (opening = false), 100);
      }
      if (focusWanted && !controller.signal.aborted) {
        panel.focus();
      }
      if (place && !controller.signal.aborted) {
        ending.push(
          follow({
            layer,
            header,
            body,
            first,
            place,
            lost: panel.dispose,
            // Using it moves the caret away from the text it belonged to.
            keep: typeof options.anchor === 'function',
          })
        );
      }
    } catch (err) {
      panel.dispose();
      throw err;
    }
    return panel;
  }

  const endWith = (panel: Panel, signal?: AbortSignal) => {
    signal?.addEventListener('abort', panel.dispose, {
      once: true,
      signal: panel.signal,
    });
    if (signal?.aborted) {
      panel.dispose();
    }
  };

  // Plain strings resolve to themselves; items resolve to their value.
  function quickPick(
    options: readonly string[],
    settings?: PickOptions
  ): Promise<string | undefined>;
  function quickPick<T>(
    items: readonly PickItem<T>[] | PickSource<T>,
    settings?: PickOptions
  ): Promise<T | undefined>;
  function quickPick<T>(
    items: readonly (string | PickItem<T>)[] | PickSource<T>,
    { title, placeholder, signal }: PickOptions = {}
  ) {
    return new Promise<T | undefined>(resolve => {
      const panel = openPanel(
        title ?? I18n['com.affine.plugins.choose'](),
        (el, self) => {
          const list = pickerList<T>(el, items, placeholder, value => {
            resolve(value);
            self.dispose();
          });
          return {
            dispose() {
              list.dispose();
              resolve(undefined);
            },
          };
        }
      );
      endWith(panel, signal);
    });
  }

  function ask(question: string | Question) {
    // The first line of plain text is the question, the rest explains it.
    const [first, ...rest] =
      typeof question === 'string' ? question.split('\n') : [];
    const {
      title,
      message,
      confirmLabel = I18n['com.affine.plugins.ok'](),
      cancelLabel = I18n.Cancel(),
      danger = false,
      signal,
    }: Question = typeof question === 'string'
      ? { title: first, message: rest.join('\n').trim() }
      : question;
    if (typeof title !== 'string' || !title.trim()) {
      throw new PluginError('invalid', 'A question needs a title');
    }
    return new Promise<boolean>(resolve => {
      const panel = createPanel(
        title,
        (el, self) => {
          const cleanup: (() => void)[] = [];
          let remaining = decision?.filter(field => field.reveal).length ?? 0;
          const ready = () => {
            if (--remaining === 0) accept.disabled = false;
          };
          if (message) {
            const text = decision
              ? decisionDetails(decision, message, ready, cleanup)
              : document.createElement('p');
            if (!decision) {
              text.className = 'ext-message';
              text.dir = 'auto';
              text.textContent = message;
            } else {
              el.parentElement?.classList.add('ext-review');
              text.tabIndex = 0;
              text.setAttribute('role', 'region');
              text.setAttribute('aria-label', title);
            }
            text.id = `ext-message-${++messages}`;
            el.append(text);
            el.parentElement?.setAttribute('aria-describedby', text.id);
          }
          const button = (label: string, className: string, value: boolean) => {
            const element = document.createElement('button');
            element.type = 'button';
            element.textContent = label;
            element.className = className;
            element.addEventListener('click', event => {
              if (
                value &&
                decision &&
                (remaining > 0 ||
                  !event.isTrusted ||
                  !element.isConnected ||
                  !element.closest('dialog[open]') ||
                  signal?.aborted)
              )
                return;
              resolve(value);
              self.dispose();
            });
            return element;
          };
          const cancel = button(cancelLabel, 'ext-button', false);
          const accept = button(
            confirmLabel,
            danger ? 'ext-accept ext-danger' : 'ext-accept',
            true
          );
          accept.disabled = remaining > 0;
          (decision || danger ? cancel : accept).autofocus = true;
          const footer = document.createElement('div');
          footer.className = 'ext-footer';
          footer.append(cancel, accept);
          el.append(footer);
          return {
            dispose: () => {
              for (const clear of cleanup) clear();
              resolve(false);
            },
          };
        },
        undefined,
        'alertdialog'
      );
      endWith(panel, signal);
    });
  }

  return {
    input: (
      label: string,
      initial = '',
      { draft }: Pick<PanelOptions, 'draft'> = {}
    ) =>
      new Promise<string | null>(resolve => {
        const mount = (el: HTMLElement) => {
          const form = document.createElement('form');
          const field = document.createElement('input');
          field.className = 'ext-field';
          field.value = initial;
          field.autofocus = true;
          field.setAttribute('aria-label', label);
          const submit = document.createElement('button');
          submit.className = 'ext-accept';
          submit.textContent = I18n['com.affine.plugins.ok']();
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.textContent = I18n.Cancel();
          cancel.onclick = () => panel.close();
          form.onsubmit = event => {
            event.preventDefault();
            resolve(field.value);
            panel.close();
          };
          const footer = document.createElement('div');
          footer.className = 'ext-footer';
          footer.append(cancel, submit);
          form.append(field, footer);
          el.append(form);
          return { dispose: () => resolve(null) };
        };
        const panel = openPanel(label, mount, { draft });
      }),
    notify(message: string, options?: NotifyOptions) {
      lifetime.assertActive();
      const notice = notify(message, options, () => cleanup.dispose());
      const cleanup = lifetime.add(notice.dispose, 'notification');
      return { dispose: cleanup.dispose, update: notice.update };
    },
    injectStyle: (css: string) => addStyle(lifetime, css, 'style'),
    openPanel,
    quickPick,
    createSandbox,
    async confirm(question: string | Question) {
      lifetime.assertActive();
      return ask(question);
    },
  };
}
