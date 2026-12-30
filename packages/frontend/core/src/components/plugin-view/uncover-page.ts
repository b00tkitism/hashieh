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

/** Asking whether a native command is available must leave dialogs intact. */
export function canUncoverPage(scope: Pick<FrameworkProvider, 'get'>) {
  const opened = scope.get(WorkspaceDialogService).dialogs$.value;
  return !(
    scope.get(GlobalDialogService).dialogs$.value.length ||
    opened.some(({ type }) => !closable.has(type)) ||
    isDialogWaiting()
  );
}

/**
 * Closes what covers the page, so that the user sees what opens there. If a
 * dialog waits for an answer, this closes nothing and returns false.
 */
export function uncoverPage(
  scope: Pick<FrameworkProvider, 'get'>,
  { keepPreview = false, keepSheet = false } = {}
) {
  if (!canUncoverPage(scope)) return false;
  const service = scope.get(WorkspaceDialogService);
  for (const { id } of service.dialogs$.value) {
    service.close(id);
  }
  // A command chosen in the palette runs while the palette is still open.
  scope.get(QuickSearchService).quickSearch.hide();
  // A header action may open a route or a sidebar without changing notes.
  document
    .querySelector<HTMLDialogElement>(
      'dialog[data-plugin-document-header][open]'
    )
    ?.close();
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
