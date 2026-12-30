/**
 * @vitest-environment happy-dom
 */
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';

import { useReturnFocus } from './return-focus';

test('the keyboard goes back to where it was before the dialog', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const [opener, next, inside] = ['button', 'button', 'input'].map(tag =>
    document.createElement(tag)
  );
  const [page, dialog] = [0, 1].map(() => document.createElement('div'));
  dialog.append(inside);
  document.body.append(opener, next, page, dialog);
  opener.focus();
  function Dialog() {
    const returnFocus = useReturnFocus();
    useEffect(() => {
      dialog.addEventListener('close', returnFocus);
      return () => dialog.removeEventListener('close', returnFocus);
    }, [returnFocus]);
    return null;
  }
  const root = createRoot(page);
  act(() => root.render(<Dialog />));
  for (const [focused, expected] of [
    // Chromium removes the dialog later, when it has faded away.
    [inside, opener],
    [undefined, opener],
    [next, next],
  ]) {
    (document.activeElement as HTMLElement).blur();
    focused?.focus();
    const event = new Event('close', { cancelable: true });
    dialog.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(expected);
  }
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
