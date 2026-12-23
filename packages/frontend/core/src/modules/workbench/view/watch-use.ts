/**
 * Call `used` when the user works inside the element, by pointer or keyboard.
 * Focus does not count, because the app moves it too.
 */
export function watchUse(element: HTMLElement, used: () => void) {
  const events = ['pointerdown', 'keydown'] as const;
  for (const name of events) {
    element.addEventListener(name, used, { capture: true });
  }
  return () => {
    for (const name of events) {
      element.removeEventListener(name, used, { capture: true });
    }
  };
}
