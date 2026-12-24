let giving = false;

/** Whether the host itself is giving the focus back at this moment. */
export const isGivingFocus = () => giving;

/**
 * Give the focus back to what had it, by its own method: it can pass the focus
 * on inside. A list of the plugin hears that method, and is not to take this
 * for a wish of the plugin.
 */
export function giveFocusBack(element: HTMLElement, options?: FocusOptions) {
  giving = true;
  try {
    element.focus(options);
  } finally {
    giving = false;
  }
}
