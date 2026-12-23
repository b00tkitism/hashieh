import './ai-chat-composer-tip';

import type {
  AIDraft,
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import {
  DRAFT_CONTEXT_FIELDS,
  emptyDraftContext,
} from '@affine/core/modules/ai-button/services/ai-draft-context';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { I18n } from '@affine/i18n';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import type { EditorHost } from '@blocksuite/affine/std';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { uuidv4 } from '@blocksuite/affine/store';
import type {
  FeatureFlagService,
  NotificationService,
} from '@blocksuite/affine-shared/services';
import { css, html, type PropertyValues } from 'lit';
import { property, state } from 'lit/decorators.js';

import {
  AIAppEvents,
  type AIChatParams,
  type AISendParams,
} from '../../provider';
import { captureChatRequest } from '../../provider/ai-app-events';
import type { AIChatRuntime, AIChatSnapshot } from '../../runtime/chat';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import type {
  ChatChip,
  ChipState,
  DocChip,
  DocDisplayConfig,
  FileChip,
} from '../ai-chat-chips';
import {
  findChipIndex,
  isAttachmentChip,
  isCollectionChip,
  isDocChip,
  isFileChip,
  isSelectedContextChip,
  isTagChip,
  omitChip,
} from '../ai-chat-chips';
import type {
  ChatContextCapture,
  ChatContextChange,
  ChatImageChange,
} from '../ai-chat-content/context-ownership';
import type { AIChatInputContext, AIReasoningConfig } from '../ai-chat-input';
import { ComposerSources } from './composer-sources';
import {
  attachmentKey,
  itemKey,
  sourceKey,
  toLibrarySource,
} from './message-sources';

export class AIChatComposer extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    .chat-panel-footer {
      margin: 8px 0px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      color: var(--affine-text-secondary-color);
      font-size: 12px;
      user-select: none;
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
  accessor chatContextValue!: AIChatInputContext;

  @property({ attribute: false })
  accessor updateContext!: (
    context: Partial<AIChatInputContext>,
    change?: ChatContextChange
  ) => void;

  @property({ attribute: false })
  accessor updateImages!: (change: ChatImageChange) => void;

  @property({ attribute: false })
  accessor captureSendContext!: () => ChatContextCapture | undefined;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor reasoningConfig!: AIReasoningConfig;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor onChatSuccess: (() => void | Promise<void>) | undefined;

  @property({ attribute: false })
  accessor trackOptions: BlockSuitePresets.TrackerOptions | undefined;

  @property({ attribute: false })
  accessor portalContainer: HTMLElement | null = null;

  @property({ attribute: false })
  accessor serverService!: ServerService;

  @property({ attribute: false })
  accessor affineWorkspaceDialogService!: WorkspaceDialogService;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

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
  accessor subscriptionService!: SubscriptionService;

  @property({ attribute: false })
  accessor onAISubscribe!: () => Promise<void>;

  @state()
  accessor chips: ChatChip[] = [];

  @state()
  accessor isChipsCollapsed = false;

  private lifetime:
    | {
        continues: (draft: AIDraft | undefined) => boolean;
        matches: () => boolean;
        isCurrent: () => boolean;
        dispose: () => void;
        signal: AbortSignal;
        sources: ComposerSources | undefined;
      }
    | undefined;

  private runtimeOwner:
    | {
        runtime: AIChatRuntime;
        server: ServerService['server'] | undefined;
        accountId: string | undefined;
        isCurrent: () => boolean;
        revoked: boolean;
      }
    | undefined;

  private selectedContext:
    | {
        capture: ChatContextCapture | undefined;
        value: AIChatInputContext;
        chips: ChatChip[];
      }
    | undefined;

  override render() {
    const isCurrent = this.captureLifetime();
    const addChip = async (chip: ChatChip) => {
      if (isCurrent()) await this.addChip(chip);
    };
    const addImages = (images: File[]) => {
      if (isCurrent()) this.addImages(images);
    };
    return html`
      <chat-panel-chips
        .chips=${this.chips}
        .isCollapsed=${this.isChipsCollapsed}
        .independentMode=${this.independentMode}
        .addChip=${addChip}
        .updateChip=${(
          chip: ChatChip,
          options: Partial<DocChip | FileChip>
        ) => {
          if (isCurrent()) this.updateChip(chip, options);
        }}
        .removeChip=${async (chip: ChatChip) => {
          if (isCurrent()) await this.removeChip(chip);
        }}
        .toggleCollapse=${() => {
          if (isCurrent()) this.toggleChipsCollapse();
        }}
        .docDisplayConfig=${this.docDisplayConfig}
        .portalContainer=${this.portalContainer}
        .addImages=${addImages}
      ></chat-panel-chips>
      <ai-chat-input
        .independentMode=${this.independentMode}
        .host=${this.host}
        .workspaceId=${this.workspaceId}
        .docId=${this.docId}
        .session=${this.session}
        .runtime=${this.runtime}
        .runtimeSnapshot=${this.runtimeSnapshot}
        .isContextCurrent=${isCurrent}
        .contextSignal=${this.lifetime?.signal}
        .chips=${this.chips}
        .sources=${this.lifetime?.sources}
        .addChip=${addChip}
        .addImages=${addImages}
        .chatContextValue=${this.chatContextValue}
        .updateContext=${this.updateContext}
        .updateImages=${(change: ChatImageChange) => {
          if (isCurrent()) this.updateImages(change);
        }}
        .captureSendContext=${() => (isCurrent() ? this.captureSendContext() : undefined)}
        .reasoningConfig=${this.reasoningConfig}
        .docDisplayConfig=${this.docDisplayConfig}
        .searchMenuConfig=${this.searchMenuConfig}
        .serverService=${this.serverService}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .aiDraftService=${this.aiDraftService}
        .onDraftRestored=${(
          draft: Awaited<ReturnType<AIDraft['getDraft']>>
        ) => {
          if (isCurrent()) this.lifetime?.sources?.replace(draft.sources ?? []);
          this.onDraftRestored?.(draft);
        }}
        .aiToolsConfigService=${this.aiToolsConfigService}
        .aiModelService=${this.aiModelService}
        .notificationService=${this.notificationService}
        .subscriptionService=${this.subscriptionService}
        .onAISubscribe=${this.onAISubscribe}
        .portalContainer=${this.portalContainer}
        .onChatSuccess=${this.onChatSuccess}
        .trackOptions=${this.trackOptions}
      ></ai-chat-input>
      <div class="chat-panel-footer">
        <ai-chat-composer-tip
          .tips=${[
            html`<span>AI outputs can be misleading or wrong</span>`,
          ].filter(Boolean)}
          .loop=${false}
        ></ai-chat-composer-tip>
      </div>
    </div>`;
  }

  override connectedCallback() {
    super.connectedCallback();
    this.bindLifetime();
    this._disposables.add(
      AIAppEvents.requestOpenWithChat.subscribe(this.beforeChatSourceSend)
    );
  }

  override disconnectedCallback() {
    this.lifetime?.dispose();
    this.lifetime = undefined;
    this.clearChips();
    super.disconnectedCallback();
  }

  protected override willUpdate(changedProperties: PropertyValues): void {
    this.bindLifetime();
    this.syncSelectedContext();
    const previousSnapshot = changedProperties.get('runtimeSnapshot') as
      | AIChatSnapshot
      | null
      | undefined;
    if (
      changedProperties.has('runtimeSnapshot') &&
      previousSnapshot?.status !== 'loading' &&
      this.runtimeSnapshot?.status === 'loading' &&
      this.isChipsCollapsed === false
    ) {
      this.isChipsCollapsed = true;
    }
  }

  private captureLifetime() {
    return this.lifetime?.isCurrent ?? (() => false);
  }

  private clearChips() {
    this.selectedContext = undefined;
    if (this.chips.length) this.chips = [];
    this.isChipsCollapsed = false;
  }

  private bindLifetime() {
    if (!this.isConnected || this.lifetime?.matches()) return;
    const previous = this.lifetime;
    previous?.dispose();
    this.clearChips();
    const { runtime, host, workspaceId, docId, serverService, aiDraftService } =
      this;
    const server = serverService?.server;
    const accountId = server?.account$.value?.id;
    const isRuntimeCurrent = runtime?.captureScope() ?? (() => true);
    if (
      runtime &&
      (this.runtimeOwner?.runtime !== runtime || !this.runtimeOwner.isCurrent())
    ) {
      this.runtimeOwner = {
        runtime,
        server,
        accountId,
        isCurrent: isRuntimeCurrent,
        revoked: false,
      };
    }
    let active = true;
    const controller = new AbortController();
    const cleanups: (() => void)[] = [];
    const matches = () =>
      active &&
      this.isConnected &&
      this.runtime === runtime &&
      this.host === host &&
      this.workspaceId === workspaceId &&
      this.docId === docId &&
      this.serverService === serverService &&
      serverService?.server === server &&
      server?.account$.value?.id === accountId &&
      this.aiDraftService === aiDraftService &&
      isRuntimeCurrent();
    const isCurrent = () => {
      if (!matches() || (aiDraftService && !aiDraftService.isCurrent()))
        return false;
      if (!runtime) return true;
      const owner = this.runtimeOwner;
      const scope = runtime.getSnapshot().scope;
      return (
        owner?.runtime === runtime &&
        !owner.revoked &&
        owner.server === server &&
        owner.accountId === accountId &&
        scope.workspaceId === workspaceId &&
        (!('docId' in scope) || scope.docId === docId)
      );
    };
    const dispose = () => {
      active = false;
      for (const cleanup of cleanups.splice(0)) cleanup();
      controller.abort();
    };
    const invalidate = () => {
      if (!active) return;
      const owner = this.runtimeOwner;
      if (
        owner &&
        owner.runtime === runtime &&
        (serverService?.server !== server ||
          server?.account$.value?.id !== accountId)
      ) {
        owner.revoked = true;
      }
      dispose();
      this.clearChips();
      this.requestUpdate();
    };
    const sources = runtime
      ? new ComposerSources({
          runtime,
          draft: aiDraftService,
          config: () => this.docDisplayConfig,
          references: () => this.contextDocIds,
          contextKeys: () => this.contextKeys,
          removeReferences: this.removeContextDocs,
          previous: previous?.continues(aiDraftService)
            ? previous.sources?.state
            : undefined,
          isCurrent,
          signal: controller.signal,
          onChange: this.syncChipsFromRuntimeSnapshot,
        })
      : undefined;
    this.lifetime = {
      continues: draft =>
        draft === aiDraftService &&
        this.workspaceId === workspaceId &&
        this.docId === docId,
      matches,
      isCurrent,
      dispose,
      signal: controller.signal,
      sources,
    };
    const subscription = server?.account$.subscribe(() => {
      if (!matches()) invalidate();
    });
    if (subscription) cleanups.push(() => subscription.unsubscribe());
    if (runtime) {
      cleanups.push(
        runtime.subscribe(() => {
          if (!matches()) invalidate();
          else {
            this.syncChipsFromRuntimeSnapshot();
            sources?.sync();
          }
        })
      );
    }
    if (aiDraftService) {
      aiDraftService.signal.addEventListener('abort', invalidate, {
        once: true,
      });
      cleanups.push(() =>
        aiDraftService.signal.removeEventListener('abort', invalidate)
      );
    }
    this.syncChipsFromRuntimeSnapshot();
    sources?.restore().catch(() => {});
  }

  private readonly beforeChatSourceSend = (
    params: AISendParams | AIChatParams | null
  ) => {
    const isCurrent = this.captureLifetime();
    if (!params || !isCurrent()) return;
    const request = captureChatRequest(params);
    if (!request) return;

    const { context, host } = params;
    // The chat adds the context of these itself, once the draft is there.
    if (this.host !== host || !context || 'addToDraft' in params) return;

    this.updateContext(
      DRAFT_CONTEXT_FIELDS.some(field => Object.hasOwn(context, field))
        ? { ...emptyDraftContext(), ...context }
        : context
    );
    if (!isCurrent() || !request.isCurrent()) return;
    this.syncSelectedContext();
  };

  private readonly toChipState = (state?: string): ChipState => {
    if (state === 'finished' || state === 'processing' || state === 'failed') {
      return state;
    }
    return 'finished';
  };

  private readonly runtimeItemToChip = (
    item: AIChatSnapshot['composer']['scopeSelection']['items'][number]
  ): ChatChip => {
    const chip = this.projectRuntimeItem(item);
    const source = toLibrarySource(item);
    if (!source || !this.lifetime?.sources?.isUnavailable(source)) return chip;
    return {
      ...chip,
      state: 'failed',
      tooltip: I18n['com.affine.ai.chat-panel.source-unavailable'](),
    };
  };

  /** Marks documents of the draft context, which are not runtime items. */
  private readonly updateContextChip = (chip: ChatChip): ChatChip => {
    if (!isDocChip(chip)) return chip;
    const state = this.lifetime?.sources?.isUnavailable({
      kind: 'doc',
      id: chip.docId,
    })
      ? 'failed'
      : 'finished';
    if (chip.state === state) return chip;
    return {
      ...chip,
      state,
      tooltip:
        state === 'failed'
          ? I18n['com.affine.ai.chat-panel.source-unavailable']()
          : undefined,
    };
  };

  private get contextDocIds() {
    return (this.selectedContext?.chips ?? []).flatMap(chip =>
      isDocChip(chip) ? [chip.docId] : []
    );
  }

  private get contextKeys() {
    return new Set(
      (this.selectedContext?.chips ?? []).flatMap(chip =>
        isDocChip(chip)
          ? [sourceKey({ kind: 'doc', id: chip.docId })]
          : isAttachmentChip(chip)
            ? [attachmentKey(chip.sourceId)]
            : []
      )
    );
  }

  private readonly removeContextDocs = (docIds: readonly string[]) => {
    const selected = this.selectedContext;
    if (!selected) return;
    const context = selected.capture?.value ?? selected.value;
    this.updateContext(
      { docs: context.docs.filter(docId => !docIds.includes(docId)) },
      'remove'
    );
    this.syncSelectedContext();
  };

  private readonly projectRuntimeItem = (
    item: AIChatSnapshot['composer']['scopeSelection']['items'][number]
  ): ChatChip => {
    switch (item.kind) {
      case 'doc':
        return {
          docId: item.docId,
          savedName: item.name,
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'file':
        return {
          file: item.file,
          fileId: item.fileId,
          blobId: item.blobId,
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'tag':
        return {
          tagId: item.tagId,
          savedName: item.name,
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'collection':
        return {
          collectionId: item.collectionId,
          savedName: item.name,
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'blob':
        return {
          sourceId: item.blobId,
          name: item.blobId,
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'favorite':
        return {
          sourceId: item.favoriteId,
          name: item.name ?? 'Favorites',
          state: 'finished',
        };
    }
  };

  private readonly syncChipsFromRuntimeSnapshot = () => {
    if (!this.lifetime?.isCurrent()) return;
    this.syncSelectedContext();
    const snapshot = this.runtime?.getSnapshot();
    const context = snapshot?.composer.scopeSelection;
    if (!context) return;
    const contextChips = new Map(
      this.selectedContext?.chips.map(chip => [
        chip,
        this.updateContextChip(chip),
      ])
    );
    if (this.selectedContext)
      this.selectedContext.chips = [...contextChips.values()];
    const selectedChips = this.chips
      .filter(
        chip => chip.origin === 'selection' || isSelectedContextChip(chip)
      )
      .map(chip => contextChips.get(chip) ?? chip);
    this.updateChips([
      ...context.items.map(this.runtimeItemToChip),
      ...(this.lifetime.sources?.missingFiles ?? []).map(
        ({ placeholder }): ChatChip => ({
          file: placeholder,
          state: 'failed',
          tooltip: I18n['com.affine.ai.chat-panel.source-unavailable'](),
        })
      ),
      ...selectedChips,
    ]);
  };

  private readonly chipToContextItem = (
    chip: ChatChip
  ): AIChatSnapshot['composer']['scopeSelection']['items'][number] | null => {
    if (isDocChip(chip)) {
      return {
        kind: 'doc',
        docId: chip.docId,
        name: this.docDisplayConfig.getTitle(chip.docId),
        state: chip.state,
      };
    }
    if (isFileChip(chip)) {
      return {
        kind: 'file',
        file: chip.file,
        fileId: chip.fileId ?? undefined,
        blobId: chip.blobId ?? undefined,
        state: chip.state,
      };
    }
    if (isTagChip(chip)) {
      return {
        kind: 'tag',
        tagId: chip.tagId,
        name: this.docDisplayConfig.getTagTitle(chip.tagId),
        docIds: this.docDisplayConfig.getTagPageIds(chip.tagId),
        state: chip.state,
      };
    }
    if (isCollectionChip(chip)) {
      return {
        kind: 'collection',
        collectionId: chip.collectionId,
        name: this.docDisplayConfig.getCollectionTitle(chip.collectionId),
        docIds: this.docDisplayConfig.getCollectionPageIds(chip.collectionId),
        state: chip.state,
      };
    }
    if (isAttachmentChip(chip)) {
      return { kind: 'blob', blobId: chip.sourceId, state: chip.state };
    }
    return null;
  };

  private readonly updateChips = (chips: ChatChip[]) => {
    this.chips = chips;
  };

  private readonly updateChip = (
    chip: ChatChip,
    options: Partial<DocChip | FileChip>
  ) => {
    if (!this.chips.includes(chip)) return;
    const index = findChipIndex(this.chips, chip);
    if (index === -1) {
      return;
    }
    const nextChip: ChatChip = {
      ...chip,
      ...options,
    };
    this.updateChips([
      ...this.chips.slice(0, index),
      nextChip,
      ...this.chips.slice(index + 1),
    ]);
  };

  private readonly addChip = async (
    chip: ChatChip,
    silent: boolean = false
  ) => {
    const isCurrent = this.captureLifetime();
    if (!isCurrent()) return;
    this.isChipsCollapsed = false;
    // if already exists
    const index = findChipIndex(this.chips, chip);
    if (index !== -1) {
      if (!silent) {
        this.notificationService.toast('chip already exists');
      }
      return;
    }
    this.updateChips([...this.chips, chip]);
    await this.addSource(chip);
  };

  private readonly removeChip = async (chip: ChatChip) => {
    if (!this.lifetime?.isCurrent()) return;
    if (!this.chips.includes(chip)) return;
    if (chip.origin === 'selection') {
      const selected = this.selectedContext;
      if (
        !selected?.chips.includes(chip) ||
        (selected.capture
          ? !selected.capture.isCurrent() || !selected.capture.isUnchanged()
          : selected.value !== this.chatContextValue)
      )
        return;
      const context = selected.capture?.value ?? selected.value;
      if (isDocChip(chip)) {
        this.changeSource(sourceKey({ kind: 'doc', id: chip.docId }), () =>
          this.removeContextDocs([chip.docId])
        );
      } else if (isAttachmentChip(chip)) {
        this.changeSource(attachmentKey(chip.sourceId), () => {
          this.updateContext(
            {
              attachments: context.attachments.filter(
                attachment => attachment.sourceId !== chip.sourceId
              ),
            },
            'remove'
          );
          this.syncSelectedContext();
        });
      } else if (isSelectedContextChip(chip))
        this.updateContext({
          snapshot: null,
          combinedElementsMarkdown: null,
          html: null,
        });
      this.syncSelectedContext();
      return;
    }
    const { sources } = this.lifetime;
    if (
      isFileChip(chip) &&
      sources?.missingFiles.some(({ placeholder }) => placeholder === chip.file)
    ) {
      sources.removeMissing(chip.file);
      return;
    }
    const chips = omitChip(this.chips, chip);
    this.updateChips(chips);
    await this.removeSource(chip);
  };

  private readonly syncSelectedContext = () => {
    if (!this.lifetime?.isCurrent()) return;
    const previous = this.selectedContext;
    if (
      previous &&
      (previous.capture
        ? previous.capture.isCurrent() && previous.capture.isUnchanged()
        : previous.value === this.chatContextValue)
    )
      return;
    const capture = this.captureSendContext?.();
    if (capture && !capture.isCurrent()) return;
    const context = capture?.value ?? this.chatContextValue;
    if (!context) return;
    const { attachments, snapshot, combinedElementsMarkdown, docs, html } =
      context;
    const chips: ChatChip[] = [];
    if (snapshot || combinedElementsMarkdown || html)
      chips.push({
        uuid: uuidv4(),
        snapshot,
        combinedElementsMarkdown,
        html,
        state: 'finished',
        origin: 'selection',
      });
    for (const docId of new Set(docs))
      chips.push({ docId, state: 'finished', origin: 'selection' });
    for (const attachment of new Map(
      attachments.map(attachment => [attachment.sourceId, attachment])
    ).values())
      chips.push({ ...attachment, state: 'finished', origin: 'selection' });
    this.selectedContext = {
      capture,
      value: this.chatContextValue,
      chips: chips.map(this.updateContextChip),
    };
    this.updateChips([
      ...this.chips.filter(
        chip => chip.origin !== 'selection' && !isSelectedContextChip(chip)
      ),
      ...this.selectedContext.chips,
    ]);
    this.lifetime.sources?.syncReferences();
  };

  /** Without a runtime there is no message that the change could be about. */
  private changeSource<Result>(key: string, apply: () => Result) {
    const sources = this.lifetime?.sources;
    return sources ? sources.change([key], apply) : apply();
  }

  private readonly addSource = async (chip: ChatChip) => {
    const isCurrent = this.captureLifetime();
    const runtime = this.runtime;
    if (!isCurrent()) return;
    try {
      const item = this.chipToContextItem(chip);
      if (!item || !isCurrent()) return;
      if (!runtime) throw new Error('AI chat is unavailable.');
      await this.changeSource(itemKey(item), () =>
        runtime.dispatch({ type: 'addScopeSelector', item })
      );
      if (!isCurrent()) return;
      this.syncChipsFromRuntimeSnapshot();
    } catch {
      if (isCurrent() && this.chips.includes(chip)) {
        this.updateChip(chip, { state: 'failed', tooltip: undefined });
      }
    }
  };

  private readonly removeSource = async (chip: ChatChip) => {
    const isCurrent = this.captureLifetime();
    const runtime = this.runtime;
    if (!isCurrent()) return;
    if (isSelectedContextChip(chip)) {
      this.updateContext({
        snapshot: null,
        combinedElementsMarkdown: null,
        html: null,
      });
      return;
    }
    try {
      const item = this.chipToContextItem(chip);
      if (!item || !isCurrent()) return;
      this.lifetime?.sources?.noteRemoval(item);
      await this.changeSource(itemKey(item), () =>
        runtime?.dispatch({ type: 'removeScopeSelector', item })
      );
      if (isCurrent()) this.syncChipsFromRuntimeSnapshot();
    } catch {
      if (isCurrent()) {
        this.syncChipsFromRuntimeSnapshot();
        this.notificationService.toast('Could not remove chat context');
      }
    }
  };

  private readonly toggleChipsCollapse = () => {
    this.isChipsCollapsed = !this.isChipsCollapsed;
  };

  private readonly addImages = (images: File[]) => {
    if (!this.lifetime?.isCurrent()) return;
    this.updateImages({ type: 'append', images });
  };
}
