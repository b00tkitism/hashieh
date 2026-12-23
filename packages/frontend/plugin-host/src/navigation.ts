import type { FrameworkProvider } from '@toeverything/infra';

import { affineWorkspace } from './affine-workspace';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import type { Host } from './host';

// The services and editor belong to the mounted document, so read them late.
export async function bindNavigation(
  runtime: Host,
  services: () => FrameworkProvider | undefined,
  bridge: () => EditorBridge | undefined
) {
  const [{ WorkbenchService }, { EditorService }, { PeekViewService }] =
    await Promise.all([
      import('../../core/src/modules/workbench'),
      import('../../core/src/modules/editor'),
      import('../../core/src/modules/peek-view'),
    ]);
  const scope = () => affineWorkspace(runtime.binding.require()).scope;
  const workbench = () => scope().get(WorkbenchService).workbench;
  const peekView = () => scope().get(PeekViewService).peekView;
  runtime.binding.view = () => {
    const editor = services()?.get(EditorService).editor;
    if (!editor || editor.doc.id !== runtime.binding.activeDocId) {
      return;
    }
    return {
      mode: editor.mode$.value,
      host: editor.editorContainer$.value?.host,
      watchHost: refresh => editor.editorContainer$.subscribe(refresh),
      switchMode() {
        if (editor.doc.trash$.value || editor.isSharedMode) {
          throw new PluginError('unavailable', 'Mode switching unavailable');
        }
        editor.setMode('edgeless');
        editor.setSelector(undefined);
      },
    };
  };
  runtime.binding.openDoc = (docId, blockId) => {
    if (
      docId === runtime.binding.activeDocId &&
      blockId &&
      bridge()?.reveal(blockId)
    ) {
      return;
    }
    workbench().openDoc({
      docId,
      blockIds: blockId ? [blockId] : undefined,
    });
  };
  runtime.views.navigate = (path, place) => {
    const current = workbench();
    // Like links: browsers have tabs instead of a split view, phones neither.
    if (place === 'active' || BUILD_CONFIG.isMobileEdition) {
      current.open(path, { at: 'active' });
    } else if (place === 'beside' && BUILD_CONFIG.isElectron) {
      const index = current.activeViewIndex$.value + 1;
      current.open(path, { at: 'beside' });
      current.active(index);
    } else {
      current.open(path, { at: 'new-tab' });
      return;
    }
    // It would cover the page.
    peekView().close(false);
  };
  runtime.views.showTab = tab => {
    if (BUILD_CONFIG.isMobileEdition) {
      runtime.views.requested.emit(tab);
      return;
    }
    // The note in use is always in the active pane, unless a preview shows it.
    // The sidebar belongs to the pane, and the preview covers both.
    if (peekView().show$.value?.value) {
      throw new PluginError('unavailable', 'A preview covers the sidebar');
    }
    const current = workbench();
    current.openSidebar();
    current.activeView$.value.activeSidebarTab(tab);
  };
}
