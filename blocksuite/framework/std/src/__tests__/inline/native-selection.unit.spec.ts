import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  isSelectionReversed,
  selectRange,
} from '../../inline/range/native-selection.js';

describe('native selection', () => {
  let root: HTMLElement;
  let first: Node;
  let second: Node;
  const selection = () => document.getSelection() as Selection;

  beforeEach(() => {
    root = document.createElement('div');
    root.innerHTML = '<p>first</p><p>second</p>';
    [first, second] = [...root.children].map(line => line.firstChild as Node);
    document.body.append(root);
  });
  afterEach(() => {
    selection().removeAllRanges();
    root.remove();
  });

  test('knows at which end the user was', () => {
    for (const [anchor, focus, expected] of [
      [[first, 1], [first, 3], false],
      [[first, 3], [first, 1], true],
      [[first, 3], [first, 3], false],
      [[first, 3], [second, 1], false],
      [[second, 1], [first, 3], true],
      // One end is around the other.
      [[root, 0], [second, 1], false],
      [[second, 1], [root, 0], true],
      [[root, 2], [first, 1], true],
    ] as [[Node, number], [Node, number], boolean][]) {
      selection().setBaseAndExtent(...anchor, ...focus);
      expect(isSelectionReversed(selection())).toBe(expected);
    }
    selection().removeAllRanges();
    expect(isSelectionReversed(selection())).toBe(false);
  });

  test('selects a range in both directions', () => {
    const range = document.createRange();
    range.setStart(first, 1);
    range.setEnd(second, 2);
    for (const reverse of [true, false, true]) {
      selectRange(range, reverse);
      const { anchorNode, anchorOffset, focusNode, focusOffset } = selection();
      const ends = [
        [anchorNode, anchorOffset],
        [focusNode, focusOffset],
      ];
      expect(reverse ? ends.reverse() : ends).toEqual([
        [first, 1],
        [second, 2],
      ]);
      expect(isSelectionReversed(selection())).toBe(reverse);
    }
  });
});
