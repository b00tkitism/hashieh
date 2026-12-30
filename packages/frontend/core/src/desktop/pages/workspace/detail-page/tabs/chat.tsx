import { ModalConfigContext, useConfirmModal } from '@affine/component';
import {
  AIAppEvents,
  AIChatRuntime,
  createAIRequestService,
  DelegatedEditorHost,
  DocAIChatSessionStrategy,
  useAIChatElement,
  useAIChatRuntime,
} from '@affine/core/blocksuite/ai';
import type { AppSidebarConfig } from '@affine/core/blocksuite/ai/chat-panel/chat-config';
import { AIChatContent } from '@affine/core/blocksuite/ai/components/ai-chat-content';
import {
  AIChatTabs,
  AIChatToolbar,
  configureAIChatToolbar,
} from '@affine/core/blocksuite/ai/components/ai-chat-toolbar';
import { createPlaygroundModal } from '@affine/core/blocksuite/ai/components/playground/modal';
import { registerAIAppEffects } from '@affine/core/blocksuite/ai/effects/app';
import type { AffineEditorContainer } from '@affine/core/blocksuite/block-suite-editor';
import { NotificationServiceImpl } from '@affine/core/blocksuite/view-extensions/editor-view/notification-service';
import { useAIChatConfig } from '@affine/core/components/hooks/affine/use-ai-chat-config';
import { useAISpecs } from '@affine/core/components/hooks/affine/use-ai-specs';
import { useAISubscribe } from '@affine/core/components/hooks/affine/use-ai-subscribe';
import {
  AIModelService,
  AIToolsConfigService,
  useAIDraft,
} from '@affine/core/modules/ai-button';
import {
  EventSourceService,
  FetchService,
  GraphQLService,
  ServerRealtimeService,
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import { useSignalValue } from '@affine/core/modules/doc-info/utils';
import { FeatureFlagService } from '@affine/core/modules/feature-flag';
import { PeekViewService } from '@affine/core/modules/peek-view';
import { AppThemeService } from '@affine/core/modules/theme';
import { ViewService, WorkbenchService } from '@affine/core/modules/workbench';
import { WorkspaceService } from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import { getPluginAI } from '@affine-ext/host/ai';
import { RefNodeSlotsProvider } from '@blocksuite/affine/inlines/reference';
import { DocModeProvider } from '@blocksuite/affine/shared/services';
import { createSignalFromObservable } from '@blocksuite/affine/shared/utils';
import type { Store } from '@blocksuite/affine/store';
import { CenterPeekIcon, Logo1Icon } from '@blocksuite/icons/rc';
import { type Signal, signal } from '@preact/signals-core';
import {
  useFramework,
  useLiveData,
  useService,
  useServiceOptional,
} from '@toeverything/infra';
import { html } from 'lit';
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import * as styles from './chat.css';

registerAIAppEffects();

export function useChatPreviewOpen(
  chatContent: Pick<AIChatContent, 'isPreviewPanelOpen'> | null
) {
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  useEffect(() => {
    if (!chatContent) {
      setIsPreviewOpen(false);
      return;
    }
    const update = () => setIsPreviewOpen(chatContent.isPreviewPanelOpen);
    update();
    // Notes side by side have a chat each.
    const subscription = AIAppEvents.previewPanelOpenChange.subscribe(
      changed => {
        if ((changed as unknown) === chatContent) update();
      }
    );
    return () => subscription.unsubscribe();
  }, [chatContent]);
  return isPreviewOpen;
}

export interface SidebarTabProps {
  editor: AffineEditorContainer | null;
  doc: Store;
  onLoad?: ((component: HTMLElement) => void) | null;
  surface?: 'sidebar' | 'mobile';
}

export const EditorChatPanel = ({
  editor,
  doc: fallbackDoc,
  onLoad,
  surface = 'sidebar',
}: SidebarTabProps) => {
  const framework = useFramework();
  const graphqlService = useService(GraphQLService);
  const eventSourceService = useService(EventSourceService);
  const fetchService = useService(FetchService);
  const serverRealtimeService = useService(ServerRealtimeService);
  const workbench = useService(WorkbenchService).workbench;
  const workspace = useService(WorkspaceService).workspace;
  const t = useI18n();

  const { closeConfirmModal, openConfirmModal } = useConfirmModal();
  const { onOpen: onHistoryOpen } = useContext(ModalConfigContext);
  const notificationService = useMemo(
    () => new NotificationServiceImpl(closeConfirmModal, openConfirmModal),
    [closeConfirmModal, openConfirmModal]
  );
  const specs = useAISpecs();
  const handleAISubscribe = useAISubscribe();

  const {
    docDisplayConfig,
    searchMenuConfig,
    reasoningConfig,
    playgroundConfig,
  } = useAIChatConfig();
  const playgroundVisible =
    (useSignalValue(playgroundConfig.visible) ?? false) &&
    surface === 'sidebar';
  const rootRef = useRef<HTMLDivElement>(null);
  const mobileWidth = useMemo(() => signal<number | undefined>(undefined), []);
  useEffect(() => {
    const root = rootRef.current;
    if (surface !== 'mobile' || !root) return;
    const observer = new ResizeObserver(() => {
      mobileWidth.value = root.clientWidth;
    });
    mobileWidth.value = root.clientWidth;
    observer.observe(root);
    return () => observer.disconnect();
  }, [surface, mobileWidth]);

  const [isBodyProvided, setIsBodyProvided] = useState(false);
  const [isHeaderProvided, setIsHeaderProvided] = useState(false);
  const chatContainerRef = useRef<HTMLDivElement | null>(null);
  const chatToolbarContainerRef = useRef<HTMLDivElement | null>(null);
  const chatTabsContainerRef = useRef<HTMLDivElement | null>(null);

  const doc = editor?.doc ?? fallbackDoc;
  const host = editor?.host;
  const workspaceId = doc?.workspace.id;
  const aiDraft = useAIDraft(workspaceId, doc.id);
  const requestService = useMemo(
    () =>
      createAIRequestService(
        graphqlService.gql,
        eventSourceService.eventSource,
        serverRealtimeService,
        async (docIds, signal) => {
          await Promise.all(
            [workspace.id, 'db$docProperties', ...docIds].map(docId =>
              workspace.engine.doc.waitForSynced(docId, signal)
            )
          );
        },
        fetchService.fetch
      ),
    [
      eventSourceService.eventSource,
      fetchService.fetch,
      graphqlService.gql,
      serverRealtimeService,
      workspace,
    ]
  );

  const [pendingSessionId] = useState(() => {
    const searchParams = new URLSearchParams(workbench.location$.value.search);
    return searchParams.get('sessionId') ?? undefined;
  });

  useEffect(() => {
    if (pendingSessionId) {
      workbench.activeView$.value.updateQueryString(
        { sessionId: undefined },
        { replace: true }
      );
    }
  }, [pendingSessionId, workbench]);

  const runtime = useMemo(() => {
    if (!doc || !workspaceId) return null;
    return new AIChatRuntime({
      request: requestService,
      scope: {
        kind: 'doc',
        workspaceId,
        docId: doc.id,
        pendingSessionId,
      },
      strategy: new DocAIChatSessionStrategy(),
    });
  }, [doc, pendingSessionId, requestService, workspaceId]);
  const snapshot = useAIChatRuntime(runtime);
  const session =
    snapshot?.sessions.find(
      item => item.sessionId === snapshot.activeSessionId
    ) ?? null;
  useEffect(() => {
    if (!host || !workspaceId) return;
    requestService.setActiveEditorFactory(sessionId => {
      const chat = runtime
        ?.getSnapshot()
        .sessions.find(item => item.sessionId === sessionId);
      // A pinned chat stays open beside other notes, which it does not read.
      const isOfDoc = !chat || chat.docId === doc.id;
      return new DelegatedEditorHost({
        realtime: serverRealtimeService,
        ...(isOfDoc && { host, docId: doc.id }),
        sessionId,
        workspaceId,
        plugins: getPluginAI(),
      });
    });
    return () => requestService.setActiveEditorFactory(undefined);
  }, [
    doc.id,
    host,
    runtime,
    serverRealtimeService,
    requestService,
    workspaceId,
  ]);
  const activeSessionId = session?.sessionId;
  useEffect(() => {
    if (!activeSessionId) return;
    // Nobody can see the proposals of a chat that is not open.
    return () => getPluginAI().endSession(activeSessionId);
  }, [activeSessionId]);
  const appSidebarConfig = useMemo<AppSidebarConfig>(() => {
    return {
      getWidth: () =>
        createSignalFromObservable<number | undefined>(
          workbench.sidebarWidth$.asObservable(),
          0
        ),
      isOpen: () =>
        createSignalFromObservable<boolean | undefined>(
          workbench.sidebarOpen$.asObservable(),
          true
        ),
    };
  }, [workbench]);

  const [sidebarWidthSignal, setSidebarWidthSignal] =
    useState<Signal<number | undefined>>();

  useEffect(() => {
    const { signal, cleanup } = appSidebarConfig.getWidth();
    setSidebarWidthSignal(signal);
    return cleanup;
  }, [appSidebarConfig]);

  const openSession = useCallback(
    async (sessionId: string) => {
      if (session?.sessionId === sessionId || !runtime) {
        return;
      }
      await runtime.dispatch({ type: 'openSession', sessionId });
    },
    [runtime, session?.sessionId]
  );

  const openDoc = useCallback(
    async (docId: string, sessionId?: string) => {
      if (!doc) {
        return;
      }
      if (doc.id === docId) {
        if (session?.sessionId === sessionId || session?.pinned) {
          return;
        }
        if (sessionId) {
          await openSession(sessionId);
        }
        return;
      }
      if (session?.pinned || !sessionId) {
        workbench.open(`/${docId}`, { at: 'active' });
        return;
      }
      workbench.open(`/${docId}?sessionId=${sessionId}`, { at: 'active' });
    },
    [doc, openSession, session?.pinned, session?.sessionId, workbench]
  );

  useEffect(() => {
    const navigationRequest = snapshot?.navigationRequest;
    if (!navigationRequest) {
      return;
    }
    workbench.open(
      `/${navigationRequest.docId}?sessionId=${navigationRequest.sessionId}`,
      { at: 'active' }
    );
  }, [snapshot?.navigationRequest, workbench]);

  const deleteSession = useCallback(
    async (sessionToDelete: BlockSuitePresets.AIRecentSession) => {
      if (!runtime) return;
      const isScopeCurrent = runtime.captureScope();
      const confirm = await notificationService.confirm({
        title: t['com.affine.ai.chat-panel.session.delete.confirm.title'](),
        message: t['com.affine.ai.chat-panel.session.delete.confirm.message'](),
        confirmText: t['Delete'](),
        cancelText: t['Cancel'](),
      });
      if (!confirm || !isScopeCurrent()) return;
      await runtime.dispatch({
        type: 'deleteSession',
        sessionId: sessionToDelete.sessionId,
      });
      if (!isScopeCurrent()) return;
      notificationService.toast(
        t['com.affine.ai.chat-panel.session.delete.toast.success'](),
        {}
      );
    },
    [notificationService, runtime, t]
  );

  const chatContent = useAIChatElement({
    containerRef: chatContainerRef,
    selector: 'ai-chat-content',
    enabled: isBodyProvided && !!runtime && !!snapshot,
    createElement: () => new AIChatContent(),
    configureElement: content => {
      if (!runtime || !snapshot) return;
      content.host = host;
      content.session = session;
      content.runtime = runtime;
      content.runtimeSnapshot = snapshot;
      content.workspaceId = doc.workspace.id;
      content.docId = doc.id;
      content.reasoningConfig = reasoningConfig;
      content.searchMenuConfig = searchMenuConfig;
      content.docDisplayConfig = docDisplayConfig;
      content.extensions = specs;
      content.serverService = framework.get(ServerService);
      content.affineFeatureFlagService = framework.get(FeatureFlagService);
      content.affineWorkspaceDialogService = framework.get(
        WorkspaceDialogService
      );
      content.affineThemeService = framework.get(AppThemeService);
      content.notificationService = notificationService;
      content.aiDraftService = aiDraft;
      content.aiToolsConfigService = framework.get(AIToolsConfigService);
      content.aiModelService = framework.get(AIModelService);
      content.peekViewService = framework.get(PeekViewService);
      content.subscriptionService = framework.get(SubscriptionService);
      content.onAISubscribe = handleAISubscribe;
      content.width = surface === 'mobile' ? mobileWidth : sidebarWidthSignal;
      content.onOpenDoc = (docId: string, sessionId?: string) => {
        openDoc(docId, sessionId).catch(console.error);
      };
    },
    onElementReady: content => {
      onLoad?.(content);
    },
  });

  useAIChatElement({
    containerRef: chatToolbarContainerRef,
    selector: 'ai-chat-toolbar',
    enabled: isHeaderProvided && !!runtime && !!snapshot,
    createElement: () => new AIChatToolbar(),
    configureElement: tool => {
      if (!runtime || !snapshot) return;
      configureAIChatToolbar(tool, {
        session,
        runtime,
        runtimeSnapshot: snapshot,
        docId: doc.id,
        docDisplayConfig,
        notificationService,
        onHistoryOpen,
        onOpenDoc: (docId: string, sessionId: string) => {
          openDoc(docId, sessionId).catch(console.error);
        },
        onSessionDelete: (
          sessionToDelete: BlockSuitePresets.AIRecentSession
        ) => {
          deleteSession(sessionToDelete).catch(() => {
            console.warn('AI chat session could not be deleted.');
          });
        },
      });
    },
  });

  useAIChatElement({
    containerRef: chatTabsContainerRef,
    selector: 'ai-chat-tabs',
    enabled: !!runtime && !!snapshot,
    createElement: () => new AIChatTabs(),
    configureElement: tabs => {
      if (!runtime || !snapshot) return;
      tabs.runtime = runtime;
      tabs.runtimeSnapshot = snapshot;
    },
  });

  useEffect(() => {
    if (!editor?.host || !chatContent) {
      return;
    }
    const docModeService = editor.host.std.get(DocModeProvider);
    const refNodeService = editor.host.std.getOptional(RefNodeSlotsProvider);
    const disposable = [
      refNodeService?.docLinkClicked.subscribe(({ host: clickedHost }) => {
        if (clickedHost === editor.host) {
          chatContent.docId = editor.doc.id;
        }
      }),
      docModeService?.onPrimaryModeChange(() => {
        if (!editor.host) {
          return;
        }
        chatContent.host = editor.host;
      }, editor.doc.id),
    ];

    return () => disposable.forEach(item => item?.unsubscribe());
  }, [chatContent, editor]);

  const isPreviewOpen = useChatPreviewOpen(chatContent);
  const view = useServiceOptional(ViewService)?.view;
  const isShown = useLiveData(view?.activeSidebarTab$)?.id === 'chat';
  useEffect(() => {
    if (!view || !isPreviewOpen || !isShown || surface === 'mobile') return;
    // The preview opens by itself with every chat that has an artifact, so the
    // width that the person chose comes back after it.
    view.neededSidebarWidth$.next(1080);
    return () => view.neededSidebarWidth$.next(0);
  }, [isPreviewOpen, isShown, surface, view]);

  const openPlayground = useCallback(() => {
    if (!doc || !host) {
      return;
    }
    const playgroundContent = html`
      <playground-content
        .host=${host}
        .doc=${doc}
        .reasoningConfig=${reasoningConfig}
        .playgroundConfig=${playgroundConfig}
        .appSidebarConfig=${appSidebarConfig}
        .searchMenuConfig=${searchMenuConfig}
        .docDisplayConfig=${docDisplayConfig}
        .extensions=${specs}
        .serverService=${framework.get(ServerService)}
        .affineFeatureFlagService=${framework.get(FeatureFlagService)}
        .affineThemeService=${framework.get(AppThemeService)}
        .notificationService=${notificationService}
        .affineWorkspaceDialogService=${framework.get(WorkspaceDialogService)}
        .aiToolsConfigService=${framework.get(AIToolsConfigService)}
        .aiModelService=${framework.get(AIModelService)}
        .subscriptionService=${framework.get(SubscriptionService)}
      ></playground-content>
    `;

    createPlaygroundModal(playgroundContent, 'AI Playground');
  }, [
    appSidebarConfig,
    doc,
    docDisplayConfig,
    framework,
    host,
    notificationService,
    playgroundConfig,
    reasoningConfig,
    searchMenuConfig,
    specs,
  ]);

  const onChatContainerRef = useCallback((node: HTMLDivElement) => {
    if (!node) {
      return;
    }
    setIsBodyProvided(true);
    chatContainerRef.current = node;
  }, []);

  const onChatToolContainerRef = useCallback((node: HTMLDivElement) => {
    if (!node) {
      return;
    }
    setIsHeaderProvided(true);
    chatToolbarContainerRef.current = node;
  }, []);

  const onChatTabsContainerRef = useCallback((node: HTMLDivElement | null) => {
    chatTabsContainerRef.current = node;
  }, []);

  const isSynchronizing = snapshot?.composer.scopeSelection.syncing ?? false;
  const hasRuntimeSnapshot = !!snapshot;

  return (
    <div className={styles.root} ref={rootRef} data-chat-surface={surface}>
      {!hasRuntimeSnapshot ? (
        <div className={styles.loadingContainer}>
          <div className={styles.loading}>
            <Logo1Icon className={styles.loadingIcon} />
            <div className={styles.loadingTitle}>
              {t['com.affine.ai.chat-panel.loading-history']()}
            </div>
          </div>
        </div>
      ) : (
        <div className={styles.container}>
          <div className={styles.header}>
            {(surface === 'sidebar' || isSynchronizing) && (
              <div className={styles.title}>
                {isSynchronizing ? (
                  <span data-testid="chat-panel-embedding-progress">
                    Synchronizing sources
                  </span>
                ) : (
                  t['com.affine.ai.chat-panel.title']()
                )}
              </div>
            )}
            {playgroundVisible ? (
              <div className={styles.playground} onClick={openPlayground}>
                <CenterPeekIcon />
              </div>
            ) : null}
            <div
              className={styles.tabsContainer}
              ref={onChatTabsContainerRef}
            />
            <div ref={onChatToolContainerRef} />
          </div>
          <div className={styles.content} ref={onChatContainerRef} />
        </div>
      )}
    </div>
  );
};
