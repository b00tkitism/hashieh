import type {
  AIDraftService,
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import type { FeatureFlagService } from '@affine/core/modules/feature-flag';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import {
  CanvasElementType,
  EdgelessCRUDIdentifier,
  getSurfaceBlock,
} from '@blocksuite/affine/blocks/surface';
import { ViewExtensionManagerIdentifier } from '@blocksuite/affine/ext-loader';
import { ConnectorMode } from '@blocksuite/affine/model';
import {
  DocModeProvider,
  NotificationProvider,
  TelemetryProvider,
} from '@blocksuite/affine/shared/services';
import type { EditorHost } from '@blocksuite/affine/std';
import { html, LitElement, nothing, type PropertyValues } from 'lit';
import { property, query, state } from 'lit/decorators.js';
import { classMap } from 'lit/directives/class-map.js';
import { repeat } from 'lit/directives/repeat.js';
import { throttle } from 'lodash-es';
import type { Subscription } from 'rxjs';

import {
  ChatBlockPeekViewActions,
  constructUserInfoWithMessages,
} from '../_common/chat-actions-handle';
import { type AIChatBlockModel } from '../blocks';
import type { SearchMenuConfig } from '../components/ai-chat-add-context';
import type { DocDisplayConfig } from '../components/ai-chat-chips';
import {
  type ChatContextCapture,
  type ChatContextChange,
  ChatContextOwnership,
  type ChatImageChange,
} from '../components/ai-chat-content/context-ownership';
import type { AIReasoningConfig } from '../components/ai-chat-input';
import { MAX_IMAGE_COUNT } from '../components/ai-chat-input/const';
import type { ChatMessage } from '../components/ai-chat-messages';
import { ChatMessagesSchema } from '../components/ai-chat-messages';
import type { TextRendererOptions } from '../components/text-renderer';
import { AIChatErrorRenderer } from '../messages/error';
import { AIAppEvents, type AIError } from '../provider';
import {
  AIChatRuntime,
  type AIChatScope,
  type AIChatSnapshot,
  ChatBlockAIChatSessionStrategy,
} from '../runtime/chat';
import {
  type AIChatRequestScope,
  AIChatScopeController,
} from '../runtime/chat/scope-controller';
import { mergeStreamContent } from '../utils/stream-objects';
import { PeekViewStyles } from './styles';
import type { ChatContext } from './types';
import { calcChildBound } from './utils';

export class AIChatBlockPeekView extends LitElement {
  static override styles = PeekViewStyles;

  private get _modeService() {
    return this.host.std.get(DocModeProvider);
  }

  private get _sessionId() {
    return this.blockModel.props.sessionId;
  }

  private get historyMessagesString() {
    return this.blockModel.props.messages;
  }

  private get blockId() {
    return this.blockModel.id;
  }

  private get rootDocId() {
    return this.blockModel.props.rootDocId;
  }

  private get rootWorkspaceId() {
    return this.blockModel.props.rootWorkspaceId;
  }

  private _textRendererOptions: TextRendererOptions = {};

  private _forkBlockId: string | undefined = undefined;

  private runtime: AIChatRuntime | null = null;
  private readonly contextOwnership = new ChatContextOwnership<ChatContext>();

  private modelSubscription?: Subscription;
  private branchWriteSequence = 0;
  private scrollTimer?: ReturnType<typeof setTimeout>;
  private scrollFrame?: number;

  private readonly scopeController = new AIChatScopeController(
    this,
    () =>
      this.host && this.blockModel
        ? [
            this.host,
            this.host.store,
            this.blockModel,
            this.rootWorkspaceId,
            this.rootDocId,
            this._sessionId,
            this.historyMessagesString,
          ]
        : undefined,
    scope => this.resetScope(scope)
  );

  private disposeRuntime: (() => void) | null = null;

  private resetScope(scope: AIChatRequestScope | undefined) {
    this.branchWriteSequence++;
    this.modelSubscription?.unsubscribe();
    this.modelSubscription = undefined;
    this.disposeRuntime?.();
    const runtime = this.runtime;
    this.disposeRuntime = null;
    this.runtime = null;
    this.runtimeSnapshot = null;
    this.session = undefined;
    this.forkSession = undefined;
    this._resetContext();
    this._historyMessages = this.blockModel
      ? this._deserializeHistoryChatMessages(this.historyMessagesString)
      : [];
    runtime?.dispose();
    this.observeBlock();
    if (!scope?.isCurrent()) return;
    this.initSession(scope).catch(() => {
      if (scope.isCurrent())
        console.error('Failed to initialize chat block view');
    });
  }

  private observeBlock() {
    this.modelSubscription?.unsubscribe();
    this.modelSubscription = undefined;
    if (!this.isConnected || !this.blockModel) return;
    this.modelSubscription = this.blockModel.propsUpdated.subscribe(
      ({ key }) => {
        if (
          !['sessionId', 'rootWorkspaceId', 'rootDocId', 'messages'].includes(
            key
          )
        )
          return;
        this._historyMessages = this._deserializeHistoryChatMessages(
          this.historyMessagesString
        );
        this.scopeController.refresh();
      }
    );
  }

  private readonly _deserializeHistoryChatMessages = (
    historyMessagesString: string
  ) => {
    try {
      const result = ChatMessagesSchema.safeParse(
        JSON.parse(historyMessagesString)
      );
      if (result.success) {
        return result.data;
      } else {
        return [];
      }
    } catch {
      return [];
    }
  };

  private readonly _constructBranchChatBlockMessages = async (
    scope: AIChatRequestScope,
    rootWorkspaceId: string,
    forkSessionId: string,
    docId?: string
  ) => {
    const currentUserInfo = AIAppEvents.userInfo.value;
    let histories: BlockSuitePresets.AIHistory[];
    try {
      histories = await scope.request.histories.chats(
        rootWorkspaceId,
        forkSessionId,
        docId,
        scope.signal
      );
    } catch (error) {
      if (!scope.isCurrent()) return [];
      throw error;
    }
    if (!scope.isCurrent()) return [];
    const forkMessages = (histories?.[0]?.messages ?? []) as ChatMessage[];
    const forkLength = forkMessages.length;
    const historyLength = this._historyMessages.length;

    if (!forkLength || forkLength <= historyLength) {
      return constructUserInfoWithMessages(forkMessages, currentUserInfo);
    }

    // Update history messages with the fork messages, keep user info
    const historyMessages = this._historyMessages.map((message, idx) => {
      return {
        ...message,
        id: forkMessages[idx]?.id ?? message.id,
        attachments: [],
      };
    });

    const currentChatMessages = constructUserInfoWithMessages(
      forkMessages.slice(historyLength),
      currentUserInfo
    );
    return [...historyMessages, ...currentChatMessages];
  };

  private readonly _resetContext = () => {
    const { abortController } = this.chatContext;
    if (abortController) {
      abortController.abort();
    }

    this.chatContext = this.contextOwnership.reset({
      status: 'idle',
      error: null,
      images: [],
      abortController: null,
      messages: [],
      quote: '',
      markdown: '',
      snapshot: null,
      combinedElementsMarkdown: null,
      html: null,
      docs: [],
      attachments: [],
    });
    this._forkBlockId = undefined;
  };

  private get sessionScope(): Extract<AIChatScope, { kind: 'chat-block' }> {
    return {
      kind: 'chat-block',
      workspaceId: this.rootWorkspaceId,
      docId: this.rootDocId,
      blockId: this.blockId,
      parentSessionId: this._sessionId,
      latestMessageId: this._historyMessages.at(-1)?.id,
    };
  }

  private createRuntime(scope: AIChatRequestScope) {
    return new AIChatRuntime({
      request: scope.request,
      scope: this.sessionScope,
      strategy: new ChatBlockAIChatSessionStrategy(),
    });
  }

  private readonly initSession = async (lifetime: AIChatRequestScope) => {
    const blockModel = this.blockModel;
    const scope = this.sessionScope;
    try {
      const session =
        await new ChatBlockAIChatSessionStrategy().loadInitialSession(
          scope,
          lifetime.request,
          lifetime.signal
        );
      if (
        !lifetime.isCurrent() ||
        !this.isConnected ||
        this.blockModel !== blockModel ||
        this._sessionId !== scope.parentSessionId ||
        this.rootWorkspaceId !== scope.workspaceId ||
        this.rootDocId !== scope.docId
      )
        return;
      if (
        session &&
        (session.sessionId !== scope.parentSessionId ||
          session.workspaceId !== scope.workspaceId ||
          (session.docId && session.docId !== scope.docId))
      )
        return;
      this.session = session ?? undefined;
      this._historyMessages = this._historyMessages.map((message, index) => ({
        ...message,
        attachments: session?.messages?.[index]?.attachments ?? [],
      }));
      this.ensureRuntime();
    } catch {
      if (lifetime.isCurrent())
        console.error('Failed to load chat block history');
    }
  };

  private readonly _onChatSuccess = async () => {
    const scope = this.scopeController.capture();
    if (!scope) return;
    if (!this._forkBlockId) {
      await this._createForkChatBlock();
    }
    if (!scope.isCurrent()) return;
    // Update new chat block messages if there are contents returned from AI
    await this.updateChatBlockMessages();
  };

  /**
   * Create a new AI chat block based on the current session and history messages
   */
  private readonly _createForkChatBlock = async () => {
    const scope = this.scopeController.capture();
    if (!scope || this.host.store.readonly || this.blockModel.isLocked())
      return;
    // Only create AI chat block in edgeless mode
    const mode = this._modeService.getEditorMode();
    if (mode !== 'edgeless') {
      return;
    }

    // If there is already a chat block, do not create a new one
    if (this._forkBlockId) {
      return;
    }

    // If there is no session id or chat messages, do not create a new chat block
    const forkSessionId = this.forkSession?.sessionId;
    if (!forkSessionId || !this.chatContext.messages.length) {
      return;
    }

    const { store } = this.host;
    // create a new AI chat block
    const surfaceBlock = store
      .getAllModels()
      .find(block => block.flavour === 'affine:surface');
    if (!surfaceBlock) {
      return;
    }

    // Get fork session messages
    const { rootWorkspaceId, rootDocId } = this;
    const sequence = ++this.branchWriteSequence;
    const messages = await this._constructBranchChatBlockMessages(
      scope,
      rootWorkspaceId,
      forkSessionId,
      rootDocId
    );
    if (
      !messages.length ||
      !scope.isCurrent() ||
      sequence !== this.branchWriteSequence ||
      this._forkBlockId ||
      this.forkSession?.sessionId !== forkSessionId ||
      store.readonly ||
      this._modeService.getEditorMode() !== 'edgeless' ||
      this.blockModel.isLocked() ||
      !store.getBlock(this.blockId) ||
      !store.getBlock(surfaceBlock.id)
    ) {
      return;
    }

    const bound = calcChildBound(this.blockModel, this.host.std);

    const crud = this.host.std.get(EdgelessCRUDIdentifier);
    const forkBlockId = crud.addBlock(
      'affine:embed-ai-chat',
      {
        xywh: bound.serialize(),
        messages: JSON.stringify(messages),
        sessionId: forkSessionId,
        rootWorkspaceId: rootWorkspaceId,
        rootDocId: rootDocId,
      },
      surfaceBlock.id
    );

    if (!forkBlockId) {
      return;
    }
    this._forkBlockId = forkBlockId;

    // Connect the parent chat block to the AI chat block
    crud.addElement(CanvasElementType.CONNECTOR, {
      mode: ConnectorMode.Curve,
      controllers: [],
      source: { id: this.blockId },
      target: { id: forkBlockId },
    });

    const telemetryService = this.host.std.getOptional(TelemetryProvider);
    telemetryService?.track('CanvasElementAdded', {
      control: 'conversation',
      page: 'whiteboard editor',
      module: 'canvas',
      segment: 'whiteboard',
      type: 'chat block',
      category: 'branch',
    });
  };

  /**
   * Update the current chat messages with the new message
   */
  updateChatBlockMessages = async () => {
    const scope = this.scopeController.capture();
    if (!scope || this.host.store.readonly || this.blockModel.isLocked())
      return;
    const forkSessionId = this.forkSession?.sessionId;
    if (!this._forkBlockId || !forkSessionId) {
      return;
    }

    const { store } = this.host;
    const chatBlock = store.getBlock(this._forkBlockId);
    if (!chatBlock || chatBlock.model.flavour !== 'affine:embed-ai-chat')
      return;
    const target = chatBlock.model as AIChatBlockModel;
    if (target.isLocked()) return;

    // Get fork session messages
    const { rootWorkspaceId, rootDocId } = this;
    const sequence = ++this.branchWriteSequence;
    const messages = await this._constructBranchChatBlockMessages(
      scope,
      rootWorkspaceId,
      forkSessionId,
      rootDocId
    );
    if (
      !messages.length ||
      !scope.isCurrent() ||
      sequence !== this.branchWriteSequence ||
      store.readonly ||
      this.blockModel.isLocked() ||
      target.isLocked() ||
      this.forkSession?.sessionId !== forkSessionId ||
      store.getBlock(this._forkBlockId)?.model !== chatBlock.model
    ) {
      return;
    }
    store.updateBlock(chatBlock.model, {
      messages: JSON.stringify(messages),
    });
  };

  updateContext = (
    context: Partial<ChatContext>,
    change?: ChatContextChange
  ) => {
    if (!this.scopeController.capture()?.accountId) return;
    this.chatContext = this.contextOwnership.update(
      this.chatContext,
      context,
      change
    );
  };

  private readonly updateImages = (change: ChatImageChange) => {
    if (!this.scopeController.capture()?.accountId) return;
    const update = this.contextOwnership.updateImages(this.chatContext, change);
    if (!update) return;
    this.chatContext = update.value;
    if (update.limited)
      this.host.std
        .get(NotificationProvider)
        .toast(`You can only upload up to ${MAX_IMAGE_COUNT} images`);
  };

  private readonly captureSendContext = (): ChatContextCapture | undefined => {
    const scope = this.scopeController.capture();
    const runtime = this.runtime;
    if (!scope?.accountId || !runtime) return;
    const isScopeCurrent = runtime.captureScope();
    const isCurrent = () =>
      scope.isCurrent() && this.runtime === runtime && isScopeCurrent();
    const captured = this.contextOwnership.capture(this.chatContext);
    return {
      value: captured.value,
      isCurrent,
      isUnchanged: () => isCurrent() && captured.isUnchanged(this.chatContext),
      holds: captured.holds,
      consume: sent => {
        if (!isCurrent()) return false;
        const update = captured.consume(this.chatContext, sent);
        if (!update) return false;
        this.chatContext = update.value;
        return true;
      },
    };
  };

  private readonly syncContextFromRuntime = () => {
    const snapshot = this.runtimeSnapshot;
    if (!snapshot) return;
    const activeSession = snapshot.sessions.find(
      session => session.sessionId === snapshot.activeSessionId
    );
    this.forkSession = activeSession;
    this.chatContext = this.contextOwnership.update(this.chatContext, {
      messages: snapshot.messages as ChatMessage[],
      status: snapshot.status,
      error: snapshot.error as AIError | null,
    });
  };

  private readonly ensureRuntime = () => {
    const scope = this.scopeController.capture();
    if (
      !scope ||
      !this.isConnected ||
      this.runtime ||
      !this.session ||
      !this._historyMessages.length
    )
      return;
    this.runtime = this.createRuntime(scope);
    this.disposeRuntime = this.runtime.subscribe(() => {
      this.runtimeSnapshot = this.runtime?.getSnapshot() ?? null;
      this.syncContextFromRuntime();
    });
    this.runtimeSnapshot = this.runtime.getSnapshot();
    if (this.forkSession) {
      this.runtime
        .dispatch({
          type: 'openSessionObject',
          session: this.forkSession,
        })
        .catch(() => {
          if (scope.isCurrent())
            console.warn('AI chat session could not be opened.');
        });
    }
  };

  /**
   * Clean current chat messages and delete the newly created AI chat block
   */
  private readonly _onHistoryCleared = async () => {
    if (
      !this.scopeController.capture() ||
      this.host.store.readonly ||
      this.blockModel.isLocked()
    )
      return;
    this.branchWriteSequence++;
    const { _forkBlockId, host } = this;
    if (_forkBlockId) {
      const surface = getSurfaceBlock(host.store);
      const crud = host.std.get(EdgelessCRUDIdentifier);
      const chatBlock = host.store.getBlock(_forkBlockId)?.model;
      if (chatBlock) {
        const connectors = surface?.getConnectors(chatBlock.id);
        host.store.transact(() => {
          // Delete the AI chat block
          crud.removeElement(_forkBlockId);
          // Delete the connectors
          connectors?.forEach(connector => {
            crud.removeElement(connector.id);
          });
        });
      }
    }
    this._resetContext();
  };

  private readonly _scrollToEnd = () => {
    if (!this.isConnected) return;
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      if (!this.isConnected || !this._chatMessagesContainer) return;
      this._chatMessagesContainer.scrollTo({
        top: this._chatMessagesContainer.scrollHeight,
        behavior: 'smooth',
      });
    });
  };

  private readonly _throttledScrollToEnd = throttle(this._scrollToEnd, 600);

  /**
   * Retry the last chat message
   */
  retry = async (asNew = false) => {
    const scope = this.scopeController.capture();
    if (scope && this.runtime) {
      const lastAssistantMessage = this.chatContext.messages.findLast(
        message => message.role === 'assistant'
      );
      await this.runtime.dispatch({
        type: 'retry',
        messageId: lastAssistantMessage?.id ?? '',
        asNew,
        onCompleted: () =>
          scope.isCurrent() ? this.updateChatBlockMessages() : undefined,
      });
      return;
    }
  };

  CurrentMessages = (currentMessages: ChatMessage[]) => {
    if (!currentMessages.length) {
      return nothing;
    }

    const { host } = this;
    const actions = ChatBlockPeekViewActions;

    return html`${repeat(
      currentMessages,
      (_, index) => index,
      (message, idx) => {
        const { status, error } = this.chatContext;
        const isAssistantMessage = message.role === 'assistant';
        const isLastReply =
          idx === currentMessages.length - 1 && isAssistantMessage;
        const messageState =
          isLastReply && (status === 'transmitting' || status === 'loading')
            ? 'generating'
            : 'finished';
        const shouldRenderError = isLastReply && status === 'error' && !!error;
        const isNotReady = status === 'transmitting' || status === 'loading';
        const shouldRenderCopyMore =
          isAssistantMessage && !(isLastReply && isNotReady);
        const markdown = message.streamObjects?.length
          ? mergeStreamContent(message.streamObjects)
          : message.content;
        const shouldRenderActions = isLastReply && !!markdown && !isNotReady;

        const messageClasses = classMap({
          'assistant-message-container': isAssistantMessage,
        });

        if (status === 'loading' && isLastReply) {
          return html`<ai-loading></ai-loading>`;
        }

        const notificationService = this.host.std.get(NotificationProvider);

        return html`<div class=${messageClasses}>
          <ai-chat-block-message
            .host=${host}
            .state=${messageState}
            .message=${message}
            .textRendererOptions=${this._textRendererOptions}
          ></ai-chat-block-message>
          ${
            shouldRenderError
              ? AIChatErrorRenderer(
                  error,
                  host,
                  asNew => void this.retry(asNew)
                )
              : nothing
          }
          ${
            shouldRenderCopyMore
              ? html` <chat-copy-more
                  .host=${host}
                  .session=${this.forkSession}
                  .actions=${actions}
                  .content=${markdown}
                  .isLast=${isLastReply}
                  .messageId=${message.id ?? undefined}
                  .retry=${() => this.retry()}
                  .notificationService=${notificationService}
                ></chat-copy-more>`
              : nothing
          }
          ${
            shouldRenderActions
              ? html`<chat-action-list
                  .host=${host}
                  .session=${this.forkSession}
                  .actions=${actions}
                  .content=${markdown}
                  .messageId=${message.id ?? undefined}
                  .layoutDirection=${'horizontal'}
                  .notificationService=${notificationService}
                ></chat-action-list>`
              : nothing
          }
        </div>`;
      }
    )}`;
  };

  override connectedCallback() {
    super.connectedCallback();
    const extensions = this.host.std
      .get(ViewExtensionManagerIdentifier)
      .get('preview-page');

    this._textRendererOptions = {
      extensions,
      affineFeatureFlagService: this.affineFeatureFlagService,
    };
    this._historyMessages = this._deserializeHistoryChatMessages(
      this.historyMessagesString
    );
    this.observeBlock();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.modelSubscription?.unsubscribe();
    this.modelSubscription = undefined;
    clearTimeout(this.scrollTimer);
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = undefined;
    this._throttledScrollToEnd.cancel();
  }

  override firstUpdated() {
    this._scrollToEnd();
  }

  protected override updated(changedProperties: PropertyValues) {
    if (!this.isConnected) return;
    if (changedProperties.has('blockModel')) {
      this.observeBlock();
      if (!this.scopeController.capture())
        this._historyMessages = this._deserializeHistoryChatMessages(
          this.historyMessagesString
        );
    }
    if (
      changedProperties.has('session') ||
      changedProperties.has('_historyMessages')
    ) {
      this.ensureRuntime();
    }

    if (
      changedProperties.has('chatContext') &&
      (this.chatContext.status === 'loading' ||
        this.chatContext.status === 'error' ||
        this.chatContext.status === 'success')
    ) {
      clearTimeout(this.scrollTimer);
      if (this.isConnected)
        this.scrollTimer = setTimeout(this._scrollToEnd, 500);
    }

    if (
      changedProperties.has('chatContext') &&
      this.chatContext.status === 'transmitting'
    ) {
      this._throttledScrollToEnd();
    }
  }

  override render() {
    const { host, _historyMessages } = this;
    if (!_historyMessages.length) {
      return nothing;
    }

    const latestHistoryMessage = _historyMessages[_historyMessages.length - 1];
    const latestMessageCreatedAt = latestHistoryMessage.createdAt;
    const { chatContext, updateContext, _textRendererOptions } = this;

    const { messages: currentChatMessages } = chatContext;
    const notificationService = this.host.std.get(NotificationProvider);

    return html`<div class="ai-chat-block-peek-view-container">
      <div class="history-clear-container">
        <ai-history-clear
          .runtime=${this.runtime}
          .doc=${this.host.store}
          .session=${this.forkSession}
          .onClearHistory=${async (sessionIds: string[]) => {
            for (const sessionId of sessionIds) {
              await this.runtime?.dispatch({
                type: 'deleteSession',
                sessionId,
              });
            }
          }}
          .onHistoryCleared=${this._onHistoryCleared}
          .chatContextValue=${chatContext}
          .notificationService=${notificationService}
        ></ai-history-clear>
      </div>
      <div class="ai-chat-messages-container">
        <ai-chat-block-messages
          .host=${host}
          .messages=${_historyMessages}
          .textRendererOptions=${_textRendererOptions}
        ></ai-chat-block-messages>
        <date-time .date=${latestMessageCreatedAt}></date-time>
        <div class="new-chat-messages-container">
          ${this.CurrentMessages(currentChatMessages)}
        </div>
      </div>
      <ai-chat-composer
        .host=${host}
        .workspaceId=${this.rootWorkspaceId}
        .docId=${this.rootDocId}
        .session=${this.forkSession ?? this.session}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .chatContextValue=${chatContext}
        .updateContext=${updateContext}
        .updateImages=${this.updateImages}
        .captureSendContext=${this.captureSendContext}
        .docDisplayConfig=${this.docDisplayConfig}
        .searchMenuConfig=${this.searchMenuConfig}
        .affineWorkspaceDialogService=${this.affineWorkspaceDialogService}
        .notificationService=${notificationService}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .aiModelService=${this.aiModelService}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .onChatSuccess=${this._onChatSuccess}
        .trackOptions=${{
          where: 'ai-chat-block',
          control: 'chat-send',
        }}
        .portalContainer=${this.parentElement}
        .reasoningConfig=${this.reasoningConfig}
        .serverService=${this.serverService}
        .subscriptionService=${this.subscriptionService}
        .onAISubscribe=${this.onAISubscribe}
      ></ai-chat-composer>
    </div> `;
  }

  @query('.ai-chat-messages-container')
  accessor _chatMessagesContainer!: HTMLDivElement;

  @property({ attribute: false })
  accessor blockModel!: AIChatBlockModel;

  @property({ attribute: false })
  accessor host!: EditorHost;

  @property({ attribute: false })
  accessor reasoningConfig!: AIReasoningConfig;

  @property({ attribute: false })
  accessor serverService!: ServerService;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor affineFeatureFlagService!: FeatureFlagService;

  @property({ attribute: false })
  accessor affineWorkspaceDialogService!: WorkspaceDialogService;

  @property({ attribute: false })
  accessor aiDraftService!: AIDraftService;

  @property({ attribute: false })
  accessor aiToolsConfigService!: AIToolsConfigService;

  @property({ attribute: false })
  accessor aiModelService!: AIModelService;

  @property({ attribute: false })
  accessor subscriptionService!: SubscriptionService;

  @property({ attribute: false })
  accessor onAISubscribe!: () => Promise<void>;

  @state()
  accessor _historyMessages: ChatMessage[] = [];

  @state()
  accessor chatContext: ChatContext = {
    quote: '',
    markdown: '',
    snapshot: null,
    combinedElementsMarkdown: null,
    html: null,
    docs: [],
    attachments: [],
    status: 'idle',
    error: null,
    images: [],
    abortController: null,
    messages: [],
  };

  @state()
  accessor runtimeSnapshot: AIChatSnapshot | null = null;

  @state()
  accessor session: CopilotChatHistoryFragment | null | undefined;

  @state()
  accessor forkSession: CopilotChatHistoryFragment | null | undefined;
}

