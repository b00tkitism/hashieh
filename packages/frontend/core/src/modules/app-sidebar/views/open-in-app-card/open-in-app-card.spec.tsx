/**
 * @vitest-environment happy-dom
 */
import { Framework, FrameworkRoot, LiveData } from '@toeverything/infra';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('@affine/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock('@affine/core/utils', () => ({
  appIconMap: { stable: 'icon.png' },
}));

import { OpenInAppService } from '@affine/core/modules/open-in-app';
import { WorkbenchService } from '@affine/core/modules/workbench';

import { OpenInAppCard } from './open-in-app-card';

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

test('OpenInAppCard hides and shows reactively when the window resizes', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('BUILD_CONFIG', { appBuildType: 'stable' });

  const show$ = new LiveData(true);
  const sidebarOpen$ = new LiveData(true);
  const sidebarWidth$ = new LiveData(1080);

  const framework = new Framework();
  framework.service(
    OpenInAppService,
    () =>
      ({
        showOpenInAppBanner$: show$,
        showOpenInAppPage: vi.fn(),
        dismissBanner: vi.fn(),
      }) as unknown as OpenInAppService
  );
  framework.service(
    WorkbenchService,
    () =>
      ({
        workbench: {
          sidebarOpen$,
          sidebarWidth$,
        },
      }) as unknown as WorkbenchService
  );

  const setWidth = (width: number) => {
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: width,
    });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
  };

  Object.defineProperty(window, 'innerWidth', {
    configurable: true,
    writable: true,
    value: 1440,
  });

  const addSpy = vi.spyOn(window, 'addEventListener');
  const removeSpy = vi.spyOn(window, 'removeEventListener');

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <FrameworkRoot framework={framework.provider()}>
        <OpenInAppCard />
      </FrameworkRoot>
    );
  });

  const card = () =>
    container.querySelector<HTMLElement>('[data-testid="open-in-app-card"]')!;

  // 1440 - 1080 = 360 >= 332 -> visible
  expect(card().dataset.hidden).toBe('false');

  // 1280 - 1080 = 200 < 332 -> hidden
  setWidth(1280);
  expect(card().dataset.hidden).toBe('true');

  // 1100 - 1080 = 20 < 332 -> hidden
  setWidth(1100);
  expect(card().dataset.hidden).toBe('true');

  // Closing the side panel gives room again at 1100px
  act(() => {
    sidebarOpen$.next(false);
  });
  expect(card().dataset.hidden).toBe('false');

  // Re-opening hides it at 1100px, then growing back to 1440px shows it
  act(() => {
    sidebarOpen$.next(true);
  });
  expect(card().dataset.hidden).toBe('true');
  setWidth(1440);
  expect(card().dataset.hidden).toBe('false');

  act(() => root.unmount());
  const addedResize = addSpy.mock.calls.filter(([type]) => type === 'resize');
  const removedResize = removeSpy.mock.calls.filter(
    ([type]) => type === 'resize'
  );
  expect(addedResize.length).toBeGreaterThan(0);
  expect(removedResize.length).toBe(addedResize.length);
});
