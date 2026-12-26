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
    if (line.isAfterRtl) line.isAfterRtl = false;
  }
  if (followers.size) {
    frame ||= requestAnimationFrame(updateFollowers);
  }
}

function updateFollowers() {
  frame = 0;
  const known = new Map<RichText, Direction>();
  for (const follower of followers) {
    if (!follower.isConnected) {
      followers.delete(follower);
      continue;
    }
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

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(node) {
      const tag = (node as Element).localName;
      if (SKIP_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;
      return tag === 'rich-text'
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });
  walker.currentNode = line;
  let node: Node | null;
  while ((node = walker.previousNode())) {
    if (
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

const SKIP_TAGS = new Set(['affine-code', 'svg', 'v-line']);

/** Not code or a formula, which always run from left to right. */
const isText = (line: RichText) => {
  if (line.closest('affine-code')) return false;
  const dirEl = line.closest<HTMLElement>('[dir]');
  if (dirEl?.dir !== 'auto') return false;
  const block = line.closest('[data-block-id]');
  return !block || dirEl.closest('[data-block-id]') === block;
};
