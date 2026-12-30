import type { FrameworkProvider } from '@toeverything/infra';

import {
  CALENDAR_INTEGRATION_SCROLL_ANCHOR,
  READWISE_INTEGRATION_SCROLL_ANCHOR,
} from '../../core/src/desktop/dialogs/setting/navigation-constants';
import type {
  Workbench,
  WorkbenchOpenOptions,
} from '../../core/src/modules/workbench/entities/workbench';
import { affineWorkspace } from './affine-workspace';
import { previewMounted } from './attachment-preview';
import { isDeployment } from './deployment-mode';
import { createDesktopBackupAdapter } from './desktop-backup-adapter';
import type { EditorBridge } from './editor';
import { PluginError } from './errors';
import type { Host } from './host';
import { createReadwiseAdapter } from './integrations-native';
import { createNativeCommandAdapter } from './native-command-adapter';
import { createPreviewAdapter } from './native-preview-adapter';
import { waitForView } from './outline-view';
import type { ViewPlace } from './view-registry';
import { createLayoutAdapter } from './workbench-layout-native';
import { createWorkbenchAdapter } from './workbench-navigation-native';
import { createWorkspaceLifecycleAdapter } from './workspace-lifecycle-adapter';

// The services and editor belong to the mounted document, so read them late.
export async function bindNavigation(
  runtime: Host,
  services: () => FrameworkProvider | undefined,
  bridge: () => EditorBridge | undefined
) {
  const [
    { WorkbenchService },
    { AppSidebarService },
    { EditorService },
    { PeekViewService },
    { canUncoverPage, uncoverPage },
    { WorkspaceDialogService },
    { ReadwiseStore },
    { QuickSearchService },
    { CMDKQuickSearchService },
    { WorkspacesService },
    { DefaultServerService, ServersService, WorkspaceServerService },
  ] = await Promise.all([
    import('../../core/src/modules/workbench'),
    import('../../core/src/modules/app-sidebar/services/app-sidebar'),
    import('../../core/src/modules/editor'),
    import('../../core/src/modules/peek-view'),
    import('../../core/src/components/plugin-view/uncover-page'),
    import('../../core/src/modules/dialogs'),
    import('../../core/src/modules/integration/store/readwise'),
    import('../../core/src/modules/quicksearch/services/quick-search'),
    import('../../core/src/modules/quicksearch/services/cmdk'),
    import('../../core/src/modules/workspace'),
    import('../../core/src/modules/cloud'),
  ]);
  const desktop = BUILD_CONFIG.isElectron
    ? await import('../../core/src/modules/desktop-api')
    : undefined;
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
  runtime.binding.waitForNavigation = async signal => {
    if (!runtime.views.openNote)
      await workbench().routerReady$.waitFor(Boolean, signal);
  };
  runtime.binding.workbench = () => {
    const workspace = runtime.binding.require();
    if (runtime.views.openNote || workspace.openOptions?.isSharedMode)
      throw new PluginError('unavailable', 'No active workbench');
    const current = workbench();
    return createWorkbenchAdapter(
      current,
      BUILD_CONFIG.isMobileEdition
        ? undefined
        : scope().get(AppSidebarService).sidebar,
      () =>
        runtime.binding.workspace === workspace &&
        !runtime.views.openNote &&
        workbench() === current,
      () => {
        if (scope().get(PeekViewService).peekView.show$.value?.value)
          throw new PluginError('unavailable', 'Close the preview first');
        uncover();
      }
    );
  };
  if (desktop) {
    const { _addLocalWorkspace } =
      await import('../../core/src/modules/workspace-engine');
    runtime.binding.desktopBackups = () => {
      const current = affineWorkspace(runtime.binding.require());
      const { scope } = current;
      return createDesktopBackupAdapter({
        desktop: scope.get(desktop.DesktopApiService),
        servers: scope.get(ServersService),
        workspaces: scope.get(WorkspacesService),
        register: _addLocalWorkspace,
        available: () =>
          !runtime.views.openNote &&
          !scope.get(PeekViewService).peekView.show$.value?.value &&
          !scope.get(WorkspaceDialogService).dialogs$.value.length &&
          canUncoverPage(scope),
        saved: () => current.canGracefulStop,
        name: () => current.name$.value ?? '',
      });
    };
  }
  runtime.binding.workspaceLifecycle = () => {
    const { binding } = runtime;
    const source = affineWorkspace(binding.require());
    const current = source.scope;
    const jump = binding.jumpWorkspace;
    if (!jump || runtime.views.openNote || source.openOptions?.isSharedMode)
      throw new PluginError('unavailable', 'Workspace navigation unavailable');
    return createWorkspaceLifecycleAdapter({
      workspaces: current.get(WorkspacesService),
      profiles: () => binding.listWorkspaces?.() ?? [],
      servers: current.get(ServersService),
      localCreation: () =>
        BUILD_CONFIG.isNative ||
        current.get(DefaultServerService).server.features$.value.localworkspace,
      mobile: BUILD_CONFIG.isMobileEdition,
      available: () =>
        binding.jumpWorkspace === jump &&
        scope() === current &&
        !current.get(PeekViewService).peekView.show$.value?.value &&
        !current.get(WorkspaceDialogService).dialogs$.value.length &&
        canUncoverPage(current),
      canLeave: () => source.canGracefulStop,
      uncover,
      jump,
    });
  };
  runtime.binding.preview = () => {
    const current = scope();
    return createPreviewAdapter(
      current.get(PeekViewService).peekView,
      runtime.binding,
      () => scope() === current && canUncoverPage(current),
      () => uncover({ keepPreview: true })
    );
  };
  runtime.binding.nativeCommand = () => {
    const current = scope();
    const mobile = BUILD_CONFIG.isMobileEdition;
    return createNativeCommandAdapter({
      workbench: workbench(),
      sidebar: mobile ? undefined : current.get(AppSidebarService).sidebar,
      palette: mobile
        ? undefined
        : {
            state() {
              const { quickSearch } = current.get(QuickSearchService);
              if (!quickSearch.show$.value) return 'closed';
              return quickSearch.options$.value?.globalSearch
                ? 'search'
                : 'other';
            },
            open: () => current.get(CMDKQuickSearchService).toggle(),
          },
      canUncover: () =>
        !current.get(PeekViewService).peekView.show$.value?.value &&
        canUncoverPage(current),
      uncover: () => uncover(),
    });
  };
  runtime.binding.readwise = () => {
    const current = scope();
    return createReadwiseAdapter(
      current.get(ReadwiseStore),
      current.get(WorkspaceDialogService),
      BUILD_CONFIG.isMobileEdition,
      () =>
        scope() === current &&
        !current.get(PeekViewService).peekView.show$.value?.value &&
        canUncoverPage(current),
      () => uncover()
    );
  };
  runtime.binding.openSettingsPage = (page, guard) => {
    const integration =
      page === 'integration:calendar' || page === 'integration:readwise';
    if (
      (isDeployment() && page === 'plugin:manage') ||
      (BUILD_CONFIG.isMobileEdition && (page === 'shortcuts' || integration))
    )
      throw new PluginError('unavailable', 'No settings page on this device');
    const local = scope();
    const dialogs = local.get(WorkspaceDialogService);
    const validate = () => {
      guard();
      if (
        local !== scope() ||
        dialogs.dialogs$.value.length ||
        local.get(PeekViewService).peekView.show$.value?.value ||
        !canUncoverPage(local)
      )
        throw new PluginError('busy', 'Close the current dialog first');
    };
    validate();
    uncover();
    validate();
    if (integration) {
      dialogs.open('setting', {
        activeTab: 'workspace:integrations',
        scrollAnchor:
          page === 'integration:calendar'
            ? CALENDAR_INTEGRATION_SCROLL_ANCHOR
            : READWISE_INTEGRATION_SCROLL_ANCHOR,
        targetOnly: true,
      });
    } else dialogs.open('setting', { activeTab: page, targetOnly: true });
  };
  runtime.binding.paneLayout = () => {
    const workspace = runtime.binding.require();
    if (runtime.views.openNote || workspace.openOptions?.isSharedMode)
      throw new PluginError('unavailable', 'No active workbench');
    const current = workbench();
    return createLayoutAdapter(
      current,
      desktop ? scope().get(desktop.DesktopApiService) : undefined,
      workspace.id,
      () =>
        runtime.binding.workspace === workspace &&
        !runtime.views.openNote &&
        workbench() === current,
      () => {
        if (scope().get(PeekViewService).peekView.show$.value?.value)
          throw new PluginError('unavailable', 'Close the preview first');
        uncover();
      }
    );
  };
  runtime.binding.uncoverAttachmentSource = () => uncover();
  runtime.binding.openAttachment = async (
    docId,
    blockId,
    viewer,
    check,
    signal,
    authorize
  ) => {
    const peek = scope().get(PeekViewService).peekView;
    const docRef = { docId, blockIds: [blockId] };
    const previewRequestId = crypto.randomUUID();
    const info =
      viewer === 'image'
        ? { type: 'image' as const, docRef, previewRequestId }
        : {
            type: 'attachment' as const,
            previewRequestId,
            docRef: { ...docRef, filetype: 'application/pdf' },
          };
    check();
    const workspace = runtime.binding.require();
    const body = workspace.docCollection.docs.get(docId)?.spaceDoc;
    // The native peek components acquire their own reference to an open
    // document. Keep it loaded until the component has taken over.
    const release = runtime.binding.documents?.(workspace).open(docId);
    if (!release || !body) {
      release?.();
      throw new PluginError('unavailable', 'Attachment preview unavailable');
    }
    try {
      uncover();
      check();
      await peek.open(info);
      const current = () => {
        check();
        signal.throwIfAborted();
        if (peek.active$.value?.info !== info || !peek.show$.value?.value)
          throw new PluginError('closed', 'Attachment preview changed');
        return previewMounted(body, blockId, previewRequestId) || undefined;
      };
      await waitForView(signal, current);
      await authorize();
      if (!current())
        throw new PluginError('closed', 'Attachment preview changed');
    } catch (error) {
      if (peek.active$.value?.info === info) peek.close(false);
      throw error;
    } finally {
      release();
    }
  };
  runtime.binding.openDoc = (
    docId,
    { blockId, commentId, at = 'active', mode } = {}
  ) => {
    if (commentId) {
      if (
        BUILD_CONFIG.isMobileEdition ||
        runtime.views.openNote ||
        !workbench().routerReady$.value
      )
        throw new PluginError('unavailable', 'This view has no comment panel');
      uncover();
      show('active', (current, options) =>
        current.openDoc(
          {
            docId,
            commentId,
            mode,
            refreshKey: crypto.randomUUID(),
          },
          options
        )
      );
      return;
    }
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
  runtime.views.baseUrl = () =>
    scope().get(WorkspaceServerService).server?.baseUrl ?? location.origin;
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
