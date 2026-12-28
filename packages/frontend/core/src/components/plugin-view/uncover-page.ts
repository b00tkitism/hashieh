import {
  GlobalDialogService,
  WorkspaceDialogService,
} from '@affine/core/modules/dialogs';
import { PeekViewService } from '@affine/core/modules/peek-view';
import { QuickSearchService } from '@affine/core/modules/quicksearch';
import type { FrameworkProvider } from '@toeverything/infra';

// Plugins and links are used in these as well. Escape closes them unasked, too.
const closable = new Set(['setting', 'doc-info']);

// Most dialogs, such as confirm boxes, are known only to the component that
// draws them, so look for them on the page. What this function closes, and menus
// that close by themselves, carry data-yields-to-page. Popovers have the role of
// a dialog as well, and a removed dialog stays on the page while it fades out.
const dialogs =
  'dialog:modal,:is([role="dialog"],[role="alertdialog"])[data-state="open"]';
const harmless =
  '[data-plugin-sheet],[data-yields-to-page],[data-modal-removed],[data-radix-popper-content-wrapper]';
const isDialogWaiting = () =>
  [...document.querySelectorAll(dialogs)].some(
    dialog => !dialog.closest(harmless)
  );

/**
 * Closes what covers the page, so that the user sees what opens there. If a
 * dialog waits for an answer, this closes nothing and returns false.
 */
export function uncoverPage(
  scope: Pick<FrameworkProvider, 'get'>,
  { keepPreview = false, keepSheet = false } = {}
) {
  const service = scope.get(WorkspaceDialogService);
  const opened = service.dialogs$.value;
  if (
    scope.get(GlobalDialogService).dialogs$.value.length ||
    opened.some(({ type }) => !closable.has(type)) ||
    isDialogWaiting()
  ) {
    return false;
  }
  for (const { id } of opened) {
    service.close(id);
  }
  // A command chosen in the palette runs while the palette is still open.
  scope.get(QuickSearchService).quickSearch.hide();
  if (!keepSheet) {
    document
      .querySelector<HTMLDialogElement>('dialog[data-plugin-sheet]')
      ?.close();
  }
  if (!keepPreview) {
    scope.get(PeekViewService).peekView.close(false);
  }
  return true;
}
