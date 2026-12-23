import type { InlineRange, TextPoint } from '../types.js';
import { calculateTextLength, getTextNodesFromElement } from './text.js';

/**
 * A token is a run of several characters that is shown as one object. Its
 * renderer keeps the text in a hidden `v-text` in an element with
 * `data-v-token`. The caret cannot be in there, and an edit deletes the token
 * as a whole.
 */
export const isInToken = (text: Text) =>
  !!text.parentElement?.closest('[data-v-token]');

/** Whether this is an element around a token, where the caret can end up. */
export const isBesideToken = (node: Node) =>
  node instanceof Element &&
  !node.closest('[data-v-token]') &&
  !!node.closest('v-element')?.querySelector('[data-v-token]');

/**
 * The browser can put an end of a selection on an element beside a token, or in
 * the token. Get the same place in the text before or after the token.
 */
export function textPointBesideToken(
  node: Node,
  offset: number
): TextPoint | null {
  const element = node instanceof Element ? node : node.parentElement;
  const run = element?.closest('v-element');
  const line = run?.querySelector('[data-v-token]') && run.closest('v-line');
  if (!line) return null;
  const place = document.createRange();
  place.setStart(node, offset);
  const texts = getTextNodesFromElement(line);
  const index = texts.findIndex(text => place.comparePoint(text, 0) >= 0);
  const next = texts[index];
  if (next && !isInToken(next)) return [next, 0];
  const previous = texts.at(index < 0 ? -1 : index - 1);
  return previous ? [previous, calculateTextLength(previous)] : null;
}

/** Extend a range that is going to be deleted over the tokens in it. */
export function growOverTokens(
  rootElement: HTMLElement,
  { index, length }: InlineRange
): InlineRange {
  let start = index;
  let end = index + length;
  let offset = 0;
  for (const line of rootElement.querySelectorAll('v-line')) {
    for (const text of getTextNodesFromElement(line)) {
      const next = offset + calculateTextLength(text);
      if (offset < index + length && next > index && isInToken(text)) {
        start = Math.min(start, offset);
        end = Math.max(end, next);
      }
      offset = next;
    }
    // The line break.
    offset += 1;
  }
  return { index: start, length: end - start };
}
