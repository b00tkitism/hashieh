import type { Element, Nodes } from 'hast';

import { type Direction, getTextDirection } from '../../utils/text-direction';

const TEXT_BLOCK = /^(p|h[1-6]|blockquote|figcaption|ul|ol|li|td|th)$/;
const CHILDREN = 'affine-block-children-container';

/**
 * Marks the text that runs from right to left, as the editor shows it. Text
 * from left to right gets no mark, except within such text.
 */
export function addTextDirection(node: Nodes, outer: Direction = 'ltr') {
  if (!('children' in node)) return;
  let direction = outer;
  if (node.type === 'element') {
    const { properties, tagName } = node;
    const isIndented = [properties.className].flat().includes(CHILDREN);
    if (tagName === 'pre') {
      direction = 'ltr';
    } else if (isIndented || TEXT_BLOCK.test(tagName)) {
      direction = getTextDirection(getText(node)) ?? outer;
    }
    if (direction !== outer) properties.dir = direction;
    if (isIndented && direction === 'rtl') {
      properties.style = `${properties.style ?? ''}`.replace(
        'padding-left',
        'padding-right'
      );
    }
  }
  node.children.forEach(child => addTextDirection(child, direction));
}

const getText = (node: Element | Element['children'][number]): string =>
  node.type === 'text'
    ? node.value
    : 'children' in node
      ? node.children.map(getText).join('')
      : '';
