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
import type { EditorHost } from '@blocksuite/affine/std';
import { ShadowlessElement } from '@blocksuite/affine/std';
import type { ExtensionType, Store } from '@blocksuite/affine/store';
import type { NotificationService } from '@blocksuite/affine-shared/services';
import { css, html } from 'lit';
import { property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { AppSidebarConfig } from '../../chat-panel/chat-config';
import { PlaygroundAIChatSessionStrategy } from '../../runtime/chat';
import {
  type AIChatRequestScope,
  AIChatScopeController,
} from '../../runtime/chat/scope-controller';
import type { SearchMenuConfig } from '../ai-chat-add-context';
import type { DocDisplayConfig } from '../ai-chat-chips';
import type { AIPlaygroundConfig, AIReasoningConfig } from '../ai-chat-input';

export class PlaygroundContent extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    playground-content {
      .playground-content {
        display: flex;
        gap: 16px;
        width: 100%;
        height: 100%;
        padding: 16px;
        box-sizing: border-box;
      }

      .playground-chat-item {
        flex: 1;
        min-width: 0;
        border: 1px solid var(--affine-border-color);
        border-radius: 8px;
        background: var(--affine-background-primary-color);
        overflow: hidden;
        box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
        transition: box-shadow 0.2s ease;
      }

      .playground-chat-item:hover {
        box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
      }

      .playground-chat-item:only-child {
        max-width: 800px;
        margin: 0 auto;
      }
    }
  `;

  @property({ attribute: false })
  accessor host!: EditorHost;

  @property({ attribute: false })
  accessor doc!: Store;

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
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor aiToolsConfigService!: AIToolsConfigService;

  @property({ attribute: false })
  accessor aiModelService!: AIModelService;

  @property({ attribute: false })
  accessor affineWorkspaceDialogService!: WorkspaceDialogService;

  @property({ attribute: false })
  accessor subscriptionService!: SubscriptionService;

  @state()
  accessor sessions: CopilotChatHistoryFragment[] = [];

  @state()
  accessor sharedInputValue: string = '';

  private rootSessionId: string | undefined = undefined;

  private isUpdatingTextareas = false;

  private isSending = false;

  private readonly elementListeners = new Map<HTMLElement, () => void>();
  private addingChat: Promise<void> | null = null;
  private readonly scopeController = new AIChatScopeController(
    this,
    () =>
      this.doc && this.host
        ? [this.doc, this.host, this.doc.workspace.id, this.doc.id]
        : undefined,
    scope => {
      this.clearElementListeners();
      this.rootSessionId = undefined;
      this.sessions = [];
      this.sharedInputValue = '';
      this.addingChat = null;
      this.isSending = false;
      if (scope?.accountId)
        this.getSessions(scope).catch(() => {
          if (scope.isCurrent())
            console.warn('AI playground history could not be loaded.');
        });
    }
  );

  private readonly getSessions = async (scope: AIChatRequestScope) => {
    if (!scope.isCurrent()) return;
    const doc = this.doc;
    const sessions =
      (await scope.request.getSessions(
        doc.workspace.id,
        doc.id,
        { action: false },
        scope.signal
      )) || [];
    if (!scope.isCurrent()) return;
    const rootSession = sessions?.findLast(session => !session.parentSessionId);
    if (!rootSession) {
      const created = await this.forkSession(scope);
      if (!scope.isCurrent()) return;
      if (created) {
        this.rootSessionId = created.sessionId;
        const forkSession = await this.forkSession(scope, created.sessionId);
        if (forkSession && scope.isCurrent()) {
          this.sessions = [forkSession];
        }
      }
    } else {
      this.rootSessionId = rootSession.sessionId;
      const childSessions = sessions.filter(
        session => session.parentSessionId === rootSession.sessionId
      );
      if (childSessions.length > 0) {
        this.sessions = childSessions;
      } else {
        const forkSession = await this.forkSession(
          scope,
          rootSession.sessionId
        );
        if (forkSession && scope.isCurrent()) {
          this.sessions = [forkSession];
        }
      }
    }
  };

  private readonly forkSession = async (
    scope: AIChatRequestScope,
    parentSessionId?: string
  ) => {
    if (!scope.isCurrent()) return;
    const session = await new PlaygroundAIChatSessionStrategy().createSession(
      {
        kind: 'playground',
        workspaceId: this.doc.workspace.id,
        docId: this.doc.id,
        parentSessionId,
      },
      scope.request,
      {},
      scope.signal
    );
    return scope.isCurrent() ? (session ?? undefined) : undefined;
  };

  private readonly addChat = async () => {
    const scope = this.scopeController.capture();
    if (!scope?.accountId || !this.rootSessionId) {
      return;
    }
    if (this.addingChat) return this.addingChat;
    const pending = this.forkSession(scope, this.rootSessionId)
      .then(forkSession => {
        if (forkSession && scope.isCurrent())
          this.sessions = [...this.sessions, forkSession];
      })
      .catch(() => {
        if (scope.isCurrent())
          console.warn('AI playground chat could not be added.');
      });
    this.addingChat = pending;
    try {
      await pending;
    } finally {
      if (this.addingChat === pending) this.addingChat = null;
    }
  };

  private clearElementListeners() {
    for (const dispose of this.elementListeners.values()) dispose();
    this.elementListeners.clear();
  }

  private pruneElementListeners() {
    for (const [element, dispose] of this.elementListeners) {
      if (this.contains(element)) continue;
      dispose();
      this.elementListeners.delete(element);
    }
  }

  private setupTextareaSync() {
    const observer = new MutationObserver(() => {
      this.pruneElementListeners();
      this.syncAllTextareas();
      this.syncAllSendButtons();
    });
    observer.observe(this, {
      childList: true,
      subtree: true,
    });
    this._disposables.add(() => {
      observer.disconnect();
      this.clearElementListeners();
    });
    this.syncAllTextareas();
    this.syncAllSendButtons();
  }

  private syncAllTextareas() {
    const textareas = this.getAllTextareas();
    textareas.forEach(textarea => {
      this.setupTextareaListeners(textarea);
    });
  }

  private getAllTextareas(): HTMLTextAreaElement[] {
    return Array.from(
      this.querySelectorAll(
        'ai-chat-input textarea[data-testid="chat-panel-input"]'
      )
    ) as HTMLTextAreaElement[];
  }

  private setupTextareaListeners(textarea: HTMLTextAreaElement) {
    if (this.elementListeners.has(textarea)) return;
    const scope = this.scopeController.capture();
    if (!scope?.accountId) return;
    let pasteTimer: ReturnType<typeof setTimeout> | undefined;

    textarea.dataset.synced = 'true';

    const handleInput = (event: Event) => {
      if (this.isUpdatingTextareas || !scope.isCurrent()) return;

      const target = event.target as HTMLTextAreaElement;
      const newValue = target.value;

      if (newValue !== this.sharedInputValue) {
        this.sharedInputValue = newValue;
        this.updateOtherTextareas(target, newValue);
      }
    };

    // paste need delay to ensure the content is fully processed
    const handlePaste = (event: ClipboardEvent) => {
      if (this.isUpdatingTextareas || !scope.isCurrent()) return;

      const target = event.target as HTMLTextAreaElement;
      clearTimeout(pasteTimer);
      pasteTimer = setTimeout(() => {
        if (!scope.isCurrent() || !this.contains(target)) return;
        const newValue = target.value;
        if (newValue !== this.sharedInputValue) {
          this.sharedInputValue = newValue;
          this.updateOtherTextareas(target, newValue);
        }
      }, 0);
    };

    textarea.addEventListener('input', handleInput);
    textarea.addEventListener('paste', handlePaste);

    this.elementListeners.set(textarea, () => {
      clearTimeout(pasteTimer);
      delete textarea.dataset.synced;
      textarea.removeEventListener('input', handleInput);
      textarea.removeEventListener('paste', handlePaste);
    });
  }

  private updateOtherTextareas(
    sourceTextarea: HTMLTextAreaElement,
    newValue: string
  ) {
    this.isUpdatingTextareas = true;

    const textareas = this.getAllTextareas();
    textareas.forEach(textarea => {
      if (textarea !== sourceTextarea && textarea.value !== newValue) {
        textarea.value = newValue;
        this.triggerInputEvent(textarea);
      }
    });

    this.isUpdatingTextareas = false;
  }

  private triggerInputEvent(textarea: HTMLTextAreaElement) {
    const inputEvent = new Event('input', { bubbles: true });
    textarea.dispatchEvent(inputEvent);
  }

  private syncAllSendButtons() {
    const sendButtons = this.getAllSendButtons();
    sendButtons.forEach(button => {
      this.setupSendButtonListener(button);
    });
  }

  private getAllSendButtons(): HTMLElement[] {
    return Array.from(
      this.querySelectorAll('[data-testid="chat-panel-send"]')
    ) as HTMLElement[];
  }

  private setupSendButtonListener(button: HTMLElement) {
    if (this.elementListeners.has(button)) return;
    const scope = this.scopeController.capture();
    if (!scope?.accountId) return;

    button.dataset.syncSetup = 'true';

    const handleSendClick = async (_event: MouseEvent) => {
      if (this.isSending || !scope.isCurrent()) {
        return;
      }
      this.isSending = true;
      try {
        await this.triggerOtherSendButtons(button);
      } finally {
        if (scope.isCurrent()) this.isSending = false;
      }
    };

    // oxlint-disable-next-line typescript/no-misused-promises
    button.addEventListener('click', handleSendClick);

    this.elementListeners.set(button, () => {
      delete button.dataset.syncSetup;
      // oxlint-disable-next-line typescript/no-misused-promises
      button.removeEventListener('click', handleSendClick);
    });
  }

  private async triggerOtherSendButtons(sourceButton: HTMLElement) {
    const allSendButtons = this.getAllSendButtons();
    const otherButtons = allSendButtons.filter(
      button => button !== sourceButton
    );

    const clickPromises = otherButtons.map(async button => {
      try {
        const clickEvent = new MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          view: window,
        });

        button.dispatchEvent(clickEvent);
      } catch {
        console.warn('AI playground message could not be sent.');
      }
    });

    await Promise.allSettled(clickPromises);
  }

  override connectedCallback() {
    super.connectedCallback();
    this.setupTextareaSync();
  }

  override render() {
    return html`
      <div class="playground-content">
        ${repeat(
          this.sessions,
          session => session.sessionId,
          session => html`
            <div class="playground-chat-item">
              <playground-chat
                .host=${this.host}
                .doc=${this.doc}
                .session=${session}
                .reasoningConfig=${this.reasoningConfig}
                .playgroundConfig=${this.playgroundConfig}
                .appSidebarConfig=${this.appSidebarConfig}
                .searchMenuConfig=${this.searchMenuConfig}
                .docDisplayConfig=${this.docDisplayConfig}
                .extensions=${this.extensions}
                .serverService=${this.serverService}
                .affineFeatureFlagService=${this.affineFeatureFlagService}
                .affineThemeService=${this.affineThemeService}
                .notificationService=${this.notificationService}
                .aiToolsConfigService=${this.aiToolsConfigService}
                .aiModelService=${this.aiModelService}
                .affineWorkspaceDialogService=${
                  this.affineWorkspaceDialogService
                }
                .subscriptionService=${this.subscriptionService}
                .addChat=${this.addChat}
              ></playground-chat>
            </div>
          `
        )}
      </div>
    `;
  }
}