declare global {
  interface HTMLElementTagNameMap {
    'ai-chat-block-peek-view': AIChatBlockPeekView;
  }
}

export const AIChatBlockPeekViewTemplate = (
  blockModel: AIChatBlockModel,
  host: EditorHost,
  docDisplayConfig: DocDisplayConfig,
  searchMenuConfig: SearchMenuConfig,
  reasoningConfig: AIReasoningConfig,
  serverService: ServerService,
  affineFeatureFlagService: FeatureFlagService,
  affineWorkspaceDialogService: WorkspaceDialogService,
  aiDraftService: AIDraftService,
  aiToolsConfigService: AIToolsConfigService,
  aiModelService: AIModelService,
  subscriptionService: SubscriptionService,
  onAISubscribe: (() => Promise<void>) | undefined
) => {
  return html`<ai-chat-block-peek-view
    .blockModel=${blockModel}
    .host=${host}
    .docDisplayConfig=${docDisplayConfig}
    .searchMenuConfig=${searchMenuConfig}
    .reasoningConfig=${reasoningConfig}
    .serverService=${serverService}
    .affineFeatureFlagService=${affineFeatureFlagService}
    .affineWorkspaceDialogService=${affineWorkspaceDialogService}
    .aiDraftService=${aiDraftService}
    .aiToolsConfigService=${aiToolsConfigService}
    .aiModelService=${aiModelService}
    .subscriptionService=${subscriptionService}
    .onAISubscribe=${onAISubscribe}
  ></ai-chat-block-peek-view>`;
};
