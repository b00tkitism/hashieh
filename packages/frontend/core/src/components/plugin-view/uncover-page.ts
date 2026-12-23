import {
  GlobalDialogService,
  WorkspaceDialogService,
} from '@affine/core/modules/dialogs';
import { PeekViewService } from '@affine/core/modules/peek-view';
import type { FrameworkProvider } from '@toeverything/infra';

// Plugins and links are used in these as well. Escape closes them unasked, too.
const closable = new Set(['setting', 'doc-info']);

/**
 * Closes what covers the page, so that the user sees what opens there. If a
 * dialog waits for an answer, this closes nothing and returns false.
 */
export function uncoverPage(
  scope: Pick<FrameworkProvider, 'get'>,
  { keepPreview = false, keepSheet = false } = {}
) {
  const dialogs = scope.get(WorkspaceDialogService);
  const opened = dialogs.dialogs$.value;
  const sheet = document.querySelector<HTMLDialogElement>(
    'dialog[data-plugin-sheet]'
  );
  if (
    scope.get(GlobalDialogService).dialogs$.value.length ||
    opened.some(({ type }) => !closable.has(type)) ||
    [...document.querySelectorAll('dialog:modal')].some(
      dialog => dialog !== sheet
    )
  ) {
    return false;
  }
  for (const { id } of opened) {
    dialogs.close(id);
  }
  if (!keepSheet) {
    sheet?.close();
  }
  if (!keepPreview) {
    scope.get(PeekViewService).peekView.close(false);
  }
  return true;
}
