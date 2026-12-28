import type { FrameworkProvider } from '@toeverything/infra';

import type {
  Workbench,
  WorkbenchOpenOptions,
} from '../../core/src/modules/workbench/entities/workbench';
import { affineWorkspace } from './affine-workspace';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import type { Host } from './host';
import type { ViewPlace } from './view-registry';

// The services and editor belong to the mounted document, so read them late.
export async function bindNavigation(
  runtime: Host,
  services: () => FrameworkProvider | undefined,
  bridge: () => EditorBridge | undefined
) {
  const [
    { WorkbenchService },
    { EditorService },
    { PeekViewService },
    { uncoverPage },
  ] = await Promise.all([
    import('../../core/src/modules/workbench'),
    import('../../core/src/modules/editor'),
    import('../../core/src/modules/peek-view'),
    import('../../core/src/components/plugin-view/uncover-page'),
  ]);
  const scope = () => affineWorkspace(runtime.binding.require()).scope;
  const workbench = () => scope().get(WorkbenchService).workbench;
  const uncover = (options?: Parameters<typeof uncoverPage>[1]) => {
    if (!uncoverPage(scope(), options)) {
      throw new PluginError('unavailable', 'A dialog covers the page');
    }
  };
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
  // Like links: browsers have tabs instead of a split view, phones neither.
  const show = (
    place: ViewPlace,
    open: (current: Workbench, options: WorkbenchOpenOptions) => void
  ) => {
    const current = workbench();
    if (place === 'beside' && BUILD_CONFIG.isElectron) {
      const index = current.activeViewIndex$.value + 1;
      open(current, { at: 'beside' });
      current.active(index);
    } else {
      open(current, { at: place === 'active' ? place : 'new-tab' });
    }
  };
  runtime.binding.openDoc = (docId, { blockId, at = 'active', mode } = {}) => {
    const place = BUILD_CONFIG.isMobileEdition ? 'active' : at;
    if (
      place === 'active' &&
      docId === runtime.binding.activeDocId &&
      blockId &&
      (!mode || mode === runtime.binding.view?.()?.mode) &&
      bridge()?.reveal(blockId)
    ) {
      // The note can be in the preview itself.
      uncoverPage(scope(), { keepPreview: true });
      return;
    }
    if (runtime.views.openNote) {
      if (place !== 'active') {
        const link = { doc: docId, block: blockId, mode };
        const { binding } = runtime;
        window.open(
          binding.documents?.(binding.require()).link(link),
          '_blank'
        );
        return;
      }
      uncoverPage(scope());
      runtime.views.openNote(docId, blockId, mode);
      return;
    }
    if (place !== 'new-tab') {
      uncoverPage(scope());
    }
    show(place, (current, options) =>
      current.openDoc(
        { docId, mode, blockIds: blockId ? [blockId] : undefined },
        options
      )
    );
  };
  runtime.views.navigate = (path, at) => {
    const place = BUILD_CONFIG.isMobileEdition ? 'active' : at;
    if (place === 'active' || (place === 'beside' && BUILD_CONFIG.isElectron)) {
      uncover();
    }
    show(place, (current, options) => current.open(path, options));
  };
  runtime.views.showTab = tab => {
    if (BUILD_CONFIG.isMobileEdition) {
      uncover({ keepPreview: true, keepSheet: true });
      runtime.views.requested.emit(tab);
      return;
    }
    // The note in use is always in the active pane, unless a preview shows it.
    // The sidebar belongs to the pane, and the preview covers both.
    if (scope().get(PeekViewService).peekView.show$.value?.value) {
      throw new PluginError('unavailable', 'A preview covers the sidebar');
    }
    uncover();
    const current = workbench();
    const pane = current.activeView$.value;
    current.openSidebar();
    pane.activeSidebarTab(tab);
    return pane;
  };
}
