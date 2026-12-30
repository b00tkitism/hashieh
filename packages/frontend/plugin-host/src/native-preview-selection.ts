import { TextSelection } from '@blocksuite/affine/std';

import type { PeekViewEntity } from '../../core/src/modules/peek-view/entities/peek-view';
import type { WorkspaceBinding } from './workspace';

const pending = new WeakMap<WorkspaceBinding, AbortController>();

/** WebKit may clear just the DOM range when a modal takes focus. Keep the
 * editor's existing selection and only redraw its range after the portal
 * has finished closing. Never reapply old model coordinates. */
export function keepPreviewSelection(
  binding: WorkspaceBinding,
  peek: PeekViewEntity
) {
  pending.get(binding)?.abort();
  const host = binding.view?.()?.host;
  const native = document.getSelection();
  if (
    !host?.isConnected ||
    !host.std ||
    !native?.rangeCount ||
    !host.contains(native.anchorNode) ||
    !host.contains(native.focusNode) ||
    (document.activeElement !== document.body &&
      !host.contains(document.activeElement))
  )
    return;
  const selection = host.std.selection.find(TextSelection);
  if (!selection) return;
  const origin = document.activeElement;
  const { session } = binding;
  const { id } = host.store;
  const revision = binding.documentRevision(id);
  const collapsed = native.isCollapsed;
  return () => {
    if (session.aborted || !host.isConnected) return;
    const controller = new AbortController();
    const { signal } = controller;
    pending.set(binding, controller);
    const stop = () => controller.abort();
    const timeout = setTimeout(stop, 1400);
    session.addEventListener('abort', stop, { once: true });
    let frame: number;
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timeout);
        cancelAnimationFrame(frame);
        session.removeEventListener('abort', stop);
        if (pending.get(binding) === controller) pending.delete(binding);
      },
      { once: true }
    );
    // User input while the closing transition is in progress owns focus.
    for (const type of ['pointerdown', 'keydown', 'beforeinput'])
      document.addEventListener(type, stop, { capture: true, signal });
    const restore = () => {
      if (signal.aborted) return;
      if (
        peek.show$.value?.value ||
        peek.active$.value ||
        !host.isConnected ||
        binding.documentRevision(id) !== revision
      )
        return stop();
      if (document.querySelector('[data-peek-view-wrapper]')) {
        frame = requestAnimationFrame(restore);
        return;
      }
      stop();
      const { activeElement } = document;
      const current = document.getSelection();
      if (
        binding.view?.()?.host !== host ||
        binding.activeDocId !== id ||
        (activeElement !== document.body &&
          activeElement !== origin &&
          activeElement !== host) ||
        !current?.isCollapsed ||
        (collapsed && host.contains(current.anchorNode)) ||
        !host.std.selection.find(TextSelection)?.equals(selection)
      )
        return;
      if (
        origin instanceof HTMLElement &&
        origin !== activeElement &&
        host.contains(origin)
      )
        origin.focus({ preventScroll: true });
      const latest = host.std.selection.find(TextSelection);
      if (latest?.equals(selection) && host.isConnected && !session.aborted)
        host.std.range.syncTextSelectionToRange(latest);
    };
    frame = requestAnimationFrame(restore);
  };
}
