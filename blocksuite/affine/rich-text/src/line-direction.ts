import type { Direction } from '@blocksuite/affine-shared/utils';

import type { RichText } from './rich-text.js';

/**
 * The browser takes the direction of a line from its first letter (`dir=auto`).
 * Lines without a letter are here. They run like the line before them, so that
 * the caret and the bullet do not jump when the first letter comes.
 */
const followers = new Set<RichText>();
let frame = 0;

export function followLine(line: RichText, follows: boolean) {
  if (follows) {
    followers.add(line);
  } else {
    followers.delete(line);
  }
  if (followers.size) {
    frame ||= requestAnimationFrame(updateFollowers);
  }
}

function updateFollowers() {
  frame = 0;
  const known = new Map<RichText, Direction>();
  for (const follower of followers) {
    if (!isText(follower)) continue;
    const passed: RichText[] = [];
    let line: RichText | null = follower;
    let direction: Direction | null = null;
    while (line && !direction) {
      direction = known.get(line) ?? line.direction;
      passed.push(line);
      line = direction ? null : getLineBefore(line);
    }
    direction ??= document.documentElement.dir === 'rtl' ? 'rtl' : 'ltr';
    for (const line of passed) known.set(line, direction);
    const isAfterRtl = direction === 'rtl';
    if (follower.isAfterRtl === isAfterRtl) continue;
    follower.isAfterRtl = isAfterRtl;
    follower.dispatchEvent(new Event('line-direction', { bubbles: true }));
  }
}

function getLineBefore(line: RichText) {
  const host = line.closest('editor-host');
  const area = line.closest('affine-edgeless-note, affine-edgeless-text');
  const root = area ?? host;
  if (!root) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  walker.currentNode = line;
  let node: Node | null;
  while ((node = walker.previousNode())) {
    if (
      (node as Element).localName === 'rich-text' &&
      isText(node as RichText) &&
      (node as Element).closest('editor-host') === host
    ) {
      return node as RichText;
    }
  }
  const title = host
    ?.closest('.affine-page-viewport')
    ?.querySelector<RichText>('doc-title rich-text');
  return title && title !== line ? title : null;
}

/** Not code or a formula, which always run from left to right. */
const isText = (line: RichText) =>
  line.closest<HTMLElement>('[dir]')?.dir === 'auto';
