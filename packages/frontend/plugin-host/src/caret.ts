import { type EditorHost, TextSelection } from '@blocksuite/affine/std';
import type { InlineRootElement } from '@blocksuite/affine/std/inline';

/** The caret in the own text of a block. */
export type Caret = {
  id: string;
  offset: number;
  /** All text of the block. */
  text: string;
};

function inlineEditorAt(editor: EditorHost, node: Node | null | undefined) {
  return node ? editor.std.range.getClosestInlineEditor(node) : null;
}

/** The inline editor with the caret, and its block if the text is its own. */
function inlineCaret(editor: EditorHost) {
  const { range } = editor.std;
  const start = range.value?.startContainer;
  const inline = inlineEditorAt(editor, start);
  const block = start && range.getClosestBlock(start);
  const text = block?.model.text?.yText;
  return inline && block && text && inline.yText === text
    ? { inline, block, text }
    : undefined;
}

/**
 * Undefined while an input method composes, with selected text, and in a cell,
 * a caption or a title.
 */
export function caretOf(editor: EditorHost): Caret | undefined {
  const found = inlineCaret(editor);
  const at = found?.inline.getInlineRange();
  if (!found || !at || at.length || found.inline.isComposing) {
    return undefined;
  }
  const text = found.text.toString();
  // Offsets in the string would not be those of the block.
  return text.length === found.text.length
    ? { id: found.block.blockId, offset: at.index, text }
    : undefined;
}

const isAndroid = () =>
  /Android/i.test(navigator.userAgent) || 'AffineAndroidIME' in globalThis;

/**
 * On-screen keyboards of Android compose every word. The note only gets it at
 * the end, so read what is on the screen. The text ends at the caret.
 */
export function composedCaret(editor: EditorHost): Caret | undefined {
  const found = inlineCaret(editor);
  const selection = document.getSelection();
  const node = selection?.focusNode;
  const line = (node instanceof Element ? node : node?.parentElement)?.closest<
    Element & { startOffset?: number }
  >('v-line');
  if (!found?.inline.isComposing || !selection || !line || !isAndroid()) {
    return undefined;
  }
  const before = document.createRange();
  before.setStart(line, 0);
  before.setEnd(selection.focusNode as Node, selection.focusOffset);
  let text = found.text.toString().slice(0, line.startOffset ?? 0);
  for (const el of before
    .cloneContents()
    .querySelectorAll('[data-v-text="true"],[data-v-embed="true"]')) {
    if (el.matches('[data-v-embed]')) {
      text += '\uFFFC';
    } else if (!el.closest('[data-v-embed]')) {
      text += el.textContent?.replaceAll(/[\u200B\u200C]/g, '') ?? '';
    }
  }
  return { id: found.block.blockId, offset: text.length, text };
}

