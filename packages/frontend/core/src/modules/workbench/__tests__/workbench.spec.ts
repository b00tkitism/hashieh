/**
 * @vitest-environment happy-dom
 */
import { Framework, MemoryMemento } from '@toeverything/infra';
import { expect, test } from 'vitest';

import { View } from '../entities/view';
import { Workbench } from '../entities/workbench';
import { ViewScope } from '../scopes/view';

const sidebarWidthKey = 'workbenchSidebarWidth';

function setup(width?: number) {
  const globalState = new MemoryMemento();
  if (width) globalState.set(sidebarWidthKey, width);
  const framework = new Framework();
  framework
    .entity(
      Workbench,
      () =>
        new Workbench(
          {
            basename: '/',
            views: [{ id: 'first' }, { id: 'second' }],
            activeViewIndex: 0,
          },
          { handle: () => {} },
          globalState
        )
    )
    .entity(View)
    .scope(ViewScope);
  const workbench = framework.provider().createEntity(Workbench);
  const [first, second] = workbench.views$.value;
  return {
    workbench,
    first,
    second,
    stored: () => globalState.get<number>(sidebarWidthKey),
  };
}

test('content widens the side panel for a while and does not store it', () => {
  const { workbench, first, stored } = setup(400);

  first.neededSidebarWidth$.next(1080);
  expect(workbench.sidebarWidth$.value).toBe(1080);
  expect(stored()).toBe(400);

  first.neededSidebarWidth$.next(0);
  expect(workbench.sidebarWidth$.value).toBe(400);
});

test('content does not narrow the side panel', () => {
  const { workbench, first } = setup(1200);
  first.neededSidebarWidth$.next(1080);
  expect(workbench.sidebarWidth$.value).toBe(1200);
});

test('the width that a person chooses wins and stays', () => {
  const { workbench, first, stored } = setup();
  expect(workbench.sidebarWidth$.value).toBe(320);
  first.neededSidebarWidth$.next(1080);
  workbench.setSidebarWidth(700);
  expect(workbench.sidebarWidth$.value).toBe(700);
  expect(stored()).toBe(700);
});

test('another view neither takes the width nor ends its need', () => {
  const { workbench, first, second } = setup(400);
  first.neededSidebarWidth$.next(1080);
  workbench.active(second);
  expect(workbench.sidebarWidth$.value).toBe(400);
  second.neededSidebarWidth$.next(1080);
  second.neededSidebarWidth$.next(0);
  workbench.active(first);
  expect(workbench.sidebarWidth$.value).toBe(1080);
});
