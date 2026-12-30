import type {
  AIDraft,
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import { withDraftAbort } from '@affine/core/modules/ai-button/services/ai-draft-async';
import {
  copyDraftContext,
  emptyDraftContext,
} from '@affine/core/modules/ai-button/services/ai-draft-context';
import { summarizeDraftSources } from '@affine/core/modules/ai-button/services/ai-draft-recovery';
import { AIDraftConflictError } from '@affine/core/modules/ai-button/services/ai-draft-storage';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { FeatureFlagService } from '@affine/core/modules/feature-flag';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { I18n } from '@affine/i18n';
import track, { type EventArgs } from '@affine/track';
import { getPluginAI } from '@affine-ext/host/ai';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/combine';
import { dropTargetForElements } from '@atlaskit/pragmatic-drag-and-drop/element/adapter';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { unsafeCSSVar, unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { downloadBlob } from '@blocksuite/affine/shared/utils';
import type { EditorHost } from '@blocksuite/affine/std';
import { ShadowlessElement } from '@blocksuite/affine/std';
import type { NotificationService } from '@blocksuite/affine-shared/services';
import {
  ArrowDownSmallIcon,
  ArrowUpBigIcon,
  ArrowUpSmallIcon,
  CloseIcon,
  PluginIcon,
} from '@blocksuite/icons/lit';
import { css, html, nothing, type PropertyValues } from 'lit';
import { property, query, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';
import { styleMap } from 'lit/directives/style-map.js';

import { ChatAbortIcon } from '../../_common/icons';
import { AIAppEvents, type AIChatParams } from '../../provider';
import type { AIChatEventScope } from '../../provider/chat-request-channel';
import {
  type AIChatTargetScope,
  bindChatRequestScope,
  refreshChatRequestTargets,
} from '../../provider/chat-request-target';
import { AIProviderFailedError } from '../../provider/error';
import type {
  AIChatRetrySource,
  AIChatRuntime,
  AIChatSendOptions,
  AIChatSnapshot,
  AIChatSourcePlan,
} from '../../runtime/chat';
import { reportResponse } from '../../utils/action-reporter';
import { readBlobAsURL } from '../../utils/image';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import { addFilesToChat } from '../ai-chat-chips/attachment-utils';
import type { ChatChip, DocDisplayConfig } from '../ai-chat-chips/type';
import type { ComposerSources } from '../ai-chat-composer/composer-sources';
import {
  listSourceNames,
  MessageSources,
  sourceKey,
  sourceName,
  SourcesUnavailableError,
  SourcesUncheckedError,
} from '../ai-chat-composer/message-sources';
import { describeSources } from '../ai-chat-composer/source-descriptions';
import type {
  ChatContextCapture,
  ChatImageChange,
} from '../ai-chat-content/context-ownership';
import {
  pickDraftRecovery,
  reviewDraftRecovery,
} from './draft-recovery-review';
import {
  type PendingBinding,
  PendingRequestsController,
  pendingRequestStyles,
  type PendingSend,
} from './pending-requests';
import type { AIChatInputContext, AIReasoningConfig } from './type';

function getFirstTwoLines(text: string) {
  const lines = text.split('\n');
  return lines.slice(0, 2);
}

export class AIChatInput extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    ${pendingRequestStyles}
    .chat-draft-notice {
      padding: 8px;
      font-size: 13px;
      overflow-wrap: anywhere;
    }
    .chat-draft-notice ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .chat-retry-sources ul {
      max-height: 200px;
      overflow-y: auto;
    }
    .chat-draft-notice button {
      min-height: 44px;
      min-width: 44px;
      font: inherit;
      cursor: pointer;
      margin-inline-end: 8px;
    }
    :host {
      width: 100%;
    }

    [data-theme='dark'] .chat-panel-input {
      box-shadow:
        var(--border-shadow),
        0px 0px 0px 0px rgba(28, 158, 228, 0),
        0px 0px 0px 2px transparent;
    }
    [data-theme='light'] .chat-panel-input,
    .chat-panel-input {
      box-shadow:
        var(--border-shadow),
        0px 0px 0px 3px transparent,
        0px 2px 3px rgba(0, 0, 0, 0.05);
    }
    .chat-panel-input[data-if-focused='true'] {
      box-shadow:
        var(--border-shadow),
        0px 0px 0px 3px transparent,
        0px 4px 6px rgba(0, 0, 0, 0.05);
    }
    [data-theme='dark'] .chat-panel-input[data-if-focused='true'] {
      box-shadow:
        var(--border-shadow),
        0px 0px 0px 3px rgba(28, 158, 228, 0.3),
        0px 2px 3px rgba(0, 0, 0, 0.05);
    }

    .chat-panel-input {
      --input-border-width: 0.5px;
      --input-border-color: var(--affine-v2-layer-insideBorder-border);
      --border-shadow: 0px 0px 0px var(--input-border-width)
        var(--input-border-color);
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 4px;
      position: relative;
      border-radius: 12px;
      padding: 8px 6px 6px 8px;
      min-height: 94px;
      box-sizing: border-box;
      transition: box-shadow 0.23s ease;
      background-color: var(--affine-v2-input-background);

      &[data-independent-mode='true'] {
        padding: 12px;
        border-radius: 16px;
      }

      .chat-selection-quote {
        padding: 4px 0px 8px 0px;
        padding-inline-start: 15px;
        padding-inline-end: 66px;
        max-height: 56px;
        font-size: 14px;
        font-weight: 400;
        line-height: 22px;
        color: var(--affine-text-secondary-color);
        position: relative;

        div {
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        &[data-expanded='true'] {
          max-height: 172px;
        }
        .chat-quote-body {
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          max-height: min(160px, 24vh);
          overflow: auto;
          overscroll-behavior: contain;
        }
        .chat-quote-close,
        .chat-quote-toggle {
          position: absolute;
          inset-inline-end: 0;
          top: 0;
          cursor: pointer;
          display: flex;
          justify-content: center;
          align-items: center;
          width: 28px;
          height: 28px;
          padding: 0;
          color: inherit;
          border-radius: 4px;
          border: 1px solid var(--affine-border-color);
          background-color: var(--affine-white);
        }
        .chat-quote-toggle {
          inset-inline-end: 32px;
        }
        @media (pointer: coarse) {
          padding-inline-end: 98px;
          min-height: 44px;
          .chat-quote-close,
          .chat-quote-toggle {
            width: 44px;
            height: 44px;
          }
          .chat-quote-toggle {
            inset-inline-end: 48px;
          }
        }
      }

      .chat-selection-quote::after {
        content: '';
        width: 2px;
        height: calc(100% - 10px);
        margin-top: 5px;
        position: absolute;
        inset-inline-start: 0;
        top: 0;
        background: var(--affine-quote-color);
        border-radius: 18px;
      }
    }

    .chat-panel-input-actions {
      display: flex;
      gap: 8px;
      align-items: center;

      .chat-input-icon {
        cursor: pointer;
        padding: 2px;
        display: flex;
        justify-content: center;
        align-items: center;
        border-radius: 4px;

        svg {
          width: 20px;
          height: 20px;
          color: ${unsafeCSSVarV2('icon/primary')};
        }

        .chat-input-icon-label {
          font-size: 14px;
          line-height: 22px;
          font-weight: 500;
          color: ${unsafeCSSVarV2('icon/primary')};
          margin: 0 4px 0 4px;
        }
      }

      .chat-input-icon:nth-child(2) {
        margin-left: auto;
      }

      button.chat-extension-picker.chat-input-icon {
        background: transparent;
        border: 0;
        margin: 0;
        flex-shrink: 0;
        min-width: 28px;
        min-height: 28px;
      }
      button.chat-extension-picker:focus-visible {
        outline: 2px solid currentColor;
        outline-offset: 2px;
      }
      @media (pointer: coarse) {
        button.chat-extension-picker.chat-input-icon {
          min-width: 44px;
          min-height: 44px;
        }
      }

      .chat-input-icon:hover {
        background-color: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
      }

      .chat-input-icon[data-active='true'] {
        background-color: #1e96eb14;

        svg {
          color: ${unsafeCSSVarV2('icon/activated')};
        }

        .chat-input-icon-label {
          color: ${unsafeCSSVarV2('icon/activated')};
        }
      }

      .chat-input-icon[aria-disabled='true'] {
        cursor: not-allowed;

        svg {
          color: ${unsafeCSSVarV2('icon/secondary')} !important;
        }
      }

      .chat-input-icon[aria-disabled='true']:hover {
        background-color: transparent;
      }
    }

    .chat-panel-input {
      textarea {
        width: 100%;
        padding: 0;
        margin: 0;
        border: none;
        line-height: 22px;
        font-size: var(--affine-font-sm);
        font-weight: 400;
        font-family: var(--affine-font-family);
        color: var(--affine-text-primary-color);
        box-sizing: border-box;
        resize: none;
        overflow-y: scroll;
        background-color: transparent;
      }

      textarea::-webkit-scrollbar {
        -webkit-appearance: none;
        width: 4px;
        display: block;
      }

      textarea::-webkit-scrollbar:horizontal {
        height: 8px;
      }

      textarea::-webkit-scrollbar-thumb {
        border-radius: 2px;
        background-color: transparent;
      }

      textarea:hover::-webkit-scrollbar-thumb {
        border-radius: 16px;
        background-color: ${unsafeCSSVar('black30')};
      }

      textarea::placeholder {
        font-size: 14px;
        font-weight: 400;
        font-family: var(--affine-font-family);
        color: var(--affine-v2-text-placeholder);
      }

      textarea:focus {
        outline: none;
      }
    }

    .chat-panel-input[data-if-focused='true'] {
      --input-border-width: 1px;
      --input-border-color: var(--affine-v2-layer-insideBorder-primaryBorder);
      user-select: none;
    }

    .chat-panel-input[data-drag-over='true'] {
      --input-border-width: 1px;
      --input-border-color: var(--affine-v2-layer-insideBorder-primaryBorder);
      background-color: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
    }

    .chat-panel-input-drop-overlay {
      position: absolute;
      inset: 0;
      pointer-events: none;
      border-radius: inherit;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 13px;
      font-weight: 500;
      color: ${unsafeCSSVarV2('icon/activated')};
      background-color: color-mix(
        in srgb,
        var(--affine-v2-layer-background-primary) 92%,
        transparent
      );
      z-index: 1;
    }

    .chat-panel-send {
      display: flex;
      justify-content: center;
      align-items: center;
      width: 28px;
      height: 28px;
      flex-shrink: 0;
      border-radius: 50%;
      font-size: 20px;
      background: var(--affine-v2-icon-activated);
      color: var(--affine-v2-layer-pureWhite);
      border: none;
      padding: 0;
      cursor: pointer;
    }
    .chat-panel-send[aria-disabled='true'] {
      cursor: not-allowed;
      background: var(--affine-v2-button-disable);
    }
    .chat-panel-stop {
      cursor: pointer;
      width: 28px;
      height: 28px;
      flex-shrink: 0;
      display: flex;
      justify-content: center;
      align-items: center;
      border-radius: 50%;
      font-size: 24px;
      color: var(--affine-v2-icon-activated);
      border: none;
      padding: 0;
      background: transparent;
    }
    .chat-input-footer-spacer {
      flex: 1;
    }
  `;

  @property({ attribute: false })
  accessor independentMode: boolean | undefined;

  @property({ attribute: false })
  accessor host: EditorHost | null | undefined;

  @property({ attribute: false })
  accessor workspaceId!: string;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor runtime: AIChatRuntime | null | undefined;

  @property({ attribute: false })
  accessor runtimeSnapshot: AIChatSnapshot | null | undefined;

  @property({ attribute: false })
  accessor isContextCurrent: (() => boolean) | undefined;

  @property({ attribute: false })
  accessor contextSignal: AbortSignal | undefined;

  @query('image-preview-grid')
  accessor imagePreviewGrid: HTMLDivElement | null = null;

  @query('textarea')
  accessor textarea!: HTMLTextAreaElement;

  @state()
  accessor isInputEmpty = true;

  @state()
  accessor focused = false;

  @state()
  accessor isDragOver = false;

  @query('.chat-panel-input')
  accessor chatPanelInput!: HTMLDivElement;

  @state()
  private accessor isPreparing = false;

  /** What the last check of the selected sources is doing or has found. */
  @state()
  private accessor sourceCheckStatus:
    | 'sending'
    | 'checking'
    | 'unavailable'
    | 'available'
    | undefined;

  private lastRecheck = 0;

  @state()
  private accessor expandedQuote = false;

  private _inputVersion = 0;
  private restoredInput?: { raw: string; display: string; version: number };

  private restoreInput(value: string) {
    this.textarea.value = value;
    this.isInputEmpty = !value.trim();
    this.restoredInput = {
      raw: value,
      display: this.textarea.value,
      version: this._inputVersion,
    };
  }

  private get exportInput() {
    const saved = this.restoredInput;
    return saved &&
      saved.version === this._inputVersion &&
      saved.display === this.textarea.value
      ? saved.raw
      : this.textarea.value;
  }
  private connectionVersion = 0;
  private boundDraft: AIDraft | undefined;
  private draftRestored: Promise<void> = Promise.resolve();
  private pendingRestoredInputId?: string;
  private readonly pendingRequests = new PendingRequestsController(this, () =>
    this.getPendingBinding()
  );
  private readonly deferredChatRequests = new Map<
    AbortController,
    () => boolean
  >();

  @state()
  private accessor draftActionPending = false;
  private draftAction?: {
    controller: AbortController;
    isCurrent: () => boolean;
  };

  private cancelDraftAction() {
    const action = this.draftAction;
    if (!action) return;
    this.draftAction = undefined;
    this.draftActionPending = false;
    action.controller.abort();
  }

  private preparation?: {
    controller: AbortController;
    runtime: AIChatRuntime;
    host: EditorHost | null | undefined;
    workspaceId: string;
    docId: string | undefined;
    unsubscribe: () => void;
  };

  private cancelPreparation() {
    const preparation = this.preparation;
    if (!preparation) return;
    this.preparation = undefined;
    this.isPreparing = false;
    this.sourceCheckStatus = undefined;
    preparation.unsubscribe();
    preparation.controller.abort();
  }

  private _dragEnterCounter = 0;

  private _internalDropCleanup: (() => void) | null = null;

  @property({ attribute: false })
  accessor chatContextValue!: AIChatInputContext;

  @property({ attribute: false })
  accessor chips: ChatChip[] = [];

  @property({ attribute: false })
  accessor sources: ComposerSources | undefined;

  @property({ attribute: false })
  accessor updateContext!: (context: Partial<AIChatInputContext>) => void;

  @property({ attribute: false })
  accessor updateImages!: (change: ChatImageChange) => void;

  @property({ attribute: false })
  accessor captureSendContext!: () => ChatContextCapture | undefined;

  @property({ attribute: false })
  accessor addImages!: (images: File[]) => void;

  @property({ attribute: false })
  accessor addChip!: (chip: ChatChip, silent?: boolean) => Promise<void>;

  @property({ attribute: false })
  accessor reasoningConfig!: AIReasoningConfig;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor serverService!: ServerService;

  @property({ attribute: false })
  accessor aiDraftService: AIDraft | undefined;

  @property({ attribute: false })
  accessor onDraftRestored:
    | ((draft: Awaited<ReturnType<AIDraft['getDraft']>>) => void)
    | undefined;

  @property({ attribute: false })
  accessor aiToolsConfigService!: AIToolsConfigService;

  @property({ attribute: false })
  accessor aiModelService!: AIModelService;

  @property({ attribute: false })
  accessor affineFeatureFlagService!: FeatureFlagService;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor subscriptionService!: SubscriptionService;

  @property({ attribute: false })
  accessor onAISubscribe!: () => Promise<void>;

  @property({ attribute: false })
  accessor isRootSession: boolean = true;

  @property({ attribute: false })
  accessor onChatSuccess: (() => void | Promise<void>) | undefined;

  @property({ attribute: false })
  accessor trackOptions: BlockSuitePresets.TrackerOptions | undefined;

  @property({ attribute: 'data-testid', reflect: true })
  accessor testId = 'chat-panel-input-container';

  @property({ attribute: false })
  accessor portalContainer: HTMLElement | null = null;

  private get _isReasoningActive() {
    return !!this.reasoningConfig.enabled.value;
  }

  override connectedCallback() {
    this.connectionVersion++;
    super.connectedCallback();
    this.requestUpdate();

    this._disposables.add(getPluginAI().subscribe(() => this.requestUpdate()));
    this._disposables.add(
      bindChatRequestScope(
        () => this.host,
        () => this.captureRequestTarget()
      )
    );
    this._disposables.add(
      AIAppEvents.requestSendWithChat.subscribe(params => {
        if (params) this.receiveChatRequest(params, true);
      })
    );

    this._disposables.add(
      AIAppEvents.requestOpenWithChat.subscribe(params => {
        if (params) this.receiveChatRequest(params, false);
      })
    );

    this.updateComplete
      .then(() => {
        if (this.isConnected && !this._internalDropCleanup) {
          this._setupInternalDropTarget();
        }
      })
      .catch(console.error);

    window.addEventListener('dragleave', this._handleWindowDragLeave);
    window.addEventListener('drop', this._resetDragState);
    window.addEventListener('dragend', this._resetDragState);
  }

  private captureRequestTarget(): AIChatTargetScope {
    const {
      runtime,
      host,
      workspaceId,
      docId,
      connectionVersion,
      serverService,
      aiDraftService: draft,
      contextSignal,
      isContextCurrent,
      chatContextValue,
      _inputVersion,
    } = this;
    const server = serverService?.server;
    const accountId = server?.account$.value?.id;
    const captured = runtime?.captureRequest();
    const captureContext = this.captureSendContext;
    const context = captureContext?.();
    const controller = new AbortController();
    const cleanups: (() => void)[] = [];
    const dispose = () => controller.abort();
    const isCurrent = () =>
      !controller.signal.aborted &&
      this.isConnected &&
      this.connectionVersion === connectionVersion &&
      this.host === host &&
      this.runtime === runtime &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.aiDraftService === draft &&
      (!draft || draft.isCurrent()) &&
      this.serverService === serverService &&
      serverService?.server === server &&
      server?.account$.value?.id === accountId &&
      this.contextSignal === contextSignal &&
      (!isContextCurrent || isContextCurrent()) &&
      (typeof captureContext === 'function'
        ? !!context?.isUnchanged()
        : this.chatContextValue === chatContextValue) &&
      this._inputVersion === _inputVersion &&
      (!captured || captured());
    const invalidate = () => {
      if (!isCurrent()) dispose();
    };
    const retain = (cleanup: () => void) => {
      if (controller.signal.aborted) cleanup();
      else cleanups.push(cleanup);
    };
    controller.signal.addEventListener(
      'abort',
      () => {
        for (const cleanup of cleanups.splice(0)) cleanup();
        this.deferredChatRequests.delete(controller);
      },
      { once: true }
    );
    this.deferredChatRequests.set(controller, isCurrent);
    if (runtime) retain(runtime.subscribe(invalidate));
    const subscription = server?.account$.subscribe(invalidate);
    if (subscription) retain(() => subscription.unsubscribe());
    for (const signal of [draft?.signal, contextSignal]) {
      if (!signal) continue;
      signal.addEventListener('abort', dispose, { once: true });
      retain(() => signal.removeEventListener('abort', dispose));
      if (signal.aborted) dispose();
    }
    invalidate();
    return { signal: controller.signal, isCurrent, dispose };
  }

  /** Recheck after the asynchronous draft restore and again on dispatch. */
  async captureEmptyComposer() {
    await this.updateComplete;
    const restored = this.draftRestored;
    await restored;
    const draft = this.aiDraftService;
    return () =>
      this.isConnected &&
      this.draftRestored === restored &&
      this.aiDraftService === draft &&
      (!draft ||
        (draft.isCurrent() && draft.ready.value && !draft.issue.value)) &&
      this.acceptsContribution &&
      !this.pendingRestoredInputId &&
      this.isInputEmpty &&
      !this.exportInput &&
      (!this.sources ||
        (!this.sources.blocked && this.sources.capture()?.length === 0));
  }

  private get acceptsContribution() {
    const status = this.runtimeSnapshot?.status ?? this.chatContextValue.status;
    return (
      !!this.affineFeatureFlagService?.flags.enable_ai?.value &&
      !this.aiDraftService?.issue.value &&
      !this.draftActionPending &&
      !this.isPreparing &&
      status !== 'loading' &&
      status !== 'transmitting' &&
      this.sourceCheckStatus !== 'sending'
    );
  }

  private readonly openExtensions = async (event: MouseEvent) => {
    const bridge = getPluginAI();
    if (
      !event.isTrusted ||
      !this.acceptsContribution ||
      !bridge.openInterface ||
      !bridge.hasInterface?.(this.workspaceId)
    )
      return;
    const scope = this.captureRequestTarget();
    const isCurrent = () => scope.isCurrent() && this.acceptsContribution;
    try {
      await withDraftAbort(this.draftRestored, scope.signal);
      if (!isCurrent()) return;
      await bridge.openInterface({
        workspaceId: this.workspaceId,
        docId: this.independentMode ? undefined : this.docId,
        signal: scope.signal,
        isCurrent,
        append: (kind, text) => {
          if (!isCurrent()) return false;
          return this.appendContribution(kind, text);
        },
      });
    } catch {
      if (!scope.signal.aborted)
        this.notificationService.toast(
          I18n['com.affine.plugins.ai-interface.unavailable']()
        );
    } finally {
      scope.dispose();
    }
  };

  /** Draft-only. Keep existing text, selected sources and native send policy. */
  private appendContribution(kind: 'context' | 'action', text: string) {
    const join = (before: string) => (before ? before + '\n\n' + text : text);
    if (kind === 'context') {
      const { quote = '', markdown = '' } = this.chatContextValue;
      const next = { quote: join(quote), markdown: join(markdown || quote) };
      if (next.quote.length > 32768 || next.markdown.length > 32768)
        return false;
      this.updateContext(next);
    } else {
      const next = join(this.exportInput);
      if (next.length > 8000) return false;
      this._inputVersion++;
      this.restoreInput(next);
      this.fitDraft();
      this.aiDraftService?.setDraft({ input: next }).catch(() => {
        console.warn('AI draft could not be saved.');
      });
    }
    return true;
  }

  private receiveChatRequest(params: AIChatParams, send: boolean) {
    const { host, input } = params;
    if (this.host !== host) return;
    if (send) {
      // It only opens the chat. The controller finds and sends the question.
      if (this.getPendingBinding())
        AIAppEvents.requestSendWithChat.consume(params);
      return;
    }
    const channel = AIAppEvents.requestOpenWithChat;
    const scope = channel.capture(params);
    if (!scope) return;
    const {
      runtime,
      workspaceId,
      docId,
      connectionVersion,
      serverService,
      aiDraftService: draft,
    } = this;
    const server = serverService?.server;
    const accountId = server?.account$.value?.id;
    let captured = this.hasUpdated ? runtime?.captureRequest() : undefined;
    const inputVersion =
      this._inputVersion + (this.boundDraft !== draft ? 1 : 0);
    const isCurrent = () =>
      scope.isCurrent() &&
      this.isConnected &&
      this.connectionVersion === connectionVersion &&
      this.host === host &&
      this.runtime === runtime &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.aiDraftService === draft &&
      (!draft || draft.isCurrent()) &&
      this.serverService === serverService &&
      serverService?.server === server &&
      server?.account$.value?.id === accountId &&
      (!captured || captured());
    if (!channel.consume(params) || !isCurrent()) return;
    if (input === undefined) {
      channel.acknowledge(scope);
      return;
    }
    this.deferChatRequest(scope, isCurrent, async signal => {
      captured ??= runtime?.captureRequest();
      if (input) await withDraftAbort(this.draftRestored, signal);
      if (!isCurrent()) return;
      if (input || this._inputVersion === inputVersion) {
        const typed = this.exportInput;
        const next =
          input && typed.trim() && typed.trim() !== input.trim()
            ? `${typed}\n\n${input}`
            : input;
        this._inputVersion++;
        this.cancelDraftAction();
        this.restoreInput(next);
        // Until it is saved, whoever asked keeps the question.
        await draft?.setDraft({ input: next });
        channel.acknowledge(scope);
      }
    });
  }

  private getPendingBinding(): PendingBinding | undefined {
    const {
      aiDraftService: draft,
      runtime,
      host,
      workspaceId,
      docId,
      connectionVersion,
    } = this;
    if (!draft?.pending || !draft.isCurrent()) return;
    const isCurrent = () =>
      this.isConnected &&
      this.aiDraftService === draft &&
      draft.isCurrent() &&
      this.runtime === runtime &&
      this.host === host &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.connectionVersion === connectionVersion &&
      (!this.isContextCurrent || this.isContextCurrent());
    if (!runtime || !isCurrent()) return;
    const open = (sessionId: string) => {
      runtime.dispatch({ type: 'openSession', sessionId }).catch(() => {
        console.warn('AI chat session could not be opened.');
      });
    };
    return {
      inbox: draft.pending,
      scope: runtime,
      host,
      isCurrent,
      canSend: () => {
        const { readiness, uiPolicy } = runtime.getSnapshot();
        return (
          readiness === 'ready' &&
          uiPolicy.canSend &&
          !this.isPreparing &&
          !this.draftActionPending
        );
      },
      isAnswering: () => !runtime.getSnapshot().uiPolicy.canSend,
      open,
      leave: async sessionId => {
        if (runtime.getSnapshot().activeSessionId === sessionId)
          await runtime.dispatch({ type: 'closeTab', tabId: sessionId });
      },
      confirmDelete: () =>
        this.notificationService.confirm({
          title: I18n['com.affine.ai.chat-panel.pending-discard-title'](),
          message: I18n['com.affine.ai.chat-panel.pending-discard-message'](),
          confirmText: I18n['com.affine.ai.chat-panel.pending-discard'](),
          cancelText: I18n['com.affine.ai.chat-panel.draft-cancel'](),
        }),
      focus: () => this.textarea.focus(),
      withdraw: (message, signal) => runtime.withdrawMessage(message, signal),
      getAnswer: (message, signal) => runtime.getAnswer(message, signal),
      onArrived: (sessionId, input) => {
        const { activeSessionId, messages, uiPolicy } = runtime.getSnapshot();
        const isMissing =
          activeSessionId === sessionId &&
          uiPolicy.canSend &&
          !messages.some(({ content }) => content === input);
        if (isMissing) open(sessionId);
      },
      send: request => this.send(request.payload.input, undefined, request),
    };
  }

  private deferChatRequest(
    scope: AIChatEventScope,
    isCurrent: () => boolean,
    run: (signal: AbortSignal) => Promise<void>
  ) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const draftSignal = this.aiDraftService?.signal;
    const unwatch = this.runtime?.subscribe(() => {
      if (!isCurrent()) controller.abort();
    });
    const timer = setTimeout(() => {
      (async () => {
        await withDraftAbort(this.updateComplete, controller.signal);
        if (isCurrent()) await run(controller.signal);
      })()
        .catch(() => {
          if (!controller.signal.aborted && isCurrent()) {
            console.warn('AI chat request could not be prepared.');
          }
        })
        .finally(abort);
    }, 0);
    controller.signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        unwatch?.();
        scope.signal.removeEventListener('abort', abort);
        draftSignal?.removeEventListener('abort', abort);
        this.deferredChatRequests.delete(controller);
      },
      { once: true }
    );
    this.deferredChatRequests.set(controller, isCurrent);
    scope.signal.addEventListener('abort', abort, { once: true });
    draftSignal?.addEventListener('abort', abort, { once: true });
    if (!isCurrent()) controller.abort();
  }

  protected override updated(changedProperties: PropertyValues<this>) {
    const preparation = this.preparation;
    if (
      preparation &&
      (preparation.runtime !== this.runtime ||
        preparation.host !== this.host ||
        preparation.workspaceId !== this.workspaceId ||
        preparation.docId !== this.docId)
    )
      this.cancelPreparation();
    if (changedProperties.has('workspaceId')) {
      this.aiModelService.setScope(this.workspaceId, 'Chat With AFFiNE AI');
    }
    if (
      changedProperties.has('runtimeSnapshot') ||
      changedProperties.has('runtime') ||
      changedProperties.has('aiDraftService')
    ) {
      this.applyRestoredInput();
    }
  }

  protected override willUpdate(changedProperties: PropertyValues<this>) {
    if (changedProperties.has('sources') && !this.isPreparing)
      this.sourceCheckStatus = undefined;
    refreshChatRequestTargets();
    for (const [controller, isCurrent] of this.deferredChatRequests) {
      if (!isCurrent()) controller.abort();
    }
    if (this.draftAction && !this.draftAction.isCurrent())
      this.cancelDraftAction();
    if (this.hasUpdated) this.restoreDraftOwnership();
  }

  protected override firstUpdated() {
    this.restoreDraftOwnership();
    this.applyRestoredInput();
  }

  private applyRestoredInput() {
    const restored = this.runtimeSnapshot?.restoredInput;
    const runtime = this.runtime;
    if (!restored || !runtime || !this.isConnected) return;
    if (restored.docId && this.docId && restored.docId !== this.docId) return;
    if (this.pendingRestoredInputId === restored.id) return;
    this.pendingRestoredInputId = restored.id;
    const {
      connectionVersion,
      workspaceId,
      docId,
      aiDraftService: draft,
    } = this;
    this.draftRestored
      .then(async () => {
        if (
          !this.isConnected ||
          this.connectionVersion !== connectionVersion ||
          this.runtime !== runtime ||
          this.workspaceId !== workspaceId ||
          this.docId !== docId ||
          this.aiDraftService !== draft ||
          (draft && !draft.isCurrent())
        ) {
          if (this.pendingRestoredInputId === restored.id) {
            this.pendingRestoredInputId = undefined;
          }
          return;
        }
        if (!runtime.consumeRestoredInput(restored.id)) return;
        const typed = this.exportInput;
        const next =
          typed.trim() && typed.trim() !== restored.text.trim()
            ? `${typed}\n\n${restored.text}`
            : restored.text;
        this._inputVersion++;
        this.cancelDraftAction();
        this.restoreInput(next);
        await draft?.setDraft({ input: next }).catch(() => {
          console.warn('AI draft could not be saved.');
        });
      })
      .catch(() => {
        if (this.pendingRestoredInputId === restored.id) {
          this.pendingRestoredInputId = undefined;
        }
      });
  }

  private restoreDraftOwnership() {
    if (!this.isConnected) return;
    const draftService = this.aiDraftService;
    if (this.boundDraft === draftService) return;
    this.boundDraft = draftService;
    this._inputVersion++;
    this.textarea.value = '';
    this.restoredInput = undefined;
    this.isInputEmpty = true;
    this.cancelDraftAction();
    this.draftActionPending = false;
    this.draftRestored = Promise.resolve();
    if (draftService) {
      const { connectionVersion, _inputVersion, workspaceId, docId } = this;
      const account$ = this.serverService?.server.account$;
      const accountId = account$?.value?.id;
      // The draft belongs to the note. It does not matter to it that a chat or
      // the editor opens while it is read.
      const isCurrent = () =>
        this.isConnected &&
        this.connectionVersion === connectionVersion &&
        this._inputVersion === _inputVersion &&
        this.aiDraftService === draftService &&
        draftService.isCurrent() &&
        this.workspaceId === workspaceId &&
        this.docId === docId &&
        account$?.value?.id === accountId;
      this.draftRestored = draftService
        .getDraft()
        .then(draft => {
          if (!isCurrent()) return;
          this.restoreInput(draft.input);
        })
        .catch(() => {
          if (isCurrent()) console.warn('AI draft could not be restored.');
        });
    }
  }

  override disconnectedCallback(): void {
    this.connectionVersion++;
    this.cancelDraftAction();
    for (const controller of this.deferredChatRequests.keys())
      controller.abort();
    this.boundDraft = undefined;
    this.pendingRestoredInputId = undefined;
    if (this.textarea) this.textarea.value = '';
    this.restoredInput = undefined;
    this.cancelPreparation();
    super.disconnectedCallback();
    this._internalDropCleanup?.();
    this._internalDropCleanup = null;
    window.removeEventListener('dragleave', this._handleWindowDragLeave);
    window.removeEventListener('drop', this._resetDragState);
    window.removeEventListener('dragend', this._resetDragState);
  }

  private _trackDragDrop(method: EventArgs['addEmbeddingDoc']['method']) {
    const page = this.independentMode
      ? track.$.intelligence
      : track.$.chatPanel;
    page.chatPanelInput.addEmbeddingDoc({
      control: 'dragDrop',
      method,
    });
  }

  private _setupInternalDropTarget() {
    const el = this.chatPanelInput;
    if (!el) return;
    const dropTargetCleanup = dropTargetForElements({
      element: el,
      canDrop: ({ source }) => {
        const entity = (source.data as { entity?: { type?: string } }).entity;
        return entity?.type === 'doc';
      },
      onDragEnter: () => {
        this.isDragOver = true;
      },
      onDragLeave: () => {
        this.isDragOver = false;
      },
      onDrop: ({ source }) => {
        this.isDragOver = false;
        const entity = (
          source.data as { entity?: { type?: string; id?: string } }
        ).entity;
        if (entity?.type === 'doc' && entity.id) {
          this.addChip({
            docId: entity.id,
            state: 'finished',
          }).catch(console.error);
          this._trackDragDrop('doc');
        }
      },
    });
    this._internalDropCleanup = combine(dropTargetCleanup);
  }

  protected override render() {
    const { images } = this.chatContextValue;
    const status = this.runtimeSnapshot?.status ?? this.chatContextValue.status;
    const hasImages = images.length > 0;
    const maxHeight =
      (hasImages ? 272 + 2 : 200 + 2) +
      (this.expandedQuote && this.chatContextValue.quote ? 116 : 0);

    const draft = this.aiDraftService;
    const issue = draft?.issue.value;
    const unsaved = issue === 'storage' ? draft?.unsaved.value : undefined;
    const canStop =
      status === 'transmitting' ||
      status === 'loading' ||
      this.sourceCheckStatus === 'sending';
    return html` ${this.pendingRequests.render()}
      ${
        issue
          ? html`<div class="chat-draft-notice" role="alert">
              <p>
                ${issue === 'missing' ? I18n['com.affine.ai.chat-panel.draft-missing']() : issue === 'conflict' ? I18n['com.affine.ai.chat-panel.draft-conflict']() : unsaved === 'sources' ? I18n['com.affine.ai.chat-panel.draft-sources-unsaved']() : I18n['com.affine.ai.chat-panel.draft-failed']()}
              </p>
              ${unsaved ? html`<button type="button" ?disabled=${this.draftActionPending} @click=${() => this.handleDraftAction('save')}>${I18n['com.affine.ai.chat-panel.draft-save-again']()}</button>` : nothing}
              <button
                type="button"
                ?disabled=${this.draftActionPending}
                @click=${() => this.handleDraftAction('reload')}
              >
                ${I18n['com.affine.ai.chat-panel.draft-reload']()}
              </button>
              <button
                type="button"
                ?disabled=${this.draftActionPending}
                @click=${() => this.handleDraftAction('export-current')}
              >
                ${I18n['com.affine.ai.chat-panel.draft-export-current']()}
              </button>
              ${issue === 'missing' ? html`<button type="button" ?disabled=${this.draftActionPending} @click=${() => this.handleDraftAction('remove-missing')}>${I18n['com.affine.ai.chat-panel.draft-remove-missing']()}</button>` : nothing}
            </div>`
          : nothing
      }
      ${this.renderSourceNotice()}
      ${
        draft?.hasLegacyDraft()
          ? html`<div class="chat-draft-notice" role="status">
              <p>${I18n['com.affine.ai.chat-panel.draft-legacy']()}</p>
              <button
                type="button"
                ?disabled=${this.draftActionPending}
                @click=${() => this.handleDraftAction('export')}
              >
                ${I18n['com.affine.ai.chat-panel.draft-export']()}
              </button>
            </div>`
          : nothing
      }
      ${
        this.draftActionPending
          ? html`<div class="chat-draft-notice">
              <span role="status"
                >${I18n['com.affine.ai.chat-panel.draft-recovery-pending']()}</span
              >
              <button type="button" @click=${this.cancelDraftAction}>
                ${I18n['com.affine.ai.chat-panel.draft-recovery-cancel']()}
              </button>
            </div>`
          : nothing
      }
      <div
        class="chat-panel-input"
        data-independent-mode=${this.independentMode}
        data-if-focused=${this.focused}
        data-drag-over=${this.isDragOver}
        style=${styleMap({
          maxHeight: `${maxHeight}px !important`,
        })}
        @pointerdown=${this._handlePointerDown}
        @dragenter=${this._handleDragEnter}
        @dragover=${this._handleDragOver}
        @dragleave=${this._handleDragLeave}
        @drop=${this._handleDrop}
      >
        ${
          this.isDragOver
            ? html`<div class="chat-panel-input-drop-overlay">
                Drop to attach
              </div>`
            : nothing
        }
        ${
          hasImages
            ? html`
                <image-preview-grid
                  .images=${images}
                  .onImageRemove=${(index: number) => this._handleImageRemove(index, images)}
                ></image-preview-grid>
              `
            : nothing
        }
        ${
          this.chatContextValue.quote
            ? html`<div
                class="chat-selection-quote"
                data-testid="chat-selection-quote"
                data-expanded=${this.expandedQuote ? 'true' : 'false'}
              >
                ${
                  this.expandedQuote
                    ? html`<div
                        class="chat-quote-body"
                        tabindex="0"
                        dir="auto"
                        @pointerdown=${(event: PointerEvent) => event.stopPropagation()}
                      >
                        ${this.chatContextValue.quote}
                      </div>`
                    : repeat(
                        getFirstTwoLines(this.chatContextValue.quote),
                        (_, index) => index,
                        line => html`<div dir="auto">${line}</div>`
                      )
                }
                <button
                  type="button"
                  class="chat-quote-toggle"
                  aria-expanded=${this.expandedQuote ? 'true' : 'false'}
                  aria-label=${this.expandedQuote ? I18n['com.affine.ai.chat-panel.collapse-quote']() : I18n['com.affine.ai.chat-panel.expand-quote']()}
                  @pointerdown=${(event: PointerEvent) => event.stopPropagation()}
                  @click=${() => {
                    this.expandedQuote = !this.expandedQuote;
                  }}
                >
                  ${this.expandedQuote ? ArrowUpSmallIcon() : ArrowDownSmallIcon()}
                </button>
                <button
                  type="button"
                  class="chat-quote-close"
                  aria-label=${I18n['com.affine.ai.chat-panel.remove-quote']()}
                  @click=${() => {
                    this.expandedQuote = false;
                    this.updateContext({ quote: '', markdown: '' });
                  }}
                >
                  ${CloseIcon()}
                </button>
              </div>`
            : nothing
        }
        <textarea
          rows="1"
          dir="auto"
          aria-label=${I18n['com.affine.ai.chat-panel.message']()}
          placeholder=${I18n['com.affine.ai.chat-panel.input-placeholder']()}
          @input=${this._handleInput}
          @keydown=${this._handleKeyDown}
          @focus=${() => {
            this.focused = true;
          }}
          @blur=${() => {
            this.focused = false;
          }}
          @paste=${this._handlePaste}
          data-testid="chat-panel-input"
        ></textarea>
        <div class="chat-panel-input-actions">
          <div
            class="chat-input-icon"
            aria-disabled=${!this.searchMenuConfig.addContextAvailable}
          >
            <ai-chat-add-context
              .docId=${this.docId}
              .independentMode=${this.independentMode}
              .addChip=${this.addChip}
              .addImages=${this.addImages}
              .contextSignal=${this.contextSignal}
              .docDisplayConfig=${this.docDisplayConfig}
              .searchMenuConfig=${this.searchMenuConfig}
              .portalContainer=${this.portalContainer}
            ></ai-chat-add-context>
          </div>
          ${
            getPluginAI().hasInterface?.(this.workspaceId) &&
            this.affineFeatureFlagService?.flags.enable_ai?.value
              ? html`<button
                  type="button"
                  class="chat-input-icon chat-extension-picker"
                  aria-label=${I18n['com.affine.plugins.ai-interface.open']()}
                  title=${I18n['com.affine.plugins.ai-interface.open']()}
                  aria-haspopup="dialog"
                  ?disabled=${!this.acceptsContribution}
                  @pointerdown=${(event: PointerEvent) => event.stopPropagation()}
                  @click=${this.openExtensions}
                >
                  ${PluginIcon()}
                </button>`
              : nothing
          }
          <div class="chat-input-footer-spacer"></div>
          <chat-input-preference
            .session=${this.session}
            .extendedThinking=${this._isReasoningActive}
            .onExtendedThinkingChange=${this._toggleReasoning}
            .serverService=${this.serverService}
            .toolsConfigService=${this.aiToolsConfigService}
            .aiModelService=${this.aiModelService}
            .notificationService=${this.notificationService}
            .subscriptionService=${this.subscriptionService}
            .onAISubscribe=${this.onAISubscribe}
            .onDraftFile=${draft ? this.onDraftFile : undefined}
          ></chat-input-preference>
          ${
            canStop
              ? html`<button
                  type="button"
                  class="chat-panel-stop"
                  aria-label=${I18n['com.affine.ai.chat-panel.stop']()}
                  @click=${this._handleAbort}
                  data-testid="chat-panel-stop"
                >
                  ${ChatAbortIcon}
                </button>`
              : html`<button
                  type="button"
                  @click="${this._onTextareaSend}"
                  class="chat-panel-send"
                  aria-label=${I18n['com.affine.ai.chat-panel.send']()}
                  aria-disabled=${this.isSendDisabled}
                  ?disabled=${this.isSendDisabled}
                  data-testid="chat-panel-send"
                >
                  ${ArrowUpBigIcon()}
                </button>`
          }
        </div>
      </div>`;
  }

  private renderSourceNotice() {
    const { sources, sourceCheckStatus: status } = this;
    const kinds = {
      doc: I18n['com.affine.ai.chat-panel.draft-source-doc'](),
      tag: I18n['com.affine.ai.chat-panel.draft-source-tag'](),
      collection: I18n['com.affine.ai.chat-panel.draft-source-collection'](),
      file: I18n['com.affine.ai.chat-panel.draft-source-file'](),
      favorite: I18n['com.affine.ai.chat-panel.scope.favorite'](),
    };
    const statusText =
      status === 'sending' || status === 'checking'
        ? I18n['com.affine.ai.chat-panel.sources-checking']()
        : status === 'unavailable'
          ? I18n['com.affine.ai.chat-panel.sources-still-unavailable']()
          : status === 'available'
            ? I18n['com.affine.ai.chat-panel.sources-available']()
            : undefined;
    // Screen readers only announce changes of an element that they already know,
    // so the status element always exists and only its text takes space.
    return html`${
        sources?.blocked
          ? html`<div
              class="chat-draft-notice"
              role="alert"
              data-testid="chat-sources-unavailable"
            >
              <p>${I18n['com.affine.ai.chat-panel.sources-unavailable']()}</p>
              <ul>
                ${repeat(
                  sources.blocking,
                  source => source.key,
                  source =>
                    html`<li>
                      <span dir="auto"
                        >${kinds[source.kind]}: ${source.name}</span
                      >
                      <button
                        type="button"
                        aria-label=${I18n['com.affine.ai.chat-panel.source-remove']({ name: source.name })}
                        @click=${() => this.removeSources(source.remove)}
                      >
                        ${I18n['com.affine.ai.chat-panel.source-remove-short']()}
                      </button>
                    </li>`
                )}
              </ul>
              <button
                type="button"
                aria-disabled=${status === 'checking'}
                @click=${this.recheckSources}
              >
                ${I18n['com.affine.ai.chat-panel.sources-check']()}
              </button>
              <button
                type="button"
                @click=${() => this.removeSources(sources.removeUnavailable)}
              >
                ${I18n['com.affine.ai.chat-panel.sources-remove']()}
              </button>
            </div>`
          : nothing
      }
      ${this.renderRetrySources(kinds)}
      <div role="status" data-testid="chat-source-status">
        ${
          statusText
            ? html`<div class="chat-draft-notice">${statusText}</div>`
            : nothing
        }
      </div>`;
  }

  /**
   * Retry sends the question as it was, whatever the composer holds by now, so
   * its sources are listed and can be removed here.
   */
  private renderRetrySources(kinds: Record<AIChatRetrySource['kind'], string>) {
    const { runtimeSnapshot } = this;
    const { retrySources, error, uiPolicy } = runtimeSnapshot ?? {};
    if (
      !retrySources?.length ||
      !uiPolicy?.canSend ||
      (this.isContextCurrent && !this.isContextCurrent())
    )
      return nothing;
    const unavailable = new Set(
      error instanceof SourcesUnavailableError
        ? error.sources.map(sourceKey)
        : []
    );
    const describe = ({ key, kind, name }: AIChatRetrySource) =>
      [
        `${kinds[kind]}: ${name}`,
        ...(unavailable.has(key)
          ? [I18n['com.affine.ai.chat-panel.draft-image-unavailable']()]
          : []),
      ].join(' — ');
    return html`<details
      class="chat-draft-notice chat-retry-sources"
      data-testid="chat-retry-sources"
      open
    >
      <summary>${I18n['com.affine.ai.chat-panel.retry-sources']()}</summary>
      <ul>
        ${repeat(
          retrySources,
          source => source.key,
          source =>
            html`<li>
              <span dir="auto">${describe(source)}</span>
              <button
                type="button"
                aria-label=${I18n['com.affine.ai.chat-panel.retry-source-remove']({ name: source.name })}
                @click=${() => this.removeRetrySource(source.key)}
              >
                ${I18n['com.affine.ai.chat-panel.source-remove-short']()}
              </button>
            </li>`
        )}
      </ul>
    </details>`;
  }

  private removeRetrySource(key: string) {
    this.keepFocus('chat-retry-sources', () => {
      this.runtime
        ?.dispatch({ type: 'setRetrySource', key, isIncluded: false })
        .catch(() => {});
    });
  }

  /** Removed buttons would leave the keyboard at the start of the page. */
  private keepFocus(testId: string, change: () => void) {
    const notice = () => this.querySelector(`[data-testid=${testId}]`);
    const { activeElement } = document;
    const isFocused = !!activeElement && !!notice()?.contains(activeElement);
    change();
    if (!isFocused) return;
    this.updateComplete
      .then(() => {
        if (!this.isConnected || activeElement.isConnected) return;
        (notice()?.querySelector('button') ?? this.textarea).focus();
      })
      .catch(() => {});
  }

  private removeSources(remove: () => void) {
    this.sourceCheckStatus = undefined;
    this.keepFocus('chat-sources-unavailable', () => {
      remove();
      this.requestUpdate();
    });
  }

  private readonly recheckSources = () => {
    const { sources } = this;
    if (!sources || this.sourceCheckStatus === 'checking') return;
    const recheck = ++this.lastRecheck;
    const finish = (status: typeof this.sourceCheckStatus) => {
      if (
        this.sources !== sources ||
        this.lastRecheck !== recheck ||
        this.sourceCheckStatus !== 'checking'
      )
        return false;
      this.keepFocus('chat-sources-unavailable', () => {
        this.sourceCheckStatus = status;
      });
      return this.isConnected;
    };
    this.sourceCheckStatus = 'checking';
    sources.recheck().then(
      () => finish(sources.blocked ? 'unavailable' : 'available'),
      error => {
        if (finish(undefined)) this.reportSourceFailure(error);
      }
    );
  };

  private reportSourceFailure(error: unknown) {
    if (
      !(error instanceof SourcesUnavailableError) &&
      !(error instanceof SourcesUncheckedError)
    )
      throw error;
    const names = listSourceNames(
      error.sources.map(source => sourceName(this.docDisplayConfig, source))
    );
    this.notificationService.toast(
      error instanceof SourcesUnavailableError
        ? I18n['com.affine.ai.chat-panel.sources-request-unavailable']({
            names,
          })
        : I18n['com.affine.ai.chat-panel.sources-check-failed']({ names })
    );
  }

  /** Selected files that only failed to be stored can still be sent. */
  private get isDraftBlocked() {
    const draft = this.aiDraftService;
    if (!draft) return false;
    const issue = draft.issue.value;
    return (
      !draft.ready.value ||
      (!!issue && !(issue === 'storage' && draft.unsaved.value === 'sources'))
    );
  }

  private get isSendDisabled() {
    if (
      (this.isContextCurrent && !this.isContextCurrent()) ||
      this.isPreparing ||
      this.isInputEmpty ||
      this.draftActionPending ||
      this.sources?.blocked ||
      (this.aiDraftService && !this.aiDraftService.isCurrent()) ||
      this.isDraftBlocked
    ) {
      return true;
    }

    if (this.runtimeSnapshot && !this.runtimeSnapshot.uiPolicy.canSend) {
      return true;
    }

    return false;
  }

  private readonly _handlePointerDown = (e: MouseEvent) => {
    if (e.target !== this.textarea) {
      // by default the div will be focused and will blur the textarea
      e.preventDefault();
      this.textarea.focus();
    }
  };

  private fitDraft() {
    const { textarea } = this;
    textarea.style.height = 'auto';
    textarea.style.height = textarea.scrollHeight + 'px';
    let imagesHeight = this.imagePreviewGrid?.scrollHeight ?? 0;
    if (imagesHeight) imagesHeight += 12;
    if (this.scrollHeight >= 200 + imagesHeight) {
      textarea.style.height = '148px';
      textarea.style.overflowY = 'scroll';
    }
  }
  private readonly _handleInput = async () => {
    this._inputVersion++;
    for (const [controller, isCurrent] of this.deferredChatRequests) {
      if (!isCurrent()) controller.abort();
    }
    this.restoredInput = undefined;
    this.cancelDraftAction();
    if (this.sourceCheckStatus?.endsWith('available'))
      this.sourceCheckStatus = undefined;
    const { textarea } = this;
    const value = textarea.value;
    this.isInputEmpty = !value.trim();

    this.fitDraft();

    if (this.aiDraftService) {
      await this.aiDraftService
        .setDraft({
          input: value,
        })
        .catch(() => {
          console.warn('AI draft could not be saved.');
        });
    }
  };

  private readonly _handleKeyDown = async (evt: KeyboardEvent) => {
    if (evt.key === 'Enter' && !evt.shiftKey && !evt.isComposing) {
      await this._onTextareaSend(evt);
    }
  };

  private readonly _handlePaste = (event: ClipboardEvent) => {
    event.stopPropagation();
    const items = event.clipboardData?.items;
    if (!items) return;

    for (const index in items) {
      const item = items[index];
      if (item.kind === 'file' && item.type.indexOf('image') >= 0) {
        const blob = item.getAsFile();
        if (!blob) continue;
        this.addImages([blob]);
      }
    }
  };

  private _dragHasFiles(event: DragEvent) {
    return Array.from(event.dataTransfer?.types ?? []).includes('Files');
  }

  private readonly _handleDragEnter = (event: DragEvent) => {
    if (!this._dragHasFiles(event)) return;
    event.preventDefault();
    this._dragEnterCounter += 1;
    this.isDragOver = true;
  };

  private readonly _handleDragOver = (event: DragEvent) => {
    if (!this._dragHasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  };

  private readonly _handleDragLeave = (event: DragEvent) => {
    if (!this._dragHasFiles(event)) return;
    this._dragEnterCounter = Math.max(0, this._dragEnterCounter - 1);
    if (this._dragEnterCounter === 0) {
      this.isDragOver = false;
    }
  };

  private readonly _resetDragState = () => {
    if (this._dragEnterCounter === 0 && !this.isDragOver) return;
    this._dragEnterCounter = 0;
    this.isDragOver = false;
  };

  // Covers the cases where the drag session ends without dragleave/drop firing
  // on the input (Esc-cancel, release outside window, drop on another element).
  private readonly _handleWindowDragLeave = (event: DragEvent) => {
    if (event.relatedTarget === null) this._resetDragState();
  };

  private readonly _handleDrop = async (event: DragEvent) => {
    if (!this._dragHasFiles(event)) return;
    event.preventDefault();
    event.stopPropagation();
    this._dragEnterCounter = 0;
    this.isDragOver = false;

    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.length) return;

    try {
      await addFilesToChat(files, {
        addImages: this.addImages,
        addChip: this.addChip,
      });
      this._trackDragDrop('file');
    } catch (error) {
      console.error(error);
    }
  };

  private readonly _handleAbort = () => {
    // The Send button replaces this one.
    if (this.sourceCheckStatus === 'sending') this.textarea.focus();
    this.cancelPreparation();
    if (this.runtime) {
      this.runtime.dispatch({ type: 'stop' }).catch(console.error);
      reportResponse('aborted:stop', this.host);
      return;
    }
  };

  private readonly _toggleReasoning = (extendedThinking: boolean) => {
    this.reasoningConfig.setEnabled(extendedThinking);
  };

  private readonly _handleImageRemove = (
    index: number,
    images = this.chatContextValue.images
  ) => {
    this.updateImages({ type: 'remove', images, index });
  };

  private readonly _onTextareaSend = async (e: MouseEvent | KeyboardEvent) => {
    e.preventDefault();
    e.stopPropagation();

    const value = this.textarea.value.trim();
    if (value.length === 0) return;

    const inputVersion = this._inputVersion;
    const draft = this.aiDraftService;
    const runtime = this.runtime;
    const { quote, markdown, images } = this.chatContextValue;
    const isUntouched = () =>
      this._inputVersion === inputVersion &&
      this.aiDraftService === draft &&
      (!draft || draft.isCurrent());
    const setInput = (input: string) => {
      this.restoreInput(input);
      this.aiDraftService?.setDraft({ input }).catch(() => {
        console.warn('AI draft could not be saved.');
      });
    };
    let isEmptied = false;
    await this.send(value, () => {
      if (!isUntouched()) return;
      setInput('');
      this.textarea.style.height = 'unset';
      isEmptied = true;
    });
    // The model cannot look at pictures. The person decides what to leave out.
    const error = runtime?.getSnapshot().error;
    if (
      isEmptied &&
      isUntouched() &&
      this.runtime === runtime &&
      !this.chatContextValue.images.length &&
      error instanceof AIProviderFailedError &&
      error.reason === 'pictures'
    ) {
      setInput(value);
      this.updateContext({ quote, markdown, images });
    }
  };

  private readonly onDraftFile = (action: 'save' | 'open') =>
    this.handleDraftAction(action === 'save' ? 'export-current' : 'import');

  private readonly handleDraftAction = async (
    action:
      | 'save'
      | 'reload'
      | 'remove-missing'
      | 'export'
      | 'export-current'
      | 'import'
  ) => {
    const draft = this.aiDraftService;
    if (
      !draft?.isCurrent() ||
      this.draftActionPending ||
      (action === 'import' && this.isPreparing)
    )
      return;
    const {
      connectionVersion,
      _inputVersion,
      chatContextValue,
      workspaceId,
      docId,
      host,
      runtime,
      serverService,
      sources,
    } = this;
    const selectedSources = sources?.list();
    const controller = new AbortController();
    const inputValue = this.textarea.value;
    const lifetime = AbortSignal.any([controller.signal, draft.signal]);
    const capturedRuntime = runtime?.captureRequest();
    const isCurrent = () =>
      !lifetime.aborted &&
      this.isConnected &&
      this.connectionVersion === connectionVersion &&
      this.aiDraftService === draft &&
      draft.isCurrent() &&
      this._inputVersion === _inputVersion &&
      this.textarea.value === inputValue &&
      this.chatContextValue === chatContextValue &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.host === host &&
      this.runtime === runtime &&
      this.serverService === serverService &&
      this.sources === sources &&
      sources?.list() === selectedSources &&
      (!capturedRuntime || capturedRuntime());
    const actionScope = { controller, isCurrent };
    this.draftAction = actionScope;
    this.draftActionPending = true;
    const unwatch = runtime?.subscribe(() => {
      if (!isCurrent()) controller.abort();
    });
    try {
      if (action === 'save') {
        await draft.retry({ signal: lifetime });
        return;
      }
      const visibleDraft = {
        ...copyDraftContext(chatContextValue ?? {}),
        input: this.exportInput,
        quote: chatContextValue?.quote ?? '',
        markdown: chatContextValue?.markdown ?? '',
        images: [...(chatContextValue?.images ?? [])],
      };
      if (action === 'import') {
        const file = await pickDraftRecovery(lifetime);
        if (!file || !isCurrent()) return;
        const review = await draft.prepareRecovery(file, { signal: lifetime });
        if (!isCurrent()) return;
        const target = [
          serverService?.server.baseUrl,
          serverService?.server.account$.value?.email ??
            I18n['com.affine.ai.chat-panel.draft-signed-out'](),
          workspaceId,
          docId ?? I18n['com.affine.ai.chat-panel.draft-workspace-chat'](),
        ]
          .filter(Boolean)
          .join(' · ');
        const visible = {
          ...visibleDraft,
          images: visibleDraft.images.map(file => ({
            name: file.name,
            type: file.type,
            size: file.size,
            missing: false,
          })),
          ...(selectedSources?.length
            ? { sources: summarizeDraftSources(selectedSources) }
            : {}),
        };
        const describe = await describeSources(
          [review.after, review.before, visible],
          () => this.docDisplayConfig,
          lifetime
        );
        if (
          !isCurrent() ||
          !(await reviewDraftRecovery(
            review,
            target,
            lifetime,
            visible,
            describe
          )) ||
          !isCurrent()
        )
          return;
        const saved = await draft.applyRecovery(review, { signal: lifetime });
        if (!isCurrent()) return;
        this._inputVersion++;
        this.restoreInput(saved.input);
        this.onDraftRestored?.(saved);
        sources?.saveNames(saved.sources ?? []);
        return;
      }
      const confirmed = await withDraftAbort(
        this.notificationService.confirm({
          title:
            action === 'export'
              ? I18n['com.affine.ai.chat-panel.draft-export']()
              : action === 'export-current'
                ? I18n['com.affine.ai.chat-panel.draft-export-current']()
                : action === 'reload'
                  ? I18n['com.affine.ai.chat-panel.draft-reload']()
                  : I18n['com.affine.ai.chat-panel.draft-remove-missing'](),
          message:
            action === 'export'
              ? I18n['com.affine.ai.chat-panel.draft-export-confirm']()
              : action === 'export-current'
                ? I18n[
                    'com.affine.ai.chat-panel.draft-export-current-confirm'
                  ]()
                : action === 'reload'
                  ? I18n['com.affine.ai.chat-panel.draft-reload-confirm']()
                  : I18n['com.affine.ai.chat-panel.draft-remove-confirm'](),
          confirmText: I18n['com.affine.ai.chat-panel.draft-confirm'](),
          cancelText: I18n['com.affine.ai.chat-panel.draft-cancel'](),
        }),
        lifetime
      );
      if (!confirmed || !isCurrent()) return;
      if (action === 'export' || action === 'export-current') {
        let omitted: readonly string[] = [];
        const blob =
          action === 'export'
            ? await draft.exportLegacyDraft({ signal: lifetime })
            : await draft.exportDraft(
                { ...visibleDraft, sources: [...(selectedSources ?? [])] },
                {
                  signal: lifetime,
                  onOmitted: names => {
                    omitted = names;
                  },
                }
              );
        if (!isCurrent()) return;
        await downloadBlob(blob, 'affine-ai-draft-recovery.json');
        if (omitted.length)
          this.notificationService.toast(
            I18n['com.affine.ai.chat-panel.draft-export-omitted']({
              names: listSourceNames(omitted),
            })
          );
      } else if (action === 'reload') {
        const saved = await withDraftAbort(draft.getDraft(), lifetime);
        if (!isCurrent()) return;
        this._inputVersion++;
        this.restoreInput(saved.input);
        this.onDraftRestored?.(saved);
      } else {
        await draft.setDraft(
          { images: [...chatContextValue.images] },
          { discardMissing: true, signal: lifetime }
        );
      }
    } catch (error) {
      if (isCurrent())
        this.notificationService.toast(
          error instanceof AIDraftConflictError
            ? action === 'import'
              ? I18n['com.affine.ai.chat-panel.draft-import-stale']()
              : I18n['com.affine.ai.chat-panel.draft-conflict']()
            : action === 'import' || action === 'export-current'
              ? I18n['com.affine.ai.chat-panel.draft-recovery-failed']()
              : I18n['com.affine.ai.chat-panel.draft-failed']()
        );
    } finally {
      unwatch?.();
      controller.abort();
      if (this.draftAction === actionScope) {
        this.draftAction = undefined;
        this.draftActionPending = false;
      }
    }
  };

  send = async (
    text: string,
    onPersisted?: () => void,
    pending?: PendingSend
  ) => {
    const runtime = this.runtime;
    const draft = this.aiDraftService;
    const connectionVersion = this.connectionVersion;
    const isContextCurrent = this.isContextCurrent;
    if (
      (isContextCurrent && !isContextCurrent()) ||
      this.draftActionPending ||
      pending?.signal.aborted ||
      (!pending && this.sources?.blocked) ||
      (draft && !draft.isCurrent()) ||
      (!pending && this.isDraftBlocked)
    )
      return;
    if (!runtime || this.isPreparing || !runtime.getSnapshot().uiPolicy.canSend)
      return;

    const isCurrent = runtime.captureRequest();
    const onCompleted = pending ? undefined : this.onChatSuccess;
    const context = pending
      ? {
          value: {
            ...this.chatContextValue,
            ...emptyDraftContext(),
            ...pending.payload,
          },
          isCurrent: () =>
            !pending.signal.aborted && (!draft || draft.isCurrent()),
          holds: () => false,
          consume: () => true,
        }
      : this.captureSendContext();
    if (!context?.isCurrent()) return;
    const images = [...context.value.images];
    const preparation = {
      controller: new AbortController(),
      runtime,
      host: this.host,
      workspaceId: this.workspaceId,
      docId: this.docId,
      unsubscribe: () => {},
    };
    this.preparation = preparation;
    preparation.unsubscribe = runtime.subscribe(() => {
      if (this.preparation === preparation && !isCurrent())
        this.cancelPreparation();
    });
    this.isPreparing = true;
    const preparationSignal = pending
      ? AbortSignal.any([preparation.controller.signal, pending.signal])
      : preparation.controller.signal;
    let activePendingRequest: (() => boolean) | undefined;
    const captured = pending ? undefined : this.sources?.capture();
    const docIds = [...new Set(context.value.docs ?? [])];
    const messageSources = new MessageSources({
      config: () => this.docDisplayConfig,
      items: captured ?? [],
      docIds,
      attachments: context.value.attachments ?? [],
      holdsContext: context.holds,
      observe: checked =>
        pending ? undefined : this.sources?.observe(checked),
    });
    const stopFollowing = pending
      ? undefined
      : this.sources?.prepare(messageSources);
    let plan: AIChatSourcePlan | undefined;
    let imageAttachments: string[];
    let submit: ReturnType<typeof runtime.prepareSend>;
    try {
      const userInfo = AIAppEvents.userInfo.value;
      submit = runtime.prepareSend({
        type: 'send',
        contextMode: pending ? 'isolated' : 'composer',
        withEditor: true,
        onAccepted: pending
          ? () => {
              activePendingRequest = runtime.captureRequest();
              pending.onAccepted(runtime.captureQuestion());
            }
          : undefined,
        onCompleted,
        onBeforeStream: pending?.onBeforeStream,
        onDelivered: pending?.onDelivered,
        sourceCheck: messageSources.isEmpty ? undefined : messageSources,
        onPersisted: sent => {
          if (
            pending ||
            this.connectionVersion !== connectionVersion ||
            this.runtime !== runtime ||
            this.aiDraftService !== draft ||
            (draft && !draft.isCurrent()) ||
            (isContextCurrent && !isContextCurrent())
          )
            return;
          if (context.consume(sent)) onPersisted?.();
        },
        input: text,
        contexts: this._getMatchedContexts(context.value, !pending),
        attachments: images,
        selectedSources: {
          docIds,
          blobIds: (context.value.attachments ?? []).map(
            attachment => attachment.sourceId
          ),
        },
        isRootSession: this.isRootSession,
        where: this.trackOptions?.where,
        control: this.trackOptions?.control,
        reasoning: this._isReasoningActive,
        toolsConfig: this.aiToolsConfigService.config.value,
        routeTargetId: this.aiModelService.modelId.value,
        userInfo: {
          userId: userInfo?.id,
          userName: userInfo?.name,
          avatarUrl: userInfo?.avatarUrl ?? undefined,
        },
      });
      preparationSignal.throwIfAborted();
      imageAttachments = await Promise.all(
        images.map(image => readBlobAsURL(image, preparationSignal))
      );
      preparationSignal.throwIfAborted();
      if (!messageSources.isEmpty) {
        this.sourceCheckStatus = messageSources.needsAnswer
          ? 'sending'
          : undefined;
        try {
          plan = await messageSources.resolve(preparationSignal);
        } catch (error) {
          preparationSignal.throwIfAborted();
          if (error instanceof SourcesUnavailableError && !pending)
            this.sources?.markUnavailable(error.sources);
          else this.reportSourceFailure(error);
          return;
        }
        preparationSignal.throwIfAborted();
        // Nothing was sent. The text and every remaining source are still here.
        if (!messageSources.isComplete) return;
      }
    } catch (error) {
      if (preparationSignal.aborted) return;
      throw error;
    } finally {
      stopFollowing?.();
      preparation.unsubscribe();
      if (this.preparation === preparation) {
        this.preparation = undefined;
        this.isPreparing = false;
        this.sourceCheckStatus = undefined;
      }
      preparation.controller.abort();
    }
    if (
      !isCurrent() ||
      !context.isCurrent() ||
      (isContextCurrent && !isContextCurrent()) ||
      this.runtime !== runtime ||
      this.aiDraftService !== draft ||
      (draft && !draft.isCurrent())
    )
      return;
    const abortPending = () => {
      if (activePendingRequest?.()) {
        runtime.dispatch({ type: 'stop' }).catch(() => {
          console.warn('AI chat stop could not complete.');
        });
      }
    };
    pending?.signal.addEventListener('abort', abortPending, { once: true });
    try {
      await submit(imageAttachments, plan);
    } finally {
      pending?.signal.removeEventListener('abort', abortPending);
    }
  };

  private _getMatchedContexts(
    context = this.chatContextValue,
    includeComposer = true
  ): NonNullable<AIChatSendOptions['contexts']> {
    const docIds = new Set([
      ...(context.docs ?? []),
      ...(includeComposer
        ? (this.runtime?.getSnapshot().composer.scopeSelection.items ?? [])
        : []
      ).flatMap(item => (item.kind === 'doc' ? [item.docId] : [])),
    ]);

    const docs: BlockSuitePresets.AIDocContextOption[] = Array.from(docIds).map(
      docId => {
        const docMeta = this.docDisplayConfig.getDocMeta(docId);
        const docTitle = this.docDisplayConfig.getTitle(docId);
        const tags = docMeta?.tags
          ? docMeta.tags
              .map(tagId => this.docDisplayConfig.getTagTitle(tagId))
              .join(',')
          : '';
        const createDate = docMeta?.createDate
          ? new Date(docMeta.createDate).toISOString()
          : '';
        const updatedDate = docMeta?.updatedDate
          ? new Date(docMeta.updatedDate).toISOString()
          : '';
        return { docId, docTitle, tags, createDate, updatedDate };
      }
    );

    const combine = (values: (string | null | undefined)[]) =>
      [
        ...new Set(
          values.filter(value => typeof value === 'string' && value.length)
        ),
      ].join('\n\n');
    const selectedMarkdown = combine([
      context.markdown || context.quote,
      context.combinedElementsMarkdown,
    ]);
    const selectedSnapshot = context.snapshot;
    const html = context.html;
    return {
      docs,
      files: [],
      ...(selectedMarkdown ? { selectedMarkdown } : {}),
      ...(selectedSnapshot ? { selectedSnapshot } : {}),
      ...(html ? { html } : {}),
    };
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'ai-chat-input': AIChatInput;
  }
}
