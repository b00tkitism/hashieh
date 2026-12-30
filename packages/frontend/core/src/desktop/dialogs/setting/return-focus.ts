import { useCallback, useState } from 'react';

/** For a dialog without a trigger of its own: where the keyboard was goes on. */
export function useReturnFocus() {
  // Mostly the item in the sidebar.
  const [opener] = useState(() => document.activeElement);
  return useCallback(
    (event: Event) => {
      event.preventDefault();
      const { activeElement, body } = document;
      const isLeft =
        activeElement === body ||
        // The dialog stays on the page while it fades away.
        (event.target as Element).contains(activeElement);
      if (isLeft && opener instanceof HTMLElement) {
        opener.focus({ preventScroll: true });
      }
    },
    [opener]
  );
}
