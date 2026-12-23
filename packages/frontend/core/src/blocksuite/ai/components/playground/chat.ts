import type {
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import type { FeatureFlagService } from '@affine/core/modules/feature-flag';
import type { AppThemeService } from '@affine/core/modules/theme';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { type NotificationService } from '@blocksuite/affine/shared/services';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import type { EditorHost } from '@blocksuite/affine/std';
import { ShadowlessElement } from '@blocksuite/affine/std';
import type { ExtensionType, Store } from '@blocksuite/affine/store';
import { DeleteIcon, NewPageIcon } from '@blocksuite/icons/lit';
import { css, html, type PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';
import { createRef, type Ref, ref } from 'lit/directives/ref.js';
import { throttle } from 'lodash-es';

import type { AppSidebarConfig } from '../../chat-panel/chat-config';
import { type AIError } from '../../provider';
import {
  AIChatRuntime,
  type AIChatSnapshot,
  PlaygroundAIChatSessionStrategy,
} from '../../runtime/chat';
import {
  type AIChatRequestScope,
  AIChatScopeController,
} from '../../runtime/chat/scope-controller';
import { HISTORY_IMAGE_ACTIONS } from '../../utils/history-image-actions';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import type { DocDisplayConfig } from '../ai-chat-chips';
import type { ChatContextValue } from '../ai-chat-content';
import {
  type ChatContextCapture,
  type ChatContextChange,
  ChatContextOwnership,
  type ChatImageChange,
} from '../ai-chat-content/context-ownership';
import type { AIPlaygroundConfig, AIReasoningConfig } from '../ai-chat-input';
import { MAX_IMAGE_COUNT } from '../ai-chat-input/const';
import {
  type AIChatMessages,
  type HistoryMessage,
  isChatMessage,
} from '../ai-chat-messages';

const createInitialChatContext = (): ChatContextValue => ({
  quote: '',
  images: [],
  abortController: null,
  messages: [],
  status: 'idle',
  error: null,
  markdown: '',
  snapshot: null,
  attachments: [],
  combinedElementsMarkdown: null,
  docs: [],
  html: null,
});

export class PlaygroundChat extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    playground-chat {
      .chat-panel-container {
        display: flex;
        flex-direction: column;
        height: 100%;
        padding: 0 16px;
      }

      .chat-panel-title {
        background: var(--affine-background-primary-color);
        position: relative;
        padding: 8px 0px;
        width: 100%;
        height: 36px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        z-index: 1;

        .chat-panel-title-text {
          font-size: 14px;
          font-weight: 500;
          color: var(--affine-text-secondary-color);
        }

        svg {
          width: 18px;
          height: 18px;
          color: var(--affine-text-secondary-color);
        }
      }

      ai-chat-messages {
        flex: 1;
        overflow-y: auto;
      }

      .chat-panel-hints {
        margin: 0 4px;
        padding: 8px 12px;
        border-radius: 8px;
        border: 1px solid var(--affine-border-color);
        font-size: 14px;
        font-weight: 500;
        cursor: pointer;
      }

      .chat-panel-hints :first-child {
        color: var(--affine-text-primary-color);
      }

      .chat-panel-hints :nth-child(2) {
        color: var(--affine-text-secondary-color);
      }

      .chat-panel-add,
      .chat-panel-delete {
        cursor: pointer;
        padding: 2px;
        display: flex;
        justify-content: center;
        align-items: center;
      }

      .chat-panel-add {
        margin-left: 8px;
        margin-right: auto;
      }

      .chat-panel-delete {
        margin-left: 8px;
        display: none;
      }

      .chat-panel-add:hover svg,
      .chat-panel-delete:hover svg {
        color: ${unsafeCSSVarV2('icon/activated')};
      }
    }
  `;

  @property({ attribute: false })
  accessor host!: EditorHost;

  @property({ attribute: false })
  accessor doc!: Store;

  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor reasoningConfig!: AIReasoningConfig;

  @property({ attribute: false })
  accessor playgroundConfig!: AIPlaygroundConfig;

  @property({ attribute: false })
  accessor appSidebarConfig!: AppSidebarConfig;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor extensions!: ExtensionType[];

  @property({ attribute: false })
  accessor serverService!: ServerService;

  @property({ attribute: false })
  accessor affineFeatureFlagService!: FeatureFlagService;

  @property({ attribute: false })
  accessor affineThemeService!: AppThemeService;

  @property({ attribute: false })
  accessor affineWorkspaceDialogService!: WorkspaceDialogService;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor aiToolsConfigService!: AIToolsConfigService;

  @property({ attribute: false })
  accessor aiModelService!: AIModelService;

  @property({ attribute: false })
  accessor subscriptionService!: SubscriptionService;

  @property({ attribute: false })
  accessor onAISubscribe: (() => Promise<void>) | undefined;

  @property({ attribute: false })
  accessor addChat!: () => Promise<void>;

  @state()
  accessor isLoading = false;

  @state()
  accessor chatContextValue: ChatContextValue = createInitialChatContext();

  @state()
  private accessor loadedSession: CopilotChatHistoryFragment | null = null;

  @state()
  accessor runtimeSnapshot: AIChatSnapshot | null = null;

  private readonly _chatMessagesRef: Ref<AIChatMessages> =
    createRef<AIChatMessages>();

  private runtime: AIChatRuntime | null = null;
  private readonly contextOwnership = new ChatContextOwnership();

  private disposeRuntime: (() => void) | null = null;

  private scrollTimer?: ReturnType<typeof setTimeout>;

  private readonly scopeController = new AIChatScopeController(
    this,
    () =>
      this.doc && this.host
        ? [
            this.doc,
            this.host,
            this.doc.workspace.id,
            this.doc.id,
            this.session?.sessionId,
          ]
        : undefined,
    scope => {
      this.clearRuntime();
      if (scope?.accountId)
        this._initPanel(scope).catch(() => {
          if (scope.isCurrent())
            console.warn('AI playground chat could not be loaded.');
        });
    }
  );

  private clearRuntime() {
    this.disposeRuntime?.();
    const runtime = this.runtime;
    this.runtime = null;
    this.disposeRuntime = null;
    this.runtimeSnapshot = null;
    this.loadedSession = null;
    this.chatContextValue.abortController?.abort();
    this.chatContextValue = this.contextOwnership.reset(
      createInitialChatContext()
    );
    this.isLoading = false;
    clearTimeout(this.scrollTimer);
    this._throttledScrollToEnd.cancel();
    runtime?.dispose();
  }

  get messages() {
    const messages =
      (this.runtimeSnapshot?.messages as HistoryMessage[] | undefined) ??
      this.chatContextValue.messages;
    return messages.filter(item => {
      return (
        isChatMessage(item) ||
        item.messages?.length === 3 ||
        (HISTORY_IMAGE_ACTIONS.includes(item.action) &&
          item.messages?.length === 2)
      );
    });
  }

  get showActions() {
    return false;
  }

  private readonly _initPanel = async (scope: AIChatRequestScope) => {
    if (!scope.isCurrent() || !this.session) return;
    const doc = this.doc;
    const sessionId = this.session.sessionId;
    this.isLoading = true;
    try {
      const session = await scope.request.getSession(
        doc.workspace.id,
        sessionId,
        scope.signal
      );
      if (
        !scope.isCurrent() ||
        !session ||
        session.sessionId !== sessionId ||
        session.workspaceId !== doc.workspace.id ||
        (session.docId && session.docId !== doc.id)
      )
        return;
      this.loadedSession = session;
      this.ensureRuntime(scope);
    } finally {
      if (scope.isCurrent()) this.isLoading = false;
    }
  };

  private readonly syncContextFromRuntime = () => {
    const snapshot = this.runtimeSnapshot;
    if (!snapshot) return;
    this.chatContextValue = this.contextOwnership.update(
      this.chatContextValue,
      {
        messages: snapshot.messages as HistoryMessage[],
        status: snapshot.status,
        error: snapshot.error as AIError | null,
      }
    );
  };

  private readonly ensureRuntime = (scope: AIChatRequestScope) => {
    if (!scope.isCurrent() || !this.loadedSession || this.runtime) return;
    this.runtime = new AIChatRuntime({
      request: scope.request,
      scope: {
        kind: 'fork',
        workspaceId: this.doc.workspace.id,
        docId: this.doc.id,
        parentSessionId:
          this.loadedSession.parentSessionId ?? this.loadedSession.sessionId,
      },
      strategy: new PlaygroundAIChatSessionStrategy(),
    });
    this.disposeRuntime = this.runtime.subscribe(() => {
      this.runtimeSnapshot = this.runtime?.getSnapshot() ?? null;
      this.syncContextFromRuntime();
    });
    this.runtimeSnapshot = this.runtime.getSnapshot();
    this.runtime
      .dispatch({
        type: 'openSessionObject',
        session: this.loadedSession,
      })
      .catch(() => {
        if (scope.isCurrent())
          console.warn('AI playground session could not be opened.');
      });
  };

  private readonly updateContext = (
    context: Partial<ChatContextValue>,
    change?: ChatContextChange
  ) => {
    if (!this.scopeController.capture()?.accountId) return;
    this.chatContextValue = this.contextOwnership.update(
      this.chatContextValue,
      context,
      change
    );
  };

  private readonly updateImages = (change: ChatImageChange) => {
    if (!this.scopeController.capture()?.accountId) return;
    const update = this.contextOwnership.updateImages(
      this.chatContextValue,
      change
    );
    if (!update) return;
    this.chatContextValue = update.value;
    if (update.limited)
      this.notificationService.toast(
        `You can only upload up to ${MAX_IMAGE_COUNT} images`
      );
  };

  private readonly captureSendContext = (): ChatContextCapture | undefined => {
    const scope = this.scopeController.capture();
    const runtime = this.runtime;
    if (!scope?.accountId || !runtime) return;
    const isScopeCurrent = runtime.captureScope();
    const isCurrent = () =>
      scope.isCurrent() && this.runtime === runtime && isScopeCurrent();
    const captured = this.contextOwnership.capture(this.chatContextValue);
    return {
      value: captured.value,
      isCurrent,
      isUnchanged: () =>
        isCurrent() && captured.isUnchanged(this.chatContextValue),
      holds: captured.holds,
      consume: sent => {
        if (!isCurrent()) return false;
        const update = captured.consume(this.chatContextValue, sent);
        if (!update) return false;
        this.chatContextValue = update.value;
        return true;
      },
    };
  };

  private readonly _scrollToEnd = () => {
    if (this.isConnected) this._chatMessagesRef.value?.scrollToEnd();
  };

  private readonly _throttledScrollToEnd = throttle(this._scrollToEnd, 600);

  override disconnectedCallback() {
    super.disconnectedCallback();
    clearTimeout(this.scrollTimer);
    this._throttledScrollToEnd.cancel();
  }

  protected override updated(_changedProperties: PropertyValues) {
    if (!this.isConnected) return;
    if (
      _changedProperties.has('chatContextValue') &&
      (this.chatContextValue.status === 'loading' ||
        this.chatContextValue.status === 'error' ||
        this.chatContextValue.status === 'success')
    ) {
      clearTimeout(this.scrollTimer);
      if (this.isConnected)
        this.scrollTimer = setTimeout(this._scrollToEnd, 500);
    }

    if (
      _changedProperties.has('chatContextValue') &&
      this.chatContextValue.status === 'transmitting'
    ) {
      this._throttledScrollToEnd();
    }
  }

  override render() {
    const isSynchronizing =
      this.runtimeSnapshot?.composer.scopeSelection.syncing ?? false;

    return html`<div class="chat-panel-container">
      <div class="chat-panel-title">
        <div class="chat-panel-title-text">
          ${
            isSynchronizing
              ? html`<span data-testid="chat-panel-embedding-progress"
                  >Synchronizing sources</span
                >`
              : 'AFFiNE AI'
          }
        </div>
        <div class="chat-panel-add" @click=${this.addChat}>
          ${NewPageIcon()}
          <affine-tooltip>Add chat</affine-tooltip>
        </div>
        <ai-history-clear
          .runtime=${this.runtime}
          .doc=${this.doc}
          .session=${this.loadedSession}
          .notificationService=${this.notificationService}
          .onClearHistory=${async (sessionIds: string[]) => {
            for (const sessionId of sessionIds) {
              await this.runtime?.dispatch({
                type: 'deleteSession',
                sessionId,
              });
            }
          }}
          .onHistoryCleared=${() =>
            this.loadedSession
              ? this.runtime
                  ?.dispatch({
                    type: 'openSessionObject',
                    session: { ...this.loadedSession, messages: [] },
                  })
                  .catch(() =>
                    console.warn('AI playground history could not be cleared.')
                  )
              : undefined}
          .chatContextValue=${this.chatContextValue}
        ></ai-history-clear>
        <div class="chat-panel-delete">${DeleteIcon()}</div>
      </div>
      <ai-chat-messages
        ${ref(this._chatMessagesRef)}
        .host=${this.host}
        .workspaceId=${this.doc.workspace.id}
        .docId=${this.doc.id}
        .isHistoryLoading=${this.isLoading}
        .chatContextValue=${this.chatContextValue}
        .session=${this.loadedSession}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .updateContext=${this.updateContext}
        .extensions=${this.extensions}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .affineThemeService=${this.affineThemeService}
        .notificationService=${this.notificationService}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .reasoningConfig=${this.reasoningConfig}
        .messages=${this.messages}
      ></ai-chat-messages>
      <ai-chat-composer
        .host=${this.host}
        .workspaceId=${this.doc.workspace.id}
        .docId=${this.doc.id}
        .session=${this.loadedSession}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .chatContextValue=${this.chatContextValue}
        .updateContext=${this.updateContext}
        .reasoningConfig=${this.reasoningConfig}
        .updateImages=${this.updateImages}
        .captureSendContext=${this.captureSendContext}
        .playgroundConfig=${this.playgroundConfig}
        .docDisplayConfig=${this.docDisplayConfig}
        .searchMenuConfig=${this.searchMenuConfig}
        .serverService=${this.serverService}
        .notificationService=${this.notificationService}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .affineWorkspaceDialogService=${this.affineWorkspaceDialogService}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .subscriptionService=${this.subscriptionService}
        .aiModelService=${this.aiModelService}
        .onAISubscribe=${this.onAISubscribe}
      ></ai-chat-composer>
    </div>`;
  }
}
