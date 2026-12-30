import { notify, toast } from '@affine/component';
import {
  pushGlobalLoadingEventAtom,
  resolveGlobalLoadingEventAtom,
} from '@affine/component/global-loading';
import {
  AIAppEvents,
  aiRole,
  createAIRequestService,
  setupAIProvider,
} from '@affine/core/blocksuite/ai';
import { useRegisterFindInPageCommands } from '@affine/core/components/hooks/affine/use-register-find-in-page-commands';
import { useRegisterWorkspaceCommands } from '@affine/core/components/hooks/use-register-workspace-commands';
import { RecordNoticeAlert } from '@affine/core/components/notification/record-notices-alert';
import { OverCapacityNotification } from '@affine/core/components/over-capacity';
import { AIDraftService } from '@affine/core/modules/ai-button';
import {
  AuthService,
  EventSourceService,
  GraphQLService,
  RealtimeService,
  ServerRealtimeService,
  ServerService,
  UserFeatureService,
} from '@affine/core/modules/cloud';
import {
  GlobalDialogService,
  WorkspaceDialogService,
} from '@affine/core/modules/dialogs';
import { DocsService } from '@affine/core/modules/doc';
import { EditorSettingService } from '@affine/core/modules/editor-setting';
import { useRegisterNavigationCommands } from '@affine/core/modules/navigation/view/use-register-navigation-commands';
import { RecordNoticeService } from '@affine/core/modules/notification';
import { WorkspacePermissionService } from '@affine/core/modules/permissions';
import { QuickSearchContainer } from '@affine/core/modules/quicksearch';
import {
  RemovedNotesNotice,
  UnstoredNotesNotice,
} from '@affine/core/modules/removed-notes';
import { WorkbenchService } from '@affine/core/modules/workbench';
import {
  getAFFiNEWorkspaceSchema,
  WorkspaceService,
} from '@affine/core/modules/workspace';
import { useI18n } from '@affine/i18n';
import track from '@affine/track';
import type { DocMode } from '@blocksuite/affine/model';
import { ZipTransformer } from '@blocksuite/affine/widgets/linked-doc';
import {
  effect,
  fromPromise,
  onStart,
  throwIfAborted,
  useLiveData,
  useService,
  useServices,
} from '@toeverything/infra';
import { useSetAtom } from 'jotai';
import { useEffect } from 'react';
import { catchError, EMPTY, finalize, switchMap, tap, timeout } from 'rxjs';

/**
 * @deprecated just for legacy code, will be removed in the future
 */
