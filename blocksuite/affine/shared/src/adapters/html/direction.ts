import type { Element, Nodes } from 'hast';

import { type Direction, getTextDirection } from '../../utils/text-direction';

const TEXT_BLOCK = /^(p|h[1-6]|blockquote|figcaption|ul|ol|li|td|th)$/;
const LEAD_BLOCK = /^(p|h[1-6]|blockquote)$/;
const CHILDREN = 'affine-block-children-container';

/**
 * Marks the text that runs from right to left, as the editor shows it. Text
 * from left to right gets no mark, except within such text.
 */
export function addTextDirection(
  node: Nodes,
  outer: Direction = 'ltr',
  inherited?: Direction
) {
  if (!('children' in node)) return;
  let direction = outer;
  if (node.type === 'element') {
    const { properties, tagName } = node;
    const isIndented = hasClass(node, CHILDREN);
    if (tagName === 'pre') {
      direction = 'ltr';
    } else if (isIndented) {
      direction = inherited ?? getTextDirection(getText(node)) ?? outer;
    } else if (TEXT_BLOCK.test(tagName)) {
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
  let leadDirection: Direction | undefined;
  for (const child of node.children) {
    if (child.type === 'element' && LEAD_BLOCK.test(child.tagName)) {
      leadDirection = getTextDirection(getText(child)) ?? direction;
      addTextDirection(child, direction);
    } else if (child.type === 'element' && hasClass(child, CHILDREN)) {
      addTextDirection(child, direction, leadDirection);
      leadDirection = undefined;
    } else {
      leadDirection = undefined;
      addTextDirection(child, direction);
    }
  }
}

const hasClass = (node: Element, name: string) =>
  [node.properties.className].flat().includes(name);

const getText = (node: Element | Element['children'][number]): string =>
  node.type === 'text'
    ? node.value
    : node.type === 'element' &&
        (node.tagName === 'pre' || node.tagName === 'code')
      ? ''
      : 'children' in node
        ? node.children.map(getText).join('')
        : '';
