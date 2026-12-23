import type { EditorHost } from '@blocksuite/affine/std';

// A plugin's view is not part of the note's text, so the editor must not turn
// what happens in it into a text selection. It then also keeps the selection it
// had. Its key and clipboard handlers listen on the document and act on that
// selection, whichever element has focus: Enter or a paste in a card's input
// would change the note. So only one of the two has a selection or the focus at
// a time, and it is the one that the user turned to last.

type EditorSelection = EditorHost['selection'];

/** The editor around a view, unless the target is in an editor of its own. */
function editorAround(target: EventTarget | null, view: Element) {
  const host = view.closest<EditorHost>('editor-host');
  return host &&
    target instanceof Element &&
    target.closest('editor-host') === host
    ? host
    : undefined;
}

/** Drop selections the way RangeBinding does, without moving the focus. */
function drop(host: EditorHost, change: (selection: EditorSelection) => void) {
  const binding = host.range.binding;
  if (binding) {
    // Otherwise the editor blurs the focused element to end its selection.
    binding['_prevTextSelection'] = null;
  }
  change(host.selection);
}

function isField(target: EventTarget | undefined) {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

/**
 * Pressing a button is no reason to leave the note. It can format the text that
 * is selected there.
 */
const buttons = 'button, summary, [role="button"]';

function isButton(target: EventTarget | undefined) {
  return target instanceof Element && target.matches(buttons);
}

const clipboardEvents = ['cut', 'copy', 'paste'];
const textEvents = [
  'beforeinput',
  'compositionstart',
  'compositionupdate',
  'compositionend',
];
// Focus can move inside a shadow root without an event out here, and Undo can
// bring a selection back. So check again before the editor sees any input.
const inputEvents = ['focusin', 'keydown', ...textEvents, ...clipboardEvents];

function nativeSelection() {
  const selection = document.getSelection();
  if (!selection?.rangeCount) {
    return null;
  }
  const node = selection.getRangeAt(0).commonAncestorContainer;
  return node instanceof Element ? node : node.parentElement;
}

function focusedElement() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) {
    element = element.shadowRoot.activeElement;
  }
  return element;
}

const watched = new WeakSet<EditorSelection>();

/**
 * Selecting blocks or images ends what the view had. The browser would keep
 * both, and send the clipboard events to the view. For text and for objects on
 * a canvas, the editor already moves or clears the native selection.
 */
export function watchEditor(viewElement: HTMLElement) {
  // Listen from the start. The browser reports its own selection late, so by
  // then the editor can already have a newer one.
  const selection = viewElement.closest<EditorHost>('editor-host')?.selection;
  if (!selection || watched.has(selection)) {
    return;
  }
  const viewTag = viewElement.localName;
  watched.add(selection);
  const blocks = () =>
    selection.getGroup('note').filter(({ type }) => type !== 'text');
  const inView = (element: Element | null) => {
    const view = element?.closest(viewTag);
    return !!view && editorAround(element, view)?.selection === selection;
  };
  let known = blocks();
  // This lives as long as the selection it listens to.
  selection.slots.changed.subscribe(() => {
    const previous = known;
    known = blocks();
    // Moving the pointer over a canvas reports a change too.
    if (known.every(item => previous.includes(item))) {
      return;
    }
    const focused = focusedElement();
    if (
      inView(document.activeElement) &&
      focused instanceof HTMLElement &&
      !isButton(focused)
    ) {
      focused.blur();
    }
    if (inView(nativeSelection())) {
      document.getSelection()?.removeAllRanges();
    }
  });
}

function isSelectAll(event: KeyboardEvent) {
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  return (
    event.key.toLowerCase() === 'a' &&
    (mac ? event.metaKey : event.ctrlKey) &&
    !event.shiftKey &&
    !event.altKey
  );
}

/**
 * Chromium selects all of the outermost editable element, so the whole note,
 * and moves the focus there. The next key would then change the note.
 */
function selectAllIn(view: HTMLElement, target: EventTarget | undefined) {
  let field = target instanceof HTMLElement ? target : null;
  if (!field?.isContentEditable) {
    return;
  }
  while (field.parentElement?.isContentEditable && field !== view) {
    field = field.parentElement;
  }
  document.getSelection()?.selectAllChildren(field);
}

/** Whatever has focus in the view gets its input alone. */
export function separateInput(view: HTMLElement) {
  const enter = (event: Event) => {
    const target = event.composedPath()[0];
    const host = editorAround(event.target, view);
    if (!host || isButton(target)) {
      return;
    }
    // Selected blocks and images count too: Backspace deletes them.
    if (!host.selection.getGroup('note').length) {
      return;
    }
    drop(host, selection => selection.setGroup('note', []));
    // The browser moves its own selection to a field, but not to a canvas or a
    // link. Left in the note, it would still take the clipboard events there.
    if (!isField(target) && !view.contains(nativeSelection())) {
      document.getSelection()?.removeAllRanges();
    }
  };
  for (const name of inputEvents) {
    view.addEventListener(name, enter, { capture: true });
  }
  // The browser handles these, once the view's own listeners have seen them.
  // The editor would take every clipboard event on the page for the note, and
  // with no selection paste into its first paragraph. The text around an inline
  // view would take what is typed in it. With a selection in the note, the
  // event comes from a button and is about that selection.
  for (const name of [...clipboardEvents, ...textEvents]) {
    view.addEventListener(name, event => {
      const host = editorAround(event.target, view);
      if (host && !host.selection.getGroup('note').length) {
        event.stopPropagation();
      }
    });
  }
  // The editor does not check whether a key was already used. Enter and Space
  // press a focused button, and the view can handle any other key itself.
  view.addEventListener('keydown', event => {
    const target = event.composedPath()[0];
    if (
      event.defaultPrevented ||
      ((event.key === 'Enter' || event.key === ' ') && isButton(target))
    ) {
      event.stopPropagation();
    } else if (
      isSelectAll(event) &&
      editorAround(event.target, view) &&
      !isButton(target) &&
      !(target instanceof HTMLInputElement) &&
      !(target instanceof HTMLTextAreaElement)
    ) {
      event.preventDefault();
      selectAllIn(view, target);
    }
  });
}

/**
 * Selecting text in a view ends the selection in the note, as selecting other
 * text in the note does. Pressing a button does not, though WebKit then puts a
 * caret in it.
 */
export function separateSelection(viewTag: string) {
  document.addEventListener('selectionchange', () => {
    const element = nativeSelection();
    if (document.getSelection()?.isCollapsed && element?.closest(buttons)) {
      return;
    }
    const view = element?.closest(viewTag);
    const host = view && editorAround(element, view);
    if (host?.selection.getGroup('note').length) {
      drop(host, selection => selection.setGroup('note', []));
    }
  });
}
