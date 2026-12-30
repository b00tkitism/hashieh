import { expect, test } from 'vitest';

import { canArrangeTab } from '../../src/main/windows-manager/arrange-tab';

const tab = (id: string, basename = '/workspace/w', pinned = false) => ({
  id,
  basename,
  activeViewIndex: 0,
  pinned,
  views: [{ id: 'p-' + id, path: { pathname: '/all' } }],
});
const meta = () => ({
  activeWorkbenchId: 'a',
  workbenches: [
    tab('p', '/workspace/w', true),
    tab('a'),
    tab('b'),
    tab('c'),
    tab('z', '/workspace/other'),
  ],
});

test('native arrangement accepts only an exact foreground layout', () => {
  const state = meta();
  const stamp = JSON.stringify(state);
  expect(canArrangeTab(state, stamp, 'a', { kind: 'focus', id: 'b' })).toBe(
    true
  );
  expect(canArrangeTab(state, stamp, 'b', { kind: 'focus', id: 'a' })).toBe(
    false
  );
  expect(
    canArrangeTab(state, stamp, 'a', {
      kind: 'move',
      id: 'b',
      nextTo: 'c',
      edge: 'left',
    })
  ).toBe(true);
  expect(canArrangeTab(state, stamp, 'a', { kind: 'close', id: 'b' })).toBe(
    true
  );
  state.workbenches[2].views[0].path.pathname = '/trash';
  expect(canArrangeTab(state, stamp, 'a', { kind: 'close', id: 'b' })).toBe(
    false
  );
});

test('the foreground, pins and other workspaces cannot be closed and moves stay in this workspace', () => {
  const state = meta();
  const stamp = JSON.stringify(state);
  for (const id of ['a', 'p', 'z', 'unknown'])
    expect(canArrangeTab(state, stamp, 'a', { kind: 'close', id })).toBe(false);
  for (const id of ['p', 'z', 'unknown', 'b']) {
    expect(
      canArrangeTab(state, stamp, 'a', {
        kind: 'move',
        id,
        nextTo: 'b',
        edge: 'right',
      })
    ).toBe(false);
    expect(
      canArrangeTab(state, stamp, 'a', {
        kind: 'move',
        id: 'b',
        nextTo: id,
        edge: 'left',
      })
    ).toBe(false);
  }
  expect(canArrangeTab(state, stamp, 'a', { kind: 'focus', id: 'z' })).toBe(
    false
  );
});
