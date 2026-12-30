import { DefaultTool } from '@blocksuite/affine-block-surface';
import { PanTool } from '@blocksuite/affine-gfx-pointer';
import type { UIEventHandler } from '@blocksuite/std';

import type { EdgelessRootBlockComponent } from '../edgeless-root-block.js';

const PRESENTATION = 'frameNavigator';

/** What only looks at the board: hand, selection and zoom. */
const VIEW_KEYS = new Set([
  'v',
  'h',
  'Escape',
  'Mod-a',
  'Mod--',
  'Mod-=',
  'Alt-0',
  'Alt-1',
  'Alt-2',
]);

/** Make the keys that change the board do nothing while it is read-only. */
export function withoutEdits(
  { gfx, store }: EdgelessRootBlockComponent,
  keymap: Record<string, UIEventHandler>
) {
  Object.entries(keymap).forEach(([key, handler]) => {
    if (VIEW_KEYS.has(key)) return;
    keymap[key] = ctx => {
      const isShowing = gfx.tool.currentToolName$.peek() === PRESENTATION;
      return store.readonly && !isShowing ? undefined : handler(ctx);
    };
  });
}

/**
 * Keep the board as it is from the moment that it becomes read-only, and make it
 * editable again afterwards. A drag that is going on ends, and what it has changed
 * is taken back.
 *
 * @returns What stops it.
 */
export function followReadonly({
  gfx,
  host,
  store,
}: EdgelessRootBlockComponent) {
  const { history } = store;
  const { undoManager } = history;
  /** The pointer that is down, and the steps in the history before that. */
  let drag: { last: PointerEvent; steps: number } | null = null;

  const onDown = (event: PointerEvent) => {
    if (store.readonly) return;
    // A first finger or button means that no earlier one is still down.
    if (drag && !event.isPrimary) return;
    store.captureSync();
    drag = { last: event, steps: undoManager.undoStack.length };
  };
  const onMove = (event: PointerEvent) => {
    if (drag?.last.pointerId !== event.pointerId) return;
    // It was lifted where the page did not see it, as over a menu of the browser.
    if (event.buttons === 0) drag = null;
    else drag.last = event;
  };
  const onUp = (event: PointerEvent) => {
    if (drag?.last.pointerId === event.pointerId) drag = null;
  };

  const endDrag = () => {
    if (!drag) return;
    const { last, steps } = drag;
    // Everything that follows the pointer ends with this, as if it was lifted.
    const { clientX, clientY, isPrimary, pointerId, pointerType } = last;
    host.dispatchEvent(
      new PointerEvent('pointerup', {
        bubbles: true,
        clientX,
        clientY,
        composed: true,
        isPrimary,
        pointerId,
        pointerType,
      })
    );
    drag = null;
    while (undoManager.undoStack.length > steps) history.undo();
  };

  // Before any element, because some stop these events. A drag that seems to go on
  // would take back all that has been done since.
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onUp, true);
  host.addEventListener('pointerdown', onDown, true);

  const stop = store.readonly$.subscribe(readonly => {
    if (readonly) {
      endDrag();
      // An open text on the canvas closes when it loses the focus.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && host.contains(focused)) {
        focused.blur();
      }
    }
    // Showing the frames changes nothing.
    if (gfx.tool.currentToolName$.peek() === PRESENTATION) return;
    if (readonly) {
      gfx.tool.setTool(PanTool, { panning: true });
    } else {
      gfx.tool.setTool(DefaultTool);
    }
  });

  return () => {
    stop();
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onUp, true);
    host.removeEventListener('pointerdown', onDown, true);
  };
}
