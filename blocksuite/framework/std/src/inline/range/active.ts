import type { EditorHost } from '../../view/index.js';
import { INLINE_ROOT_ATTR } from '../consts.js';
import type { InlineRootElement } from '../inline-editor.js';
import { RANGE_SYNC_EXCLUDE_ATTR } from './consts.js';

function getClosestElement(target: EventTarget | null) {
  if (target instanceof Element) {
    return target;
  }

  if (target instanceof Node) {
    return target.parentElement;
  }

  return null;
}

export function isRangeSyncExcludedTarget(target: EventTarget | null) {
  return !!getClosestElement(target)?.closest(
    `[${RANGE_SYNC_EXCLUDE_ATTR}="true"]`
  );
}

export function shouldDeactivateEditorOnFocusOut(
  editorHost: HTMLElement,
  relatedTarget: EventTarget | null
) {
  // A missing or non-DOM `relatedTarget` means focus is not moving to a
  // trackable element (e.g. block-level selection or a keyboard action). The
  // document `focusout` handler must keep the editor active in this case so the
  // current block selection is preserved; leaving-to-nowhere is handled
  // explicitly by the host `blur` handler instead.
  if (!relatedTarget || !(relatedTarget instanceof Node)) {
    return false;
  }

  if (editorHost.contains(relatedTarget)) {
    return false;
  }

  if (isRangeSyncExcludedTarget(relatedTarget)) {
    return false;
  }

  return true;
}

/**
 * An embedder sets this key in `transaction.meta` when it edits text by itself,
 * and not for the user. It then counts like an edit from another device.
 */
export const externalEdit = 'blocksuite:external-edit';

/** The document only knows the outermost element around a shadow root. */
function getFocusedElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  return active;
}

/**
 * Whether a control outside of the editor around `root` has the focus, such as
 * a button in a popover. The toolbars of the editor are not outside. If nothing
 * has the focus, one editor can still have the keys.
 */
export function isFocusOutside(root: HTMLElement) {
  const editorHost = root.closest<EditorHost>('editor-host');
  const active = getFocusedElement();
  if (!active || active === document.body) {
    return editorHost?.std?.event.active === false;
  }
  if (active.contains(root)) return false;
  const outermost = document.activeElement;
  if (isRangeSyncExcludedTarget(outermost)) return false;
  const host = outermost?.closest('editor-host');
  return !host || host !== editorHost;
}

/**
 * Whether the user types in a field that is not a part of `root`, which is a
 * line or an editor host, and does not contain it either.
 */
export function isTypingOutside(root: HTMLElement | null) {
  const active = getFocusedElement();
  if (!(active instanceof HTMLElement)) return false;
  if (active.matches('input, textarea, iframe')) return true;
  const isInHost =
    active.closest<HTMLElement>('editor-host') === root &&
    !isRangeSyncExcludedTarget(active);
  return active.isContentEditable && !active.contains(root) && !isInHost;
}

/** Whether the user is neither in the text `root` nor in what contains it. */
export function isAwayFrom(root: HTMLElement) {
  return isTypingOutside(root) || isFocusOutside(root);
}

/** The document in whose text the user is. A control is not in the text. */
export function getFocusedDoc() {
  const active = document.activeElement;
  if (!active?.matches('editor-host, [contenteditable="true"]')) return null;
  // A title is not in the editor of its note.
  const text = active.closest<InlineRootElement>(`[${INLINE_ROOT_ATTR}]`);
  const host = active.closest<EditorHost>('editor-host');
  return text?.inlineEditor?.yText.doc ?? host?.store?.spaceDoc ?? null;
}

/**
 * Check if the active element is in the editor host.
 * TODO(@mirone): this is a trade-off, we need to use separate awareness store for every store to make sure the selection is isolated.
 *
 * @param editorHost - The editor host element.
 * @returns Whether the active element is in the editor host.
 */
export function isActiveInEditor(editorHost: HTMLElement) {
  const currentActiveElement = document.activeElement;
  if (!currentActiveElement) return false;
  // The input or textarea in the widget should be ignored.
  if (isRangeSyncExcludedTarget(currentActiveElement)) return false;
  const currentEditorHost = currentActiveElement?.closest('editor-host');
  if (!currentEditorHost) return false;
  return currentEditorHost === editorHost;
}
