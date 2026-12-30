import type { AIChatContent } from '../../core/src/blocksuite/ai/components/ai-chat-content/ai-chat-content';
import { AIAppEvents } from '../../core/src/blocksuite/ai/provider/ai-app-events';
import {
  conversationSurfaces,
  usableChatArea,
  watchConversationSurfaces,
} from '../../core/src/blocksuite/ai/provider/conversation-surfaces';
import { openAIChat } from '../../core/src/blocksuite/ai/provider/open-chat';
import {
  getAIRequestService,
  getAIRequestWorkspaceId,
  hasAIRequestService,
  watchAIRequestService,
} from '../../core/src/blocksuite/ai/runtime/request/provider';
import { AuthService } from '../../core/src/modules/cloud/services/auth';
import { DefaultServerService } from '../../core/src/modules/cloud/services/default-server';
import { GraphQLService } from '../../core/src/modules/cloud/services/graphql';
import { WorkspaceServerService } from '../../core/src/modules/cloud/services/workspace-server';
import { WorkbenchService } from '../../core/src/modules/workbench/services/workbench';
import { denied } from './access-session';
import { affineWorkspace } from './affine-workspace';
import {
  busy,
  type ChatAdapter,
  type ChatSurface,
  displayedChatRow,
  stale,
  unavailable,
} from './ai-conversation-state';
import type { Host } from './host';
import { abortable } from './lifetime';

function waitFor<T>(signal: AbortSignal, read: () => T | undefined) {
  return new Promise<T>((resolve, reject) => {
    let frame = 0;
    const finish = () => {
      cancelAnimationFrame(frame);
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      finish();
      reject(signal.reason);
    };
    const update = () => {
      try {
        const value = read();
        // A child message may render a frame after its runtime snapshot.
        if (!value) {
          frame = requestAnimationFrame(update);
          return;
        }
        finish();
        resolve(value);
      } catch (error) {
        finish();
        reject(error);
      }
    };
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else update();
  });
}

