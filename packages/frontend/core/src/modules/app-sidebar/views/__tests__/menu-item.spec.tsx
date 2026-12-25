/**
 * @vitest-environment happy-dom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';

vi.mock('@affine/i18n', () => ({
  useI18n: () => ({ 'Quick search': () => 'Quick search' }),
}));

import { MenuItem } from '../menu-item';
import { QuickSearchInput } from '../quick-search-input';

test('a key that is held down does what one click does', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const clicked = vi.fn();
  const element = document.createElement('div');
  document.body.append(element);
  const root = createRoot(element);
  act(() =>
    root.render(
      <>
        <MenuItem onClick={clicked}>Page</MenuItem>
        <QuickSearchInput onClick={clicked} />
      </>
    )
  );
  const items = element.querySelectorAll<HTMLElement>('[tabindex="0"]');
  expect(items.length).toBeGreaterThan(0);
  for (const item of [...items, element.querySelector('[role="button"]')!]) {
    clicked.mockClear();
    for (const repeat of [false, true, true]) {
      const init = { key: 'Enter', repeat, bubbles: true, cancelable: true };
      item.dispatchEvent(new KeyboardEvent('keydown', init));
    }
    expect(clicked).toHaveBeenCalledTimes(1);
  }
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