/** End a composition, so that the note gets its text. */
export async function endComposition(
  editor: EditorHost,
  isDone: () => boolean
) {
  if (isComposingIn(editor)) {
    const { activeElement } = document;
    const selection = document.getSelection();
    const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
    if (activeElement instanceof HTMLElement) {
      activeElement.blur();
      activeElement.focus({ preventScroll: true });
    }
    if (range?.startContainer.isConnected) {
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
  }
  for (let i = 0; i < 30 && !isDone(); i++) {
    await new Promise(requestAnimationFrame);
  }
}

export function isComposingIn(editor: EditorHost) {
  const { range } = editor.std;
  return (
    !!range.binding?.isComposing ||
    !!inlineEditorAt(editor, range.value?.startContainer)?.isComposing
  );
}

/** Neither code, nor a formula, nor the place of a link to a note. */
export function isPlainText(
  editor: EditorHost,
  id: string,
  offset: number,
  length: number
) {
  let index = 0;
  const runs = editor.store.getBlock(id)?.model.text?.yText.toDelta() ?? [];
  for (const { insert, attributes } of runs) {
    const end = index + (typeof insert === 'string' ? insert.length : 1);
    if (
      index < offset + length &&
      end > offset &&
      (typeof insert !== 'string' ||
        ['code', 'latex', 'reference', 'mention', 'footnote'].some(
          name => attributes?.[name]
        ))
    ) {
      return false;
    }
    index = end;
  }
  return true;
}

/**
 * Call `typed` once the inline editor has put an input into its text. Some
 * inputs never get there, such as Enter, so the next one ends the wait.
 */
export function onceTyped(
  editor: EditorHost,
  { target, data }: InputEvent | CompositionEvent,
  typed: () => void
) {
  const inline =
    inlineEditorAt(editor, editor.std.range.value?.startContainer) ??
    inlineEditorAt(editor, target instanceof Node ? target : null);
  let stopped = false;
  // Android draws the text anew for each input, and the caret comes back later.
  const drawn = async () => {
    await inline?.waitForUpdate();
    for (let i = 0; i < 10 && !stopped; i++) {
      await new Promise(requestAnimationFrame);
      if (caretOf(editor)) {
        break;
      }
    }
    if (!stopped) {
      typed();
    }
  };
  const subscription = inline?.slots.inputting.subscribe(value => {
    if (!isAndroid()) {
      subscription?.unsubscribe();
      typed();
    } else if (value === (data ?? '')) {
      // Inputs wait for each other there, so this can still be an earlier one
      // with the same text. Go on until the next input.
      drawn().catch(console.error);
    }
  });
  return () => {
    stopped = true;
    subscription?.unsubscribe();
  };
}

/** Resolves when the text with the caret is on the screen. */
export async function whenDrawn(editor: EditorHost) {
  await inlineCaret(editor)?.inline.waitForUpdate();
}

/** Put back what an input method has written over the drawn text. */
export function drawTextAgain(editor: EditorHost) {
  const inline = inlineEditorAt(editor, editor.std.range.value?.startContainer);
  if (inline) {
    const at = inline.getInlineRange();
    inline.rerenderWholeEditor();
    inline
      .waitForUpdate()
      .then(() => inline.setInlineRange(at))
      .catch(console.error);
  }
}

/**
 * Returns a function that selects again what is selected now, also in a cell.
 * It returns false if that is no longer possible.
 */
export function keepSelection(editor: EditorHost) {
  const { range, selection } = editor.std;
  const selected = selection.value;
  const text = selected.find(item => item instanceof TextSelection);
  const native = range.value;
  const start = native?.startContainer;
  const element = start instanceof Element ? start : start?.parentElement;
  // The editor does not know where the caret is in the text of a cell.
  const cell =
    text || !element || !editor.contains(element)
      ? undefined
      : element.closest<InlineRootElement>('[data-v-root]')?.inlineEditor;
  // What the cell knows lags behind the keys.
  const at = native && cell?.toInlineRange(native);
  return () => {
    // A cell of a database is only edited while it is selected.
    const drawn =
      at && cell?.mounted && !cell.isReadonly ? cell.toDomRange(at) : null;
    if (cell && !drawn) {
      return false;
    }
    if (!editor.contains(document.activeElement)) {
      editor.focus({ preventScroll: true });
    }
    selection.set(selected);
    // The editor would do this later, but a paste goes to the caret.
    if (text) {
      range.syncTextSelectionToRange(text);
    } else if (cell && at && drawn) {
      cell.setInlineRange(at);
      range.set(drawn);
    } else {
      document.getSelection()?.removeAllRanges();
    }
    return true;
  };
}

/** The block, and the offset in its own text, under a point of the window. */
export function placeAt(editor: EditorHost, x: number, y: number) {
  const { range } = editor.std;
  const caret = document.caretRangeFromPoint?.(x, y);
  const position = caret
    ? undefined
    : (
        document as {
          caretPositionFromPoint?(
            x: number,
            y: number
          ): { offsetNode: Node; offset: number } | null;
        }
      ).caretPositionFromPoint?.(x, y);
  const native = caret ?? document.createRange();
  if (position) {
    native.setStart(position.offsetNode, position.offset);
  }
  const inside = editor.contains(native.startContainer);
  const under = document.elementFromPoint(x, y);
  const block =
    (under && editor.contains(under) ? range.getClosestBlock(under) : null) ??
    (inside ? range.getClosestBlock(native.startContainer) : null);
  if (!block) {
    return undefined;
  }
  const inline = inside ? inlineEditorAt(editor, native.startContainer) : null;
  const text = block.model.text?.yText;
  const offset =
    inline &&
    text &&
    inline.yText === text &&
    block.contains(inline.rootElement)
      ? inline.toInlineRange(native)?.index
      : undefined;
  return { id: block.blockId, offset };
}
