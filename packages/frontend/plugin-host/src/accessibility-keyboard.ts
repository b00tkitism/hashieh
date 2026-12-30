import { z } from 'zod';

import { installControlStyle } from './control-style';
import { parse, PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { consume, modified } from './menus';

const options = z
  .object({
    orientation: z.enum(['horizontal', 'vertical']).optional(),
    wrap: z.boolean().optional(),
  })
  .strict();

export const plainLine = z
  .string()
  .regex(/^[^\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]*$/u)
  .trim()
  .min(1);

const hidden = '[inert],[hidden],[aria-hidden=true],[aria-disabled=true]';
const invisible = (style: CSSStyleDeclaration) =>
  style.visibility === 'hidden' || style.visibility === 'collapse';

export function enabled(element: HTMLElement) {
  if (element.closest(hidden) || element.matches(':disabled')) return false;
  const style = getComputedStyle(element);
  return style.display !== 'none' && !invisible(style);
}

// Dialogs make the page underneath inert or hidden. An observer that runs
// then still has to leave a usable tab stop for when the page reappears.
function canReceiveTab(button: HTMLButtonElement, group: HTMLElement) {
  if (button.disabled || button.matches(hidden) || invisible(button.style))
    return false;
  const style = getComputedStyle(button);
  return (
    style.display !== 'none' &&
    (!invisible(style) || invisible(getComputedStyle(group)))
  );
}

// A button can be handed to another toolbar before the old group's
// MutationObserver runs. Carry the original tab stop across that transfer
// and let only the current owner write it back.
const owners = new WeakMap<
  HTMLButtonElement,
  { group: HTMLElement; original: string | null }
>();

/** Give custom button sets the same direction, focus and key conventions
 * as native toolbars. Nothing outside the supplied set receives handlers. */
export function keyboardGroups(lifetime: Lifetime, check: () => void) {
  const owned = new WeakSet<HTMLElement>();
  let groups = 0;
  function keyboardGroup(
    label: string,
    buttons: readonly HTMLButtonElement[],
    input: z.infer<typeof options> = {}
  ) {
    check();
    const name = parse(plainLine.max(160), label);
    const { orientation = 'horizontal', wrap = true } = parse<
      z.infer<typeof options>
    >(options, input);
    if (!Array.isArray(buttons) || !buttons.length)
      throw new PluginError('invalid', 'Expected buttons');
    if (groups >= 48 || buttons.length > 100)
      throw new PluginError('limit', 'Too many keyboard controls');
    const order = new Map<HTMLButtonElement, string | null>();
    for (const button of buttons) {
      if (
        !(button instanceof window.HTMLButtonElement) ||
        button.ownerDocument !== document ||
        button.parentNode ||
        order.has(button) ||
        ![
          button.textContent,
          button.getAttribute('aria-label'),
          button.getAttribute('aria-labelledby'),
        ].some(text => text?.trim())
      )
        throw new PluginError(
          'invalid',
          'Expected distinct, named, detached buttons'
        );
      const owner = owners.get(button);
      order.set(
        button,
        owner ? owner.original : button.getAttribute('tabindex')
      );
    }
    installControlStyle();
    const element = document.createElement('div');
    element.className = 'ext-toolbar';
    element.setAttribute('role', 'toolbar');
    element.setAttribute('aria-label', name);
    element.setAttribute('aria-orientation', orientation);
    if (orientation === 'vertical') {
      element.style.flexDirection = 'column';
      element.style.alignItems = 'stretch';
    }
    element.append(...order.keys());
    for (const [button, original] of order)
      owners.set(button, { group: element, original });
    owned.add(element);
    groups++;
    let closed = false;
    let active: HTMLButtonElement | undefined;
    function restore(button: HTMLButtonElement, original: string | null) {
      if (owners.get(button)?.group !== element) return;
      owners.delete(button);
      if (original === null) button.removeAttribute('tabindex');
      else button.setAttribute('tabindex', original);
    }
    function refresh() {
      if (closed) return [];
      const available: HTMLButtonElement[] = [];
      for (const [button, original] of order) {
        if (
          button.parentNode !== element ||
          owners.get(button)?.group !== element
        ) {
          restore(button, original);
          order.delete(button);
        } else if (canReceiveTab(button, element)) available.push(button);
      }
      if (!active || !available.includes(active)) active = available[0];
      for (const button of order.keys()) {
        const index = button === active ? 0 : -1;
        if (button.getAttribute('tabindex') !== String(index))
          button.tabIndex = index;
      }
      return available;
    }
    function choose(event: Event) {
      const button = event.target;
      if (
        button instanceof window.HTMLButtonElement &&
        order.has(button) &&
        button.parentNode === element &&
        enabled(button)
      ) {
        active = button;
        refresh();
      }
    }
    function keydown(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        modified(event) ||
        event.shiftKey ||
        !(event.target instanceof window.HTMLButtonElement) ||
        event.target !== document.activeElement ||
        !order.has(event.target) ||
        !enabled(event.target)
      )
        return;
      const vertical = orientation === 'vertical';
      const rtl = !vertical && getComputedStyle(element).direction === 'rtl';
      const next = vertical ? 'ArrowDown' : rtl ? 'ArrowLeft' : 'ArrowRight';
      const previous = vertical ? 'ArrowUp' : rtl ? 'ArrowRight' : 'ArrowLeft';
      if (!['Home', 'End', next, previous].includes(event.key)) return;
      const available = refresh();
      const index = available.indexOf(event.target);
      if (index < 0) return;
      consume(event);
      let destination =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? available.length - 1
            : index + (event.key === next ? 1 : -1);
      if (wrap)
        destination = (destination + available.length) % available.length;
      available[destination]?.focus();
    }
    const observer = new MutationObserver(refresh);
    element.addEventListener('keydown', keydown);
    element.addEventListener('focusin', choose);
    element.addEventListener('click', choose);
    observer.observe(element, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        'disabled',
        'hidden',
        'inert',
        'aria-disabled',
        'aria-hidden',
        'style',
        'class',
      ],
    });
    refresh();
    const { dispose } = lifetime.add(() => {
      closed = true;
      observer.disconnect();
      element.removeEventListener('keydown', keydown);
      element.removeEventListener('focusin', choose);
      element.removeEventListener('click', choose);
      for (const [button, original] of order) restore(button, original);
      order.clear();
      owned.delete(element);
      groups--;
    }, 'accessibility.keyboardGroup');
    return {
      element,
      refresh: () => {
        refresh();
      },
      dispose,
    };
  }
  return { keyboardGroup, owned };
}