export function conversationAdapter(host: Host, account: string): ChatAdapter {
  const { binding } = host;
  const workspace = affineWorkspace(binding.require());
  const bound = workspace.scope.get(WorkspaceServerService);
  const resolveServer = () =>
    bound.server ??
    (workspace.flavour === 'local'
      ? workspace.scope.get(DefaultServerService).server
      : undefined);
  const server = resolveServer();
  if (!server || !hasAIRequestService()) throw unavailable();
  const auth = server.scope.get(AuthService),
    flags = workspace.featureFlagService.flags;
  const request = getAIRequestService();
  const validate = () => {
    if (
      !flags.enable_ai.value ||
      !hasAIRequestService() ||
      getAIRequestService() !== request ||
      getAIRequestWorkspaceId() !== workspace.id ||
      resolveServer() !== server ||
      request.client.gql !== server.scope.get(GraphQLService).gql ||
      AIAppEvents.userInfo.value?.id !== account ||
      auth.session.account$.value?.id !== account ||
      host.aiAccount !== account ||
      binding.workspace?.id !== workspace.id ||
      host.isShared
    )
      throw denied();
  };
  validate();
  const desktop = BUILD_CONFIG.isMobileEdition
    ? undefined
    : workspace.scope.get(WorkbenchService).workbench;
  const visible = (surface: AIChatContent) => {
    if (
      !surface.isConnected ||
      surface.hidden ||
      surface.closest('[hidden]') ||
      getComputedStyle(surface).visibility !== 'visible'
    )
      return false;
    const sidebar =
      desktop && !surface.independentMode
        ? {
            open: desktop.sidebarOpen$.value === true,
            tab: desktop.activeView$.value?.activeSidebarTab$.value?.id,
          }
        : undefined;
    return usableChatArea(
      surface.getBoundingClientRect(),
      innerWidth,
      innerHeight,
      sidebar
    );
  };
  const mounted = () => {
    const all = conversationSurfaces().filter(surface => {
      if (!visible(surface) || surface.workspaceId !== workspace.id)
        return false;
      const snapshot = surface.runtime?.getSnapshot();
      const scope = snapshot?.scope;
      if (!scope || scope.workspaceId !== workspace.id) return false;
      if (scope.kind === 'workspace') return surface.independentMode === true;
      return (
        scope.kind === 'doc' &&
        scope.docId === binding.activeDocId &&
        surface.docId === scope.docId &&
        !!surface.host &&
        surface.host === binding.view?.()?.host
      );
    });
    return all.length === 1 ? all[0] : undefined;
  };
  function current(): ChatSurface | undefined {
    const surface = mounted();
    const runtime = surface?.runtime;
    const snapshot = runtime?.getSnapshot();
    if (!surface || !runtime || !snapshot || !snapshot.activeSessionId) return;
    const { activeSessionId: sessionId, scope, messages } = snapshot;
    const session = snapshot.sessions.find(row => row.sessionId === sessionId);
    if (
      !session ||
      session.workspaceId !== workspace.id ||
      session.action ||
      snapshot.readiness !== 'ready' ||
      surface.runtimeSnapshot?.activeSessionId !== sessionId
    )
      return;
    const panelDocId = scope.kind === 'doc' ? scope.docId : undefined;
    const docId = session.docId ?? undefined;
    if (docId && docId !== panelDocId) return;
    const requestLive = runtime.captureRequest(),
      scopeLive = runtime.captureScope();
    return {
      target: { sessionId, workspaceId: workspace.id, panelDocId, docId },
      messages,
      pending:
        snapshot.status === 'transmitting' || snapshot.status === 'loading',
      current: () =>
        scopeLive() &&
        requestLive() &&
        mounted() === surface &&
        surface.runtime === runtime &&
        runtime.getSnapshot().activeSessionId === sessionId &&
        runtime.getSnapshot().messages === messages,
    };
  }
  return {
    current,
    async settle(signal) {
      // The native composer acknowledges a request before the panel's
      // entrance animation finishes. Wait only for this workspace and view.
      const docId = binding.activeDocId;
      const view = desktop?.activeView$.value;
      const limit = AbortSignal.any([signal, AbortSignal.timeout(1800)]);
      const candidates = conversationSurfaces().filter(
        surface =>
          surface.workspaceId === workspace.id &&
          (surface.independentMode ||
            (surface.docId === docId &&
              (!desktop ||
                (desktop.sidebarOpen$.value &&
                  view?.activeSidebarTab$.value?.id === 'chat'))))
      );
      if (candidates.length !== 1) return;
      const [surface] = candidates;
      return waitFor(limit, () => {
        validate();
        if (
          !surface.isConnected ||
          binding.activeDocId !== docId ||
          desktop?.activeView$.value !== view
        )
          throw stale();
        const active = mounted();
        if (active && active !== surface) throw stale();
        return current();
      });
    },
    validate,
    watchAccess(close) {
      const check = () => {
        try {
          validate();
        } catch {
          close();
        }
      };
      const accountSub = auth.session.account$.subscribe(check);
      const flagSub = flags.enable_ai.$.subscribe(check);
      const userSub = AIAppEvents.userInfo.subscribe(check);
      const service = watchAIRequestService(check);
      const owner = bound.server$.subscribe(check);
      return () => {
        service();
        accountSub.unsubscribe();
        flagSub.unsubscribe();
        userSub.unsubscribe();
        owner.unsubscribe();
      };
    },
    watchView(changed) {
      const viewport = new IntersectionObserver(changed, {
        threshold: [0, 0.5, 1],
      });
      const refresh = () => {
        viewport.disconnect();
        for (const row of conversationSurfaces()) viewport.observe(row);
        changed();
      };
      const off = watchConversationSurfaces(refresh);
      const active = binding.activeChanged.subscribe(changed);
      const sidebar = desktop?.sidebarOpen$.subscribe(changed);
      let tab: { unsubscribe(): void } | undefined;
      const view = desktop?.activeView$.subscribe(next => {
        tab?.unsubscribe();
        tab = next?.activeSidebarTab$.subscribe(changed);
        changed();
      });
      refresh();
      return () => {
        off();
        active();
        sidebar?.unsubscribe();
        view?.unsubscribe();
        tab?.unsubscribe();
        viewport.disconnect();
      };
    },
    async history(target, signal) {
      validate();
      const response = await server.fetch('/api/auth/session', {
        cache: 'no-store',
        signal,
      });
      if (!response.ok || (await response.json())?.user?.id !== account)
        throw denied();
      validate();
      const history = await request.getSession(
        workspace.id,
        target.sessionId,
        signal
      );
      validate();
      return history ?? null;
    },
    async reveal(target, messageId, signal, authorize) {
      validate();
      const limit = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const editor = target.panelDocId ? binding.view?.()?.host : undefined;
      const here = () => {
        validate();
        limit.throwIfAborted();
        if (
          target.panelDocId &&
          (!editor?.isConnected ||
            binding.activeDocId !== target.panelDocId ||
            binding.view?.()?.host !== editor)
        )
          throw stale();
      };
      here();
      if (!mounted()) {
        const opened = await openAIChat({
          framework: workspace.scope,
          host: editor ?? undefined,
          prompt: '',
          markdown: '',
          signal: limit,
        });
        if (!opened) throw unavailable();
      }
      const found = await waitFor(limit, () => {
        here();
        const surface = mounted();
        const runtime = surface?.runtime;
        const snapshot = runtime?.getSnapshot();
        if (
          !surface ||
          !runtime ||
          !snapshot ||
          snapshot.readiness === 'initializing'
        )
          return;
        if (
          (snapshot.scope.kind === 'doc' ? snapshot.scope.docId : undefined) !==
          target.panelDocId
        )
          throw stale();
        return { surface, runtime };
      });
      const { surface, runtime } = found;
      const currentScope = runtime.captureScope(),
        currentRequest = runtime.captureRequest();
      const switching =
        runtime.getSnapshot().activeSessionId !== target.sessionId;
      const empty = switching
        ? await abortable(limit, surface.captureEmptyChatDraft())
        : undefined;
      if (switching && !empty?.()) throw busy();
      const history = await abortable(limit, authorize());
      here();
      if (
        mounted() !== surface ||
        surface.runtime !== runtime ||
        !currentScope() ||
        !currentRequest()
      )
        throw stale();
      if (
        runtime.getSnapshot().activeSessionId !== target.sessionId &&
        !empty?.()
      )
        throw busy();
      if (!runtime.revealSavedSession(history)) throw busy();
      if (messageId) {
        const { element, item } = await waitFor(limit, () => {
          here();
          if (
            mounted() !== surface ||
            surface.runtime !== runtime ||
            runtime.getSnapshot().activeSessionId !== target.sessionId
          )
            throw stale();
          const lines = surface.querySelectorAll<
            HTMLElement & { item?: { id?: string } }
          >('chat-message-assistant, chat-message-user');
          const rows = [...lines].map(line => line.item);
          const rendered = runtime
            .getSnapshot()
            .messages.filter(
              message => message.role === 'user' || message.role === 'assistant'
            );
          if (
            !rows.length ||
            rows.length !== rendered.length ||
            rows.some((item, index) => item !== rendered[index])
          )
            return;
          const direct = rows.findIndex(item => item?.id === messageId);
          const position =
            direct < 0
              ? displayedChatRow(target, rows, history, messageId)
              : direct;
          const element = lines[position];
          return element ? { element, item: element.item } : undefined;
        });
        here();
        if (
          !element.isConnected ||
          !surface.contains(element) ||
          element.item !== item ||
          runtime.getSnapshot().activeSessionId !== target.sessionId ||
          (element.item?.id !== messageId && element.item?.id !== '')
        )
          throw stale();
        element.scrollIntoView({ block: 'nearest' });
      }
    },
  };
}
