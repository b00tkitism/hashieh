/** Whether the user selected from the end to the start. */
export function isSelectionReversed({
  anchorNode,
  anchorOffset,
  focusNode,
  focusOffset,
}: Selection) {
  if (!anchorNode || !focusNode) return false;
  const range = document.createRange();
  range.setStart(focusNode, focusOffset);
  // This moves the start as well if the anchor is in front of it.
  range.setEnd(anchorNode, anchorOffset);
  return !range.collapsed;
}

/** Whether what is typed goes to this place already. */
function hasFocus(node: Node) {
  const { activeElement } = document;
  if (
    !(activeElement instanceof HTMLElement) ||
    !activeElement.isContentEditable ||
    !activeElement.contains(node)
  ) {
    return false;
  }
  // A cell has its own focus, although it is in the text of the page.
  const element = node instanceof Element ? node : node.parentElement;
  const island = element?.closest('[contenteditable="false"]');
  return !island || island.contains(activeElement);
}

/**
 * Select this range in the page. A range has no direction, but the next
 * Shift+Arrow moves the end at which the user was.
 */
export function selectRange(range: Range, reverse = false) {
  const selection = document.getSelection();
  if (!selection) return;
  const start = [range.startContainer, range.startOffset] as const;
  const end = [range.endContainer, range.endOffset] as const;
  const [anchor, focus] = reverse ? [end, start] : [start, end];
  // To select it again would lose the column in which the caret moves up and
  // down, and on which side of a line break it is.
  if (
    selection.anchorNode === anchor[0] &&
    selection.anchorOffset === anchor[1] &&
    selection.focusNode === focus[0] &&
    selection.focusOffset === focus[1] &&
    hasFocus(anchor[0])
  ) {
    return;
  }
  // Browsers move the focus to the text only if the selection changes.
  selection.removeAllRanges();
  selection.setBaseAndExtent(...anchor, ...focus);
}
