import { type EditorHost, SurfaceSelection } from '@blocksuite/affine/std';
import {
  GfxBlockElementModel,
  GfxControllerIdentifier,
} from '@blocksuite/affine/std/gfx';

// A plugin's view is not part of the note's text, so the editor must not turn
// what happens in it into a text selection. It then also keeps the selection it
// had. Its key and clipboard handlers listen on the document and act on that
// selection, whichever element has focus: Enter or a paste in a card's input
// would change the note. So only one of the two has a selection or the focus at
// a time, and it is the one that the user turned to last.
//
// A canvas works the same way: its keys act on the selected objects, or choose a
// tool, unless something there is open for editing. So a view that gets the
// focus opens the note around it.

type EditorSelection = EditorHost['selection'];

/** The view that an element belongs to. A line of the note in it does not. */
function viewAround(element: Element | null | undefined, viewTag: string) {
  const found = element?.closest<HTMLElement>(`${viewTag}, [data-ext-slot]`);
  return found?.localName === viewTag ? found : undefined;
}

/**
 * The editor around a view, unless the target is in an editor of its own or in
 * a line of the note that the view shows.
 */
function editorAround(target: EventTarget | null, view: Element) {
  const host = view.closest<EditorHost>('editor-host');
  return host &&
    target instanceof Element &&
    target.closest('editor-host') === host &&
    viewAround(target, view.localName) === view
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

/** The canvas that a view is on, and the object there that contains it. */
function canvasAround(host: EditorHost, view: Element) {
  const root = view.closest('affine-edgeless-root');
  if (!root || root.closest('editor-host') !== host) {
    return undefined;
  }
  const id = view.closest<HTMLElement>('[data-block-id]')?.dataset.blockId;
  let block = id ? host.store.getModelById(id) : null;
  while (block && !(block instanceof GfxBlockElementModel)) {
    block = block.parent;
  }
  return { gfx: host.std.get(GfxControllerIdentifier), block };
}

// Not from the canvas, which can hear of a change later than this file.
const objectsOf = (selection: EditorSelection) =>
  selection
    .getGroup('gfx')
    .filter((item): item is SurfaceSelection => item.is(SurfaceSelection))
    .filter(item => !item.isEmpty());

const isPlaceholder = ({ editing, elements }: SurfaceSelection) =>
  editing && !elements.length;

/** Whether the canvas, if there is one, leaves the keys to the view. */
function isOpen(host: EditorHost, view: Element) {
  const canvas = canvasAround(host, view);
  return (
    !canvas ||
    objectsOf(host.selection).some(
      item =>
        isPlaceholder(item) ||
        (item.editing &&
          !!canvas.block &&
          item.elements.includes(canvas.block.id))
    )
  );
}

const isMarked = (selection: EditorSelection) =>
  objectsOf(selection).some(isPlaceholder);

// The editor whose canvas gives its keys to a view, although nothing is open.
let held: EditorHost | undefined;

function holding() {
  if (held && !isMarked(held.selection)) {
    held = undefined;
  }
  return held;
}

function unmark(selection: EditorSelection) {
  selection.setGroup(
    'gfx',
    selection
      .getGroup('gfx')
      .filter(item => !item.is(SurfaceSelection) || !isPlaceholder(item))
  );
}

/** Give the keys back to that canvas. */
function release() {
  const host = holding();
  if (host) {
    unmark(host.selection);
    held = undefined;
  }
}

function openAround(host: EditorHost, view: Element) {
  if (holding() !== host) {
    release();
  }
  const canvas = canvasAround(host, view);
  if (!canvas || isOpen(host, view)) {
    return;
  }
  const { gfx, block } = canvas;
  if (block && !block.isLocked()) {
    gfx.selection.set({ elements: [block.id], editing: true });
  } else if (gfx.surface) {
    held = host;
    const { id } = gfx.surface;
    gfx.selection.set([host.selection.create(SurfaceSelection, id, [], true)]);
  }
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

const elementAt = (node: Node) =>
  node instanceof Element ? node : node.parentElement;

function nativeSelection(viewTag: string) {
  const selection = document.getSelection();
  if (!selection?.rangeCount) {
    return null;
  }
  const range = selection.getRangeAt(0);
  const common = elementAt(range.commonAncestorContainer);
  if (
    viewAround(common, viewTag) &&
    !viewAround(elementAt(range.startContainer), viewTag) &&
    !viewAround(elementAt(range.endContainer), viewTag)
  ) {
    // A range across two slots of one view has its common ancestor in the
    // view's frame, not in a slot.
    return elementAt(range.startContainer);
  }
  return common;
}

function focusedElement() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) {
    element = element.shadowRoot.activeElement;
  }
  return element instanceof HTMLElement ? element : undefined;
}

