import type { EditorHost } from '@blocksuite/affine/std';

// A plugin's view is not part of the note's text, so the editor must not turn
// what happens in it into a text selection. It then also keeps the selection it
// had. Its key and clipboard handlers listen on the document and act on that
// selection, whichever element has focus: Enter or a paste in a card's input
// would change the note. So end the selection where the view takes over.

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

const clipboardEvents = ['cut', 'copy', 'paste'];
const textEvents = [
  'beforeinput',
  'compositionstart',
  'compositionupdate',
  'compositionend',
];
// Focus can move inside a shadow root without an event out here, and Undo can
// bring a selection back. So check again before the editor sees any input.
const fieldEvents = ['focusin', 'keydown', ...textEvents, ...clipboardEvents];

function nativeSelection() {
  const selection = document.getSelection();
  if (!selection?.rangeCount) {
    return null;
  }
  const node = selection.getRangeAt(0).commonAncestorContainer;
  return node instanceof Element ? node : node.parentElement;
}

/** A field in the view gets its input alone. */
export function separateFields(view: HTMLElement) {
  const enter = (event: Event) => {
    if (!isField(event.composedPath()[0])) {
      return;
    }
    const host = editorAround(event.target, view);
    // Selected blocks and images count too: Backspace deletes them.
    if (host?.selection.getGroup('note').length) {
      drop(host, selection => selection.setGroup('note', []));
    }
  };
  for (const name of fieldEvents) {
    view.addEventListener(name, enter, { capture: true });
  }
  // The browser handles these, once the view's own listeners have seen them.
  // The editor would take every clipboard event on the page for the note, and
  // with no selection paste into its first paragraph. The text around an inline
  // view would take what is typed in it.
  for (const name of [...clipboardEvents, ...textEvents]) {
    view.addEventListener(name, event => {
      const copiesView =
        event instanceof ClipboardEvent && view.contains(nativeSelection());
      if (
        (copiesView || isField(event.composedPath()[0])) &&
        editorAround(event.target, view)
      ) {
        event.stopPropagation();
      }
    });
  }
  // Enter and Space press a focused button and do not also edit the note.
  view.addEventListener('keydown', event => {
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      event.composedPath()[0] instanceof HTMLButtonElement
    ) {
      event.stopPropagation();
    }
  });
}

/**
 * Selecting text in a view ends the text selection in the note, as selecting
 * other text in the note does. A button that takes no native selection, such
 * as one that formats the selected text, leaves it alone.
 */
export function separateSelection(viewTag: string) {
  document.addEventListener('selectionchange', () => {
    const element = nativeSelection();
    const view = element?.closest(viewTag);
    const host = view && editorAround(element, view);
    if (host?.selection.value.some(({ type }) => type === 'text')) {
      drop(host, selection => selection.clear(['text']));
    }
  });
}
