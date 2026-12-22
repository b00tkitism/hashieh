import { I18n } from '@affine/i18n';
import { dialog, type WebContents, webContents } from 'electron';

/**
 * Renderers holding work that exists nowhere else. Electron only raises
 * `beforeunload` for a tab's own navigation, not when its window closes or the
 * app quits, and a refused unload is silent. The main process asks instead.
 */
const unsaved = new WeakSet<WebContents>();
const approved = new WeakSet<WebContents>();

export function setUnsavedWork(contents: WebContents, value: boolean) {
  if (value && !contents.isDestroyed()) unsaved.add(contents);
  else unsaved.delete(contents);
}

/**
 * Returns whether these renderers may be discarded, asking the user if any of
 * them holds unsaved work. Agreeing covers the unload that follows.
 */
export function confirmDiscardUnsavedWork(
  targets: readonly WebContents[] = webContents.getAllWebContents()
) {
  const holding = targets.filter(
    contents => !contents.isDestroyed() && unsaved.has(contents)
  );
  if (!holding.length) return true;
  const choice = dialog.showMessageBoxSync({
    type: 'warning',
    message: I18n['com.affine.ai.unsaved-requests.title'](),
    detail: I18n['com.affine.ai.unsaved-requests.message'](),
    buttons: [
      I18n['com.affine.ai.unsaved-requests.keep'](),
      I18n['com.affine.ai.unsaved-requests.discard'](),
    ],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  });
  if (choice !== 1) return false;
  for (const contents of holding) approve(contents);
  return true;
}

function approve(contents: WebContents) {
  unsaved.delete(contents);
  approved.add(contents);
}

export function guardUnsavedWork(contents: WebContents) {
  // The page and everything it held in memory are gone.
  const forget = () => {
    unsaved.delete(contents);
    approved.delete(contents);
  };
  contents.on('did-navigate', forget);
  contents.on('render-process-gone', forget);
  contents.on('will-prevent-unload', event => {
    if (
      approved.has(contents) ||
      (unsaved.has(contents) && confirmDiscardUnsavedWork([contents]))
    )
      event.preventDefault();
  });
}