/** The view that has the focus, or else the one with selected text. */
function viewInUse(viewTag: string) {
  return (
    viewAround(document.activeElement, viewTag) ??
    (document.getSelection()?.isCollapsed
      ? undefined
      : viewAround(nativeSelection(viewTag), viewTag))
  );
}

/**
 * Undo brings back the selection from the time of the change, and with it the
 * mark of a view that had the keys then. It holds only if a view has them now.
 */
function checkMark(selection: EditorSelection, viewTag: string) {
  if (!isMarked(selection) || holding()?.selection === selection) {
    return;
  }
  const view = viewInUse(viewTag);
  const host = view?.closest<EditorHost>('editor-host');
  if (view && host?.selection === selection && canvasAround(host, view)) {
    held = host;
  } else {
    unmark(selection);
  }
}

const watched = new WeakSet<EditorSelection>();

/**
 * Selecting blocks or images ends what the view had. The browser would keep
 * both, and send the clipboard events to the view. For text, the editor already
 * moves or clears the native selection. On a canvas, so does selecting another
 * object or closing the note.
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
  let known = blocks();
  let shown = objectsOf(selection);
  // This lives as long as the selection it listens to.
  selection.slots.changed.subscribe(() => {
    const previous = known;
    const before = shown;
    known = blocks();
    shown = objectsOf(selection);
    // Moving the pointer over a canvas reports a change too.
    const sameBlocks = known.every(item => previous.includes(item));
    const sameObjects =
      shown.length === before.length &&
      shown.every((item, i) => item.equals(before[i]));
    if (sameBlocks && sameObjects) {
      return;
    }
    // Later, as the canvas may still have to hear of this change.
    queueMicrotask(() => checkMark(selection, viewTag));
    const inView = (element: Element | null) => {
      const view = viewAround(element, viewTag);
      const host = view && editorAround(element, view);
      return (
        !!host &&
        host.selection === selection &&
        !(sameBlocks && isOpen(host, view))
      );
    };
    const focused = focusedElement();
    if (inView(document.activeElement) && focused && !isButton(focused)) {
      focused.blur();
    }
    if (inView(nativeSelection(viewTag))) {
      document.getSelection()?.removeAllRanges();
    }
  });
}

/** The whole editable element that the target is in, within the view. */
function editableAround(
  target: EventTarget | null | undefined,
  view: HTMLElement
) {
  let field = target instanceof HTMLElement ? target : null;
  if (!field?.isContentEditable) {
    return undefined;
  }
  while (field.parentElement?.isContentEditable && field !== view) {
    field = field.parentElement;
  }
  return field;
}

/**
 * Chromium selects all of the outermost editable element, so the whole note,
 * and moves the focus there. The next key would then change the note.
 */
function selectAllIn(view: HTMLElement, target: EventTarget | undefined) {
  const field = editableAround(target, view);
  if (field) {
    document.getSelection()?.selectAllChildren(field);
  }
}

function fieldAt(node: Node, viewTag: string) {
  const element = elementAt(node);
  const view = viewAround(element, viewTag);
  const field =
    element &&
    view &&
    editorAround(element, view) &&
    editableAround(element, view);
  return field ? { field, view } : undefined;
}

/** What holds the lines of a note together. Each line is editable itself. */
function linesAround(element: Element | null, host: EditorHost) {
  const editable = element?.closest<HTMLElement>('[contenteditable]');
  return (
    (editable?.dataset.vRoot
      ? editable.parentElement?.closest('[contenteditable]')
      : editable) ?? host
  );
}

/**
 * The places in the note's own text just before and just after a place in a
 * view. They can be in lines that the view shows.
 */
function textAround(
  place: Range,
  view: HTMLElement,
  viewTag: string,
  host: EditorHost
) {
  // Not the cells of a table or another note on the canvas.
  const lines = linesAround(
    (view.closest('[data-v-token]') ?? view).parentElement,
    host
  );
  const texts = [...lines.querySelectorAll('[data-v-text]')];
  const isAfter = (element: Element) => place.comparePoint(element, 0) > 0;
  const isUsable = (element: Element) =>
    !viewAround(element, viewTag) &&
    !element.closest('[data-v-token]') &&
    linesAround(element, host) === lines &&
    // A folded line is there, but not shown.
    element.getClientRects().length > 0 &&
    !!host.range.getClosestInlineEditor(element);
  const pointIn = (element: Element | undefined, atEnd: boolean) => {
    const node = [...(element?.childNodes ?? [])].find(
      child => child instanceof Text
    );
    return node && { node, offset: atEnd ? node.length : 0 };
  };
  return {
    before: pointIn(
      texts.findLast(text => !isAfter(text) && isUsable(text)),
      true
    ),
    after: pointIn(
      texts.find(text => isAfter(text) && isUsable(text)),
      false
    ),
  };
}

