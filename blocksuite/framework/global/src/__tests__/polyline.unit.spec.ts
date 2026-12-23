import { expect, test } from 'vitest';

import type { IVec } from '../gfx/model/index.js';
import { Polyline } from '../gfx/polyline.js';

test('a line without length has a point at every offset', () => {
  const points: IVec[] = [
    [3, 4],
    [3, 4],
  ];
  for (const ratio of [0, 0.3, 0.5, 1]) {
    expect(Polyline.pointAt(points, ratio)).toEqual([3, 4]);
  }
});

test('equal points do not change where an offset lies', () => {
  const points: IVec[] = [
    [0, 0],
    [0, 0],
    [10, 0],
    [10, 0],
    [10, 10],
  ];
  expect(Polyline.pointAt(points, 0.25)).toEqual([5, 0]);
  expect(Polyline.pointAt(points, 0.5)).toEqual([10, 0]);
  expect(Polyline.pointAt(points, 0.75)).toEqual([10, 5]);
});
