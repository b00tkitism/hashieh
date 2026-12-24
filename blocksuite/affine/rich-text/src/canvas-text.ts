import type { BlockStdScope } from '@blocksuite/std';
import { GfxControllerIdentifier } from '@blocksuite/std/gfx';
import type { Store } from '@blocksuite/store';
import type * as Y from 'yjs';

import { focusPage } from './field-history.js';

/**
 * Tidy up a text whose editor closes: without spaces around it, and with `remove`
 * if it is empty. It stays the same text, because Undo writes into it.
 */
export function finishText(store: Store, text: Y.Text, remove: () => void) {
  const { history } = store;
  const value = text.toString();
  if (value.trim() !== value) {
    history.transactDerived(() => trim(text, value), true);
  }
  if (!text.length) history.transactDerived(remove, true);
}

function trim(text: Y.Text, value: string) {
  // Something that is no letter is in between.
  if (value.length !== text.length) return;
  const end = value.trimEnd().length;
  if (end < value.length) text.delete(end, value.length - end);
  const start = value.length - value.trimStart().length;
  if (end && start) text.delete(0, start);
}

/**
 * Close the editor of a text on the canvas once its element or its text is gone,
 * or something else is selected. Both can come from Undo in this text.
 *
 * @param close Gets whether there is still a text to finish.
 * @returns What stops watching. It has to run when the editor closes by itself.
 */
export function watchCanvasText(
  std: BlockStdScope,
  id: string,
  hasText: () => boolean,
  close: (hasText: boolean) => void
) {
  const gfx = std.get(GfxControllerIdentifier);
  const check = () => {
    const isThere = !!gfx.getElementById(id) && hasText();
    const { selection } = gfx;
    if (isThere && selection.editing && selection.has(id)) return;
    subscriptions.forEach(subscription => subscription.unsubscribe());
    close(isThere);
    focusPage(std.host);
  };
  const subscriptions = [
    gfx.selection.slots.updated.subscribe(check),
    gfx.surface?.elementRemoved.subscribe(check),
    gfx.surface?.elementUpdated.subscribe(payload => {
      if (payload.id === id) check();
    }),
    std.store.slots.blockUpdated.subscribe(({ type, id: block }) => {
      if (type === 'delete' && block === id) check();
    }),
  ].filter(subscription => !!subscription);

  return () => {
    subscriptions.forEach(subscription => subscription.unsubscribe());
    // It can have lost the focus already, because something else is selected.
    const { selection } = gfx;
    const isLeft = !selection.editing || !selection.has(id);
    if (std.store.history.isRestoring || isLeft) {
      queueMicrotask(() => focusPage(std.host));
    }
  };
}