// Where a selection ended when a key began to extend it.
let extended: { node: Node; offset: number } | undefined;

function noteExtension({ shiftKey }: KeyboardEvent) {
  const { focusNode: node, focusOffset: offset = 0 } =
    document.getSelection() ?? {};
  extended = shiftKey && node ? { node, offset } : undefined;
}

/**
 * WebKit lets a selection cross the edge between the note and an editable
 * element in a view, as it does with a triple click on the element's last line.
 * What is typed then replaces a part of both. Chromium ends the selection at
 * that element, or at the view if it comes from the note.
 *
 * The editor knows only selections that end in its own text. So one from the
 * note ends in the text beside that place in the view. A key that gets no
 * further that way takes it to the text on the other side.
 */
function keepSelectionApart(viewTag: string) {
  const selection = document.getSelection();
  const {
    anchorNode,
    anchorOffset = 0,
    focusNode,
    focusOffset = 0,
  } = selection ?? {};
  if (!selection || !anchorNode || !focusNode) {
    return;
  }
  const endAt = (node: Node, offset: number) =>
    selection.setBaseAndExtent(anchorNode, anchorOffset, node, offset);
  const endIn = (element: Element, atEnd: boolean) =>
    endAt(element, atEnd ? element.childNodes.length : 0);

  const from = fieldAt(anchorNode, viewTag);
  if (from) {
    const { field } = from;
    if (!field.contains(focusNode)) {
      const inside = document.createRange();
      inside.selectNodeContents(field);
      endIn(field, inside.comparePoint(focusNode, focusOffset) > 0);
    }
    return;
  }
  const element = elementAt(focusNode);
  const view = viewAround(element, viewTag);
  const host = view && editorAround(element, view);
  if (
    !host ||
    viewAround(elementAt(anchorNode), viewTag) === view ||
    // The editor itself can end a selection at an inline view.
    (view.closest('[data-v-token]') && !editableAround(element, view))
  ) {
    return;
  }
  const place = document.createRange();
  place.setStart(focusNode, focusOffset);
  const isBelow = place.comparePoint(anchorNode, anchorOffset) > 0;
  const { before, after } = textAround(place, view, viewTag, host);
  const [near, far] = isBelow ? [after, before] : [before, after];
  const isStuck =
    near && extended?.node === near.node && extended.offset === near.offset;
  extended = undefined;
  const end = (isStuck && far) || near;
  if (end) {
    // WebKit reports no change if it already took the text there for the end.
    selection.collapse(anchorNode, anchorOffset);
    selection.extend(end.node, end.offset);
  } else if (!view.contains(anchorNode)) {
    endIn(view, isBelow);
  }
}

/**
 * Chromium cannot replace several lines with a view between them. It can put the
 * caret into the view and then never end the composition, so that the note gets
 * no text any more. So let it replace only the text in the first line. The other
 * lines stay on the page until the end, when the editor deletes them.
 */
function composeInFirstLine({ target }: CompositionEvent, viewTag: string) {
  const host =
    target instanceof Element && target.closest<EditorHost>('editor-host');
  const range = host && host.range.value;
  if (
    !range ||
    // Only with a selection over several lines, which the editor knows by now.
    !host.range.binding?.isComposing ||
    ![...host.querySelectorAll(viewTag)].some(view =>
      range.intersectsNode(view)
    )
  ) {
    return;
  }
  const line = host.range.getClosestInlineEditor(range.startContainer);
  const selected = line?.toInlineRange(range);
  const text = selected && line?.toDomRange(selected);
  if (text) {
    document
      .getSelection()
      ?.setBaseAndExtent(
        text.startContainer,
        text.startOffset,
        text.endContainer,
        text.endOffset
      );
  }
}

/**
 * In an empty editable element, WebKit deletes the edge between the view and
 * the text after it, and leaves the caret there.
 */