export const WorkspaceSideEffects = () => {
  const t = useI18n();
  const pushGlobalLoadingEvent = useSetAtom(pushGlobalLoadingEventAtom);
  const resolveGlobalLoadingEvent = useSetAtom(resolveGlobalLoadingEventAtom);
  const { workspaceService, docsService } = useServices({
    WorkspaceService,
    DocsService,
    EditorSettingService,
  });
  const currentWorkspace = workspaceService.workspace;
  const docsList = docsService.list;

  const workbench = useService(WorkbenchService).workbench;
  useEffect(() => {
    const insertTemplate = effect(
      switchMap(({ template, mode }: { template: string; mode: string }) => {
        return fromPromise(async abort => {
          const templateZip = await fetch(template, { signal: abort });
          const templateBlob = await templateZip.blob();
          throwIfAborted(abort);
          const [doc] = await ZipTransformer.importDocs(
            currentWorkspace.docCollection,
            getAFFiNEWorkspaceSchema(),
            templateBlob
          );
          if (doc) {
            doc.resetHistory();
          }

          return { doc, mode };
        }).pipe(
          timeout(10000 /* 10s */),
          tap(({ mode, doc }) => {
            if (doc) {
              docsList.setPrimaryMode(doc.id, mode as DocMode);
              workbench.openDoc(doc.id);
            }
          }),
          onStart(() => {
            pushGlobalLoadingEvent({
              key: 'insert-template',
            });
          }),
          catchError(err => {
            console.error(err);
            toast(t['com.affine.ai.template-insert.failed']());
            return EMPTY;
          }),
          finalize(() => {
            resolveGlobalLoadingEvent('insert-template');
          })
        );
      })
    );

    const disposable = AIAppEvents.requestInsertTemplate.subscribe(
      ({ template, mode }) => {
        insertTemplate({ template, mode });
      }
    );

    return () => {
      disposable.unsubscribe();
      insertTemplate.unsubscribe();
    };
  }, [
    currentWorkspace.docCollection,
    docsList,
    pushGlobalLoadingEvent,
    resolveGlobalLoadingEvent,
    t,
    workbench,
  ]);

  const workspaceDialogService = useService(WorkspaceDialogService);
  const globalDialogService = useService(GlobalDialogService);

  useEffect(() => {
    const disposable = AIAppEvents.requestUpgradePlan.subscribe(() => {
      workspaceDialogService.open('setting', {
        activeTab: 'billing',
      });
      track.$.paywall.aiAction.viewPlans();
    });
    return () => {
      disposable.unsubscribe();
    };
  }, [workspaceDialogService]);

  const { serverService, userFeatureService } = useServices({
    ServerService,
    UserFeatureService,
  });
  useEffect(() => {
    const openSettings = async (reason: 'off' | 'provider') => {
      if (reason === 'provider') {
        workspaceDialogService.open('setting', {
          activeTab: 'workspace:integrations',
        });
        return;
      }
      const { userFeature } = userFeatureService;
      userFeature.revalidate();
      await userFeature.isRevalidating$.waitFor(loading => !loading);
      if (userFeature.isAdmin$.value) {
        const { baseUrl } = serverService.server;
        window.open(new URL('/admin/ai', baseUrl), '_blank', 'noopener');
      } else {
        notify.warning({ title: t['com.affine.ai.error.askAdmin']() });
      }
    };
    const subscription = AIAppEvents.requestAISettings.subscribe(
      ({ reason }) => {
        openSettings(reason).catch(console.error);
      }
    );
    return () => subscription.unsubscribe();
  }, [serverService, t, userFeatureService, workspaceDialogService]);

  const { permission } = useService(WorkspacePermissionService);
  const isManager = useLiveData(permission.isOwnerOrAdmin$);
  const isLocal = currentWorkspace.flavour === 'local';
  useEffect(() => {
    aiRole.value = isLocal ? 'local' : isManager ? 'manager' : 'member';
  }, [isLocal, isManager]);

  const graphqlService = useService(GraphQLService);
  const eventSourceService = useService(EventSourceService);
  const authService = useService(AuthService);
  const drafts = useService(AIDraftService);
  const serverRealtimeService = useService(ServerRealtimeService);
  const recordNotices = useService(RecordNoticeService);
  useEffect(
    () =>
      recordNotices.connect(
        BUILD_CONFIG.isMobileEdition ? 'mobile' : 'desktop',
        () => {
          const id = BUILD_CONFIG.isMobileEdition
            ? notify.custom(RecordNoticeAlert, {
                duration: 4500,
                style: {
                  pointerEvents: 'none',
                  width: 'fit-content',
                  maxWidth: 'calc(100% - 32px)',
                  marginInline: 'auto',
                  marginBlockStart: 56,
                },
              })
            : notify(
                {
                  title: t['com.affine.plugins.record-notice.heading'](),
                  message: t['com.affine.plugins.record-notice.message'](),
                },
                { duration: 4500 }
              );
          return () => {
            notify.dismiss(id);
          };
        }
      ),
    [recordNotices, t]
  );
  const realtimeConnectionError = useLiveData(
    useService(RealtimeService).connectionError$
  );

  useEffect(() => {
    if (!realtimeConnectionError) return;
    const message = {
      authentication:
        t['com.affine.realtime.connection-error.authentication'](),
      network: t['com.affine.realtime.connection-error.network'](),
      server: t['com.affine.realtime.connection-error.server'](),
      timeout: t['com.affine.realtime.connection-error.timeout'](),
    }[realtimeConnectionError.type];
    const id = notify.warning(
      {
        title: t['com.affine.realtime.connection-error.title'](),
        message,
      },
      { id: `realtime-connection-error:${realtimeConnectionError.endpoint}` }
    );
    return () => {
      notify.dismiss(id);
    };
  }, [realtimeConnectionError, t]);

  useEffect(() => {
    const dispose = setupAIProvider(
      createAIRequestService(
        graphqlService.gql,
        eventSourceService.eventSource,
        serverRealtimeService,
        async (docIds, signal) => {
          await Promise.all(
            [currentWorkspace.id, 'db$docProperties', ...docIds].map(docId =>
              currentWorkspace.engine.doc.waitForSynced(docId, signal)
            )
          );
        }
      ),
      globalDialogService,
      authService,
      currentWorkspace.id,
      drafts
    );
    return () => {
      dispose();
    };
  }, [
    currentWorkspace.engine.doc,
    currentWorkspace.id,
    eventSourceService,
    serverRealtimeService,
    graphqlService,
    globalDialogService,
    authService,
    drafts,
  ]);

  useRegisterWorkspaceCommands();
  useRegisterNavigationCommands();
  useRegisterFindInPageCommands();

  return (
    <>
      <QuickSearchContainer />
      <OverCapacityNotification />
      <RemovedNotesNotice />
      <UnstoredNotesNotice />
    </>
  );
};
