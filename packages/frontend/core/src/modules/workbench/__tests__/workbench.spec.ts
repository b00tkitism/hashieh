/**
 * @vitest-environment happy-dom
 */
import { Framework, MemoryMemento } from '@toeverything/infra';
import { expect, test } from 'vitest';

import { Workbench } from '../entities/workbench';

const sidebarWidthKey = 'workbenchSidebarWidth';

function setup(width?: number) {
  const globalState = new MemoryMemento();
  if (width) globalState.set(sidebarWidthKey, width);
  const framework = new Framework();
  framework.entity(
    Workbench,
    () =>
      new Workbench(
        { basename: '/', views: [], activeViewIndex: 0 },
        { handle: () => {} },
        globalState
      )
  );
  const workbench = framework.provider().createEntity(Workbench);
  return {
    workbench,
    stored: () => globalState.get<number>(sidebarWidthKey),
  };
}

test('content widens the side panel for a while and does not store it', () => {
  const { workbench, stored } = setup(400);

  workbench.neededSidebarWidth$.next(1080);
  expect(workbench.sidebarWidth$.value).toBe(1080);
  expect(stored()).toBe(400);

  workbench.neededSidebarWidth$.next(0);
  expect(workbench.sidebarWidth$.value).toBe(400);
});

test('content does not narrow the side panel', () => {
  const { workbench } = setup(1200);
  workbench.neededSidebarWidth$.next(1080);
  expect(workbench.sidebarWidth$.value).toBe(1200);
});

test('the width that a person chooses wins and stays', () => {
  const { workbench, stored } = setup();
  expect(workbench.sidebarWidth$.value).toBe(320);
  workbench.neededSidebarWidth$.next(1080);
  workbench.setSidebarWidth(700);
  expect(workbench.sidebarWidth$.value).toBe(700);
  expect(stored()).toBe(700);
});