function keepDeletionInside(event: InputEvent, view: HTMLElement) {
  const field = editableAround(event.composedPath()[0], view);
  if (
    field?.getRootNode() === document &&
    event.inputType.startsWith('delete') &&
    event
      .getTargetRanges()
      .some(
        ({ startContainer, endContainer }) =>
          !field.contains(startContainer) || !field.contains(endContainer)
      )
  ) {
    event.preventDefault();
  }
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
    if (host.selection.getGroup('note').length) {
      drop(host, selection => selection.setGroup('note', []));
      // The browser moves its own selection to a field, but not to a canvas or
      // a link. Left in the note, it would still take the clipboard events there.
      if (!isField(target) && !view.contains(nativeSelection(view.localName))) {
        document.getSelection()?.removeAllRanges();
      }
    }
    keepSelectionApart(view.localName);
    openAround(host, view);
  };
  for (const name of inputEvents) {
    view.addEventListener(name, enter, { capture: true });
  }
  view.addEventListener('beforeinput', event =>
    keepDeletionInside(event, view)
  );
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
  // Some keys of a canvas also act on a note that is open for editing.
  view.addEventListener('keydown', event => {
    const button = isButton(event.composedPath()[0]);
    const { key } = event;
    const host = editorAround(event.target, view);
    const typed =
      (key.length === 1 || key === 'Enter') &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey;
    if (
      event.defaultPrevented ||
      ((key === 'Enter' || key === ' ') && button) ||
      (typed && !button && host && canvasAround(host, view))
    ) {
      event.stopPropagation();
    }
  });
}

/**
 * Selecting text in a view ends the selection in the note, as selecting other
 * text in the note does. Pressing a button does not, though WebKit then puts a
 * caret in it.
 */
export function separateSelection(viewTag: string) {
  let pressed = false;
  document.addEventListener(
    'keydown',
    event => {
      // The browser may not have reported yet what the last key selected.
      if (!pressed) {
        keepSelectionApart(viewTag);
      }
      noteExtension(event);
    },
    true
  );
  // After the editor, which has to see all that is selected.
  document.addEventListener('compositionstart', event =>
    composeInFirstLine(event, viewTag)
  );
  document.addEventListener('selectionchange', () => {
    // The browser is still changing what the pointer selects.
    if (!pressed) {
      keepSelectionApart(viewTag);
    }
    const element = nativeSelection(viewTag);
    if (document.getSelection()?.isCollapsed && element?.closest(buttons)) {
      return;
    }
    const view = viewAround(element, viewTag);
    const host = view && editorAround(element, view);
    if (host) {
      if (host.selection.getGroup('note').length) {
        drop(host, selection => selection.setGroup('note', []));
      }
      openAround(host, view);
    }
  });

  // Select all, from a key of any keyboard layout or from a menu. The event goes
  // to what the browser is about to select.
  document.addEventListener(
    'pointerdown',
    ({ button }) => {
      pressed = button === 0;
      extended = undefined;
    },
    true
  );
  for (const name of ['pointerup', 'pointercancel']) {
    document.addEventListener(
      name,
      () => {
        pressed = false;
        keepSelectionApart(viewTag);
      },
      true
    );
  }
  document.addEventListener(
    'selectstart',
    event => {
      const active = document.activeElement;
      const view = viewAround(active, viewTag);
      const target = focusedElement();
      if (
        !pressed &&
        view &&
        event.target !== view &&
        event.target instanceof Node &&
        event.target.contains(view) &&
        editorAround(active, view) &&
        !isButton(target)
      ) {
        event.preventDefault();
        selectAllIn(view, target);
      }
    },
    true
  );

  // The canvas gets its keys back when nothing in a view has them any more.
  // A window that loses the focus still knows its focused element.
  const inView = (element: Element | null) => !!viewAround(element, viewTag);
  const check = (next: Element | null = null) => {
    const host = holding();
    if (!host || inView(next) || viewInUse(viewTag)) {
      return;
    }
    const inNote = (element: Element | null) =>
      element instanceof HTMLElement &&
      element.isContentEditable &&
      host.contains(element);
    if (inNote(next)) {
      // The selection follows the focus.
      return;
    }
    release();
    const selected = nativeSelection(viewTag);
    // An arrow key can move the caret out of the view, into the text of a note
    // that is not open.
    if (inNote(selected) && !inView(selected)) {
      focusedElement()?.blur();
      document.getSelection()?.removeAllRanges();
    }
  };
  document.addEventListener('selectionchange', () => check());
  document.addEventListener(
    'focusout',
    ({ relatedTarget }) =>
      check(relatedTarget instanceof Element ? relatedTarget : null),
    true
  );
  // The browser does not report every element that it removes.
  document.addEventListener('keydown', () => check(), true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      release();
    }
  });
}
