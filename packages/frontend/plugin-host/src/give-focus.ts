let giving = false;

/** Tell which item of a plugin's lists an element stands for. */
export const itemFinders = new Set<(element: Element) => string | undefined>();

/**
 * Remember the item that an element stands for as the focus leaves it. Without
 * keys, a list can show another item in the same element later. Returns whether
 * the element can still get the focus back.
 */
export function rememberItem(element: Element) {
  const found = Array.from(itemFinders, find => [find, find(element)] as const);
  return () => found.every(([find, id]) => !id || (find(element) ?? id) === id);
}

/** Whether the host itself is giving the focus back at this moment. */
export const isGivingFocus = () => giving;
/** It has arrived: what the plugin does from here on is its own wish. */
export const focusArrived = () => {
  giving = false;
};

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
