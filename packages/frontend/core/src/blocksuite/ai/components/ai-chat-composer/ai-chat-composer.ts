import './ai-chat-composer-tip';

import type {
  AIDraft,
  AIModelService,
  AIToolsConfigService,
} from '@affine/core/modules/ai-button';
import type {
  ServerService,
  SubscriptionService,
} from '@affine/core/modules/cloud';
import type { WorkspaceDialogService } from '@affine/core/modules/dialogs';
import type { CopilotChatHistoryFragment } from '@affine/graphql';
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
import type { AIChatRuntime, AIChatSnapshot } from '../../runtime/chat';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import type {
  ChatChip,
  ChipState,
  DocChip,
  DocDisplayConfig,
  FileChip,
  SelectedContextChip,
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
import type { AIChatInputContext, AIReasoningConfig } from '../ai-chat-input';
import { MAX_IMAGE_COUNT } from '../ai-chat-input/const';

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
  accessor updateContext!: (context: Partial<AIChatInputContext>) => void;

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
        matches: () => boolean;
        isCurrent: () => boolean;
        dispose: () => void;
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
        .chips=${this.chips}
        .addChip=${addChip}
        .addImages=${addImages}
        .chatContextValue=${this.chatContextValue}
        .updateContext=${this.updateContext}
        .reasoningConfig=${this.reasoningConfig}
        .docDisplayConfig=${this.docDisplayConfig}
        .searchMenuConfig=${this.searchMenuConfig}
        .serverService=${this.serverService}
        .affineFeatureFlagService=${this.affineFeatureFlagService}
        .aiDraftService=${this.aiDraftService}
        .onDraftRestored=${this.onDraftRestored}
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
    this._disposables.add(
      AIAppEvents.requestSendWithChat.subscribe(this.beforeChatSourceSend)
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
    if (this.chips.length) this.chips = [];
    this.isChipsCollapsed = false;
  }

  private bindLifetime() {
    if (!this.isConnected || this.lifetime?.matches()) return;
    this.lifetime?.dispose();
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
    this.lifetime = { matches, isCurrent, dispose };
    const subscription = server?.account$.subscribe(() => {
      if (!matches()) invalidate();
    });
    if (subscription) cleanups.push(() => subscription.unsubscribe());
    if (runtime) {
      cleanups.push(
        runtime.subscribe(() => {
          if (!matches()) invalidate();
          else this.syncChipsFromRuntimeSnapshot();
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
  }

  private readonly beforeChatSourceSend = (
    params: AISendParams | AIChatParams | null
  ) => {
    const isCurrent = this.captureLifetime();
    if (!params || !isCurrent()) return;

    const { context, host } = params;
    if (this.host !== host || !context) return;

    this.updateContext(context);
    if (!isCurrent()) return;
    if (
      context.docs !== undefined ||
      context.attachments !== undefined ||
      context.snapshot !== undefined ||
      context.combinedElementsMarkdown !== undefined ||
      context.html !== undefined
    ) {
      this.addSelectedContextChip(context).catch(() => {
        if (isCurrent()) console.warn('AI chat context could not be prepared.');
      });
    }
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
    switch (item.kind) {
      case 'doc':
        return {
          docId: item.docId,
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
          state: this.toChipState(item.state),
          createdAt: item.createdAt,
          tooltip: item.tooltip,
        };
      case 'collection':
        return {
          collectionId: item.collectionId,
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
    const snapshot = this.runtime?.getSnapshot();
    const context = snapshot?.composer.scopeSelection;
    if (!context) return;
    const selectedChips = this.chips.filter(isSelectedContextChip);
    this.updateChips([
      ...context.items.map(this.runtimeItemToChip),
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
    if (findChipIndex(this.chips, chip) === -1) return;
    const chips = omitChip(this.chips, chip);
    this.updateChips(chips);
    await this.removeSource(chip);
  };

  private readonly addSelectedContextChip = async (
    context: Partial<AIChatInputContext>
  ) => {
    const {
      attachments = [],
      snapshot = null,
      combinedElementsMarkdown = null,
      docs = [],
      html = null,
    } = context;
    if (!this.lifetime?.isCurrent()) return;
    this.updateChips(this.chips.filter(chip => !isSelectedContextChip(chip)));
    const chip: SelectedContextChip = {
      uuid: uuidv4(),
      snapshot,
      combinedElementsMarkdown,
      html,
      state: 'finished',
    };
    await Promise.all([
      ...(snapshot || combinedElementsMarkdown || html
        ? [this.addChip(chip, true)]
        : []),
      ...docs.map(docId =>
        this.addChip(
          {
            docId,
            state: 'finished',
          },
          true
        )
      ),
      ...attachments.map(attachment =>
        this.addChip(
          {
            sourceId: attachment.sourceId,
            name: attachment.name,
            state: 'finished',
          },
          true
        )
      ),
    ]);
  };

  private readonly addSource = async (chip: ChatChip) => {
    const isCurrent = this.captureLifetime();
    const runtime = this.runtime;
    if (!isCurrent()) return;
    try {
      const item = this.chipToContextItem(chip);
      if (!item || !isCurrent()) return;
      if (!runtime) throw new Error('AI chat is unavailable.');
      await runtime.dispatch({ type: 'addScopeSelector', item });
      if (isCurrent()) this.syncChipsFromRuntimeSnapshot();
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
      await runtime?.dispatch({ type: 'removeScopeSelector', item });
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
    const oldImages = this.chatContextValue.images;
    if (oldImages.length + images.length > MAX_IMAGE_COUNT) {
      this.notificationService.toast(
        `You can only upload up to ${MAX_IMAGE_COUNT} images`
      );
    }
    this.updateContext({
      images: [...oldImages, ...images].slice(0, MAX_IMAGE_COUNT),
    });
  };
}
