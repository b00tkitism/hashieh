import { getLinesRTL } from '@blocksuite/affine-gfx-text';
import { expect, test } from 'vitest';

const wrapped = (...lines: string[]) => lines.map(insert => [{ insert }]);

test('a piece of a wrapped line runs like its line', () => {
  expect(
    getLinesRTL(
      'سلام English words\nHello سلام\n\n12',
      wrapped('سلام ', 'English ', 'words', 'Hello ', 'سلام', '', '12')
    )
  ).toEqual([true, true, true, false, false, false, false]);
});
