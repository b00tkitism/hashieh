import type {
  AIDraft,
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import type { AIDraftState } from '@affine/core/modules/ai-button/services/ai-draft';
import {
  copyDraftContext,
  DRAFT_CONTEXT_FIELDS,
  emptyDraftContext,
} from '@affine/core/modules/ai-button/services/ai-draft-context';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import type { FeatureFlagService } from '@affine/core/modules/feature-flag';
import type { PeekViewService } from '@affine/core/modules/peek-view';
import type { AppThemeService } from '@affine/core/modules/theme';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { type EditorHost, ShadowlessElement } from '@blocksuite/affine/std';
import type { ExtensionType } from '@blocksuite/affine/store';
import type { NotificationService } from '@blocksuite/affine-shared/services';
import { type Signal } from '@preact/signals-core';
import { css, html, type PropertyValues, type TemplateResult } from 'lit';
import { property, state } from 'lit/decorators.js';
import { classMap } from 'lit/directives/class-map.js';
import { createRef, type Ref, ref } from 'lit/directives/ref.js';
import { styleMap } from 'lit/directives/style-map.js';
import { pick } from 'lodash-es';

import { AIAppEvents } from '../../provider/ai-app-events';
import type { AIChatParams } from '../../provider/ai-provider';
import {
  mountConversationSurface,
  updateConversationSurface,
} from '../../provider/conversation-surfaces';
import type { AIChatRuntime, AIChatSnapshot } from '../../runtime/chat';
import { extractSelectedContent } from '../../utils/extract';
import { HISTORY_IMAGE_ACTIONS } from '../../utils/history-image-actions';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import type { DocDisplayConfig } from '../ai-chat-chips';
import type { AIReasoningConfig } from '../ai-chat-input';
import { MAX_IMAGE_COUNT } from '../ai-chat-input/const';
import {
  type AIChatMessages,
  type HistoryMessage,
  isChatMessage,
} from '../ai-chat-messages';
import {
  type ChatContextCapture,
  type ChatContextChange,
  ChatContextOwnership,
  type ChatImageChange,
} from './context-ownership';
import type { ChatContextValue } from './type';

const createChatContextValue = (): ChatContextValue => ({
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

export class AIChatContent extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    ai-chat-content {
      display: flex;
      flex-direction: column;
      justify-content: center;
      height: 100%;

      ai-chat-messages {
        flex: 1;
        overflow-y: auto;
        padding: 0 var(--h-padding);
        transition:
          flex-grow 0.32s cubic-bezier(0.07, 0.83, 0.46, 1),
          padding-top 0.32s ease,
          padding-bottom 0.32s ease;
      }
      ai-chat-messages.independent-mode.no-message {
        flex-grow: 0;
        flex-shrink: 0;
        overflow-y: visible;
      }
    }
    chat-panel-split-view {
      height: 100%;
      width: 100%;
      container-type: inline-size;
      container-name: chat-panel-split-view;
    }
    .chat-panel-main {
      --h-padding: 8px;
      display: flex;
      flex-direction: column;
      justify-content: center;
      height: 100%;
      width: 100%;
      padding: 8px calc(24px - var(--h-padding)) 0 calc(24px - var(--h-padding));
      max-width: 800px;
      margin: 0 auto;
    }

    ai-chat-composer {
      padding: 0 var(--h-padding);
    }

    @container chat-panel-split-view (width < 540px) {
      .chat-panel-main {
        padding: 8px calc(12px - var(--h-padding)) 0
          calc(12px - var(--h-padding));
      }
    }
  `;

  @property({ attribute: false })
  accessor independentMode: boolean | undefined;

  @property({ attribute: false })
  accessor onboardingOffsetY!: number;

  @property({ attribute: false })
  accessor host: EditorHost | null | undefined;

  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor runtime: AIChatRuntime | null | undefined;

  @property({ attribute: false })
  accessor runtimeSnapshot: AIChatSnapshot | null | undefined;

  @property({ attribute: false })
  accessor workspaceId!: string;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @property({ attribute: false })
  accessor reasoningConfig!: AIReasoningConfig;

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
  accessor affineWorkspaceDialogService!: WorkspaceDialogService;

  @property({ attribute: false })
  accessor affineThemeService!: AppThemeService;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor aiDraftService: AIDraft | undefined;

  @property({ attribute: false })
  accessor aiToolsConfigService!: AIToolsConfigService;

  @property({ attribute: false })
  accessor aiModelService!: AIModelService;

  @property({ attribute: false })
  accessor onOpenDoc!: (docId: string, sessionId?: string) => void;

  @property({ attribute: false })
  accessor width: Signal<number | undefined> | undefined;

  @property({ attribute: false })
  accessor peekViewService!: PeekViewService;

  @property({ attribute: false })
  accessor subscriptionService!: SubscriptionService;

  @property({ attribute: false })
  accessor onAISubscribe!: () => Promise<void>;

  @state()
  accessor chatContextValue: ChatContextValue = createChatContextValue();

  @state()
  private accessor showPreviewPanel = false;

  @state()
  private accessor previewPanelContent: TemplateResult<1> | null = null;

  private readonly chatMessagesRef: Ref<AIChatMessages> =
    createRef<AIChatMessages>();

  private lastScrollTop: number | undefined;
  private connectionVersion = 0;
  private contextVersion = 0;
  private scrollTarget: AIChatMessages | undefined;
  private boundDraft: AIDraft | undefined;
  private draftRestored: Promise<void> = Promise.resolve();
  private readonly contextOwnership = new ChatContextOwnership();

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

  get isHistoryLoading() {
    const snapshot = this.runtimeSnapshot;
    return (
      snapshot?.readiness === 'initializing' || !!snapshot?.history.loading
    );
  }

  private readonly updateContext = (
    context: Partial<ChatContextValue>,
    change?: ChatContextChange
  ) => {
    if (this.aiDraftService && !this.aiDraftService.isCurrent()) return;
    this.contextVersion++;
    this.chatContextValue = this.contextOwnership.update(
      this.chatContextValue,
      context,
      change
    );
    this.updateDraft(context).catch(() => {
      console.warn('AI draft could not be saved.');
    });
  };

  private readonly updateImages = (change: ChatImageChange) => {
    if (this.aiDraftService && !this.aiDraftService.isCurrent()) return;
    const update = this.contextOwnership.updateImages(
      this.chatContextValue,
      change
    );
    if (!update) return;
    this.contextVersion++;
    this.chatContextValue = update.value;
    this.updateDraft(update.patch).catch(() => {
      console.warn('AI draft could not be saved.');
    });
    if (update.limited)
      this.notificationService.toast(
        `You can only upload up to ${MAX_IMAGE_COUNT} images`
      );
  };

  private readonly captureSendContext = (): ChatContextCapture | undefined => {
    const isCurrent = this.captureOwner();
    if (!isCurrent()) return;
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
        if (update.value !== this.chatContextValue) {
          this.contextVersion++;
          this.chatContextValue = update.value;
          this.updateDraft(update.patch).catch(() => {
            console.warn('AI draft could not be saved.');
          });
        }
        return true;
      },
    };
  };

  private captureOwner() {
    const {
      connectionVersion,
      aiDraftService,
      runtime,
      host,
      workspaceId,
      docId,
      serverService,
    } = this;
    const connected = this.isConnected;
    const isCurrentScope = runtime?.captureScope();
    const server = serverService?.server;
    const accountId = serverService?.server.account$.value?.id;
    return () =>
      this.isConnected === connected &&
      this.connectionVersion === connectionVersion &&
      this.aiDraftService === aiDraftService &&
      (!aiDraftService || aiDraftService.isCurrent()) &&
      this.runtime === runtime &&
      this.host === host &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.serverService === serverService &&
      serverService?.server === server &&
      serverService?.server.account$.value?.id === accountId &&
      (!isCurrentScope || isCurrentScope());
  }

  private captureContext() {
    const isOwnerCurrent = this.captureOwner();
    const contextVersion = this.contextVersion;
    const isCurrentRequest = this.runtime?.captureRequest();
    return () =>
      this.isConnected &&
      isOwnerCurrent() &&
      this.contextVersion === contextVersion &&
      (!isCurrentRequest || isCurrentRequest());
  }

  private readonly updateDraft = async (context: Partial<ChatContextValue>) => {
    if (!this.aiDraftService) {
      return;
    }
    const draft: Partial<AIDraftState> = pick(context, [
      'quote',
      'images',
      'markdown',
      ...DRAFT_CONTEXT_FIELDS,
    ]);
    if (!Object.keys(draft).length) {
      return;
    }
    await this.aiDraftService.setDraft(draft);
  };

  private readonly onScrollEnd = () => {
    this.lastScrollTop = this.scrollTarget?.scrollTop;
  };

  private _initializeScrollListeners() {
    const chatMessages = this.chatMessagesRef.value;
    if (this.scrollTarget === chatMessages) return;
    this.scrollTarget?.removeEventListener('scrollend', this.onScrollEnd);
    this.scrollTarget = chatMessages;
    if (chatMessages) {
      const connectionVersion = this.connectionVersion;
      chatMessages.updateComplete
        .then(() => {
          if (
            !this.isConnected ||
            this.connectionVersion !== connectionVersion ||
            this.scrollTarget !== chatMessages
          )
            return;
          chatMessages.addEventListener('scrollend', this.onScrollEnd);
        })
        .catch(() => {
          console.warn('AI chat scroll state could not be initialized.');
        });
    }
  }

  protected override updated(changedProperties: PropertyValues) {
    if (
      changedProperties.has('runtime') ||
      changedProperties.has('runtimeSnapshot')
    )
      updateConversationSurface(this);
    // restore pinned chat scroll position
    if (
      changedProperties.has('host') &&
      this.session?.pinned &&
      this.lastScrollTop !== undefined
    ) {
      this.chatMessagesRef.value?.scrollToPos(this.lastScrollTop);
    }

    this._initializeScrollListeners();
  }

  protected override willUpdate() {
    this.restoreDraftOwnership();
  }

  private readonly restoreDraftContext = (draft: AIDraftState) => {
    this.contextVersion++;
    this.chatContextValue = this.contextOwnership.update(
      this.chatContextValue,
      {
        ...emptyDraftContext(),
        ...copyDraftContext(draft),
        quote: draft.quote,
        markdown: draft.markdown,
        images: [...draft.images],
      }
    );
  };

  private restoreDraftOwnership() {
    if (!this.isConnected) return;
    if (this.boundDraft === this.aiDraftService) return;
    this.boundDraft = this.aiDraftService;
    this.contextVersion++;
    this.chatContextValue = this.contextOwnership.reset(
      createChatContextValue()
    );
    this.draftRestored = Promise.resolve();
    const draftService = this.boundDraft;
    if (!draftService) return;
    const { connectionVersion, contextVersion, workspaceId, docId } = this;
    const account$ = this.serverService?.server.account$;
    const accountId = account$?.value?.id;
    // The draft belongs to the note. It does not matter to it that a chat or
    // the editor opens while it is read.
    const isCurrent = () =>
      this.isConnected &&
      this.connectionVersion === connectionVersion &&
      this.contextVersion === contextVersion &&
      this.aiDraftService === draftService &&
      draftService.isCurrent() &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      account$?.value?.id === accountId;
    this.draftRestored = draftService
      .getDraft()
      .then(draft => {
        if (isCurrent()) this.restoreDraftContext(draft);
      })
      .catch(() => {
        if (isCurrent()) console.warn('AI draft could not be restored.');
      });
  }

  /** A delayed open must never carry another message's context to a tab. */
  async captureEmptyChatDraft() {
    await this.updateComplete;
    const restored = this.draftRestored;
    await restored;
    const input = this.querySelector('ai-chat-input');
    const empty = await input?.captureEmptyComposer();
    return () => {
      const draft = this.chatContextValue;
      return (
        this.isConnected &&
        this.draftRestored === restored &&
        this.querySelector('ai-chat-input') === input &&
        empty?.() === true &&
        !draft.quote &&
        !draft.markdown &&
        !draft.images.length &&
        !draft.snapshot &&
        !draft.combinedElementsMarkdown &&
        !draft.html &&
        !draft.attachments?.length &&
        !draft.docs?.length
      );
    };
  }

  /** Adds what a request brings to what the user has quoted already. */
  private async addToDraft(
    { host, context }: AIChatParams,
    isCurrent: () => boolean
  ) {
    const added = context?.markdown;
    if (!added) return;
    await this.updateComplete;
    await this.draftRestored;
    if (!isCurrent() || !this.isConnected || this.host !== host) return;
    const { quote, markdown } = this.chatContextValue;
    // Asking twice adds it once.
    if (markdown.includes(added)) return;
    const join = (before: string) => (before ? `${before}\n\n${added}` : added);
    this.updateContext({
      quote: join(quote),
      markdown: join(markdown || quote),
    });
  }

  public openPreviewPanel(content?: TemplateResult<1>) {
    this.showPreviewPanel = true;
    if (content) this.previewPanelContent = content;
    AIAppEvents.previewPanelOpenChange.next(this);
  }

  public closePreviewPanel(destroyContent: boolean = false) {
    this.showPreviewPanel = false;
    if (destroyContent) this.previewPanelContent = null;
    AIAppEvents.previewPanelOpenChange.next(this);
  }

  public get isPreviewPanelOpen() {
    return this.showPreviewPanel;
  }

  override connectedCallback() {
    this.connectionVersion++;
    super.connectedCallback();
    this._disposables.add(mountConversationSurface(this));

    this._initializeScrollListeners();

    this.restoreDraftOwnership();

    // revalidate subscription to get the latest status
    this.subscriptionService.subscription.revalidate();

    this._disposables.add(
      AIAppEvents.requestOpenWithChat.subscribe(
        (params: AIChatParams | null) => {
          if (!params) {
            return;
          }
          const request = AIAppEvents.requestOpenWithChat.capture(params);
          if (!request) return;
          if (params.addToDraft) {
            this.addToDraft(params, request.isCurrent).catch(() => {
              console.warn('AI chat request could not be prepared.');
            });
          } else if (this.host === params.host) {
            if (params.context) {
              this.updateContext(params.context);
            } else {
              this.contextVersion++;
              const isCurrent = this.captureContext();
              extractSelectedContent(params.host, request.signal)
                .then(context => {
                  if (!context || !isCurrent() || !request.isCurrent()) return;
                  this.updateContext(context);
                })
                .catch(() => {
                  if (isCurrent() && request.isCurrent())
                    console.warn('AI chat selection could not be prepared.');
                });
            }
          }
        }
      )
    );
  }

  override disconnectedCallback() {
    this.connectionVersion++;
    this.boundDraft = undefined;
    this.chatContextValue = this.contextOwnership.reset(
      createChatContextValue()
    );
    this.scrollTarget?.removeEventListener('scrollend', this.onScrollEnd);
    this.scrollTarget = undefined;
    super.disconnectedCallback();
  }

  override render() {
    const left = html` <ai-chat-messages
        class=${classMap({
          'ai-chat-messages': true,
          'independent-mode': !!this.independentMode,
          'no-message': this.messages.length === 0,
        })}
        ${ref(this.chatMessagesRef)}
        .host=${this.host}
        .workspaceId=${this.workspaceId}
        .docId=${this.docId}
        .session=${this.session}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .chatContextValue=${this.chatContextValue}
        .updateContext=${this.updateContext}
        .isHistoryLoading=${this.isHistoryLoading}
        .extensions=${this.extensions}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .affineThemeService=${this.affineThemeService}
        .notificationService=${this.notificationService}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .reasoningConfig=${this.reasoningConfig}
        .width=${this.width}
        .independentMode=${this.independentMode}
        .messages=${this.messages}
        .docDisplayService=${this.docDisplayConfig}
        .peekViewService=${this.peekViewService}
        .onOpenDoc=${this.onOpenDoc}
      ></ai-chat-messages>
      <ai-chat-composer
        style=${styleMap({
          [this.onboardingOffsetY > 0 ? 'paddingTop' : 'paddingBottom']:
            `${this.messages.length === 0 ? Math.abs(this.onboardingOffsetY) * 2 : 0}px`,
        })}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .independentMode=${this.independentMode}
        .host=${this.host}
        .workspaceId=${this.workspaceId}
        .docId=${this.docId}
        .session=${this.session}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .chatContextValue=${this.chatContextValue}
        .updateContext=${this.updateContext}
        .reasoningConfig=${this.reasoningConfig}
        .updateImages=${this.updateImages}
        .captureSendContext=${this.captureSendContext}
        .docDisplayConfig=${this.docDisplayConfig}
        .searchMenuConfig=${this.searchMenuConfig}
        .serverService=${this.serverService}
        .affineWorkspaceDialogService=${this.affineWorkspaceDialogService}
        .notificationService=${this.notificationService}
        .aiDraftService=${this.aiDraftService}
        .onDraftRestored=${this.restoreDraftContext}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .aiModelService=${this.aiModelService}
        .subscriptionService=${this.subscriptionService}
        .onAISubscribe=${this.onAISubscribe}
        .trackOptions=${{
          where: 'chat-panel',
          control: 'chat-send',
        }}
      ></ai-chat-composer>`;

    const right = this.previewPanelContent;

    return html`<chat-panel-split-view
      .left=${html`<div class="chat-panel-main">${left}</div>`}
      .right=${right}
      .open=${this.showPreviewPanel}
    >
    </chat-panel-split-view>`;
  }
}
