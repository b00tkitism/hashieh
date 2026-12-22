import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { I18n } from '@affine/i18n';
import { createLitPortal } from '@blocksuite/affine/components/portal';
import { WithDisposable } from '@blocksuite/affine/global/lit';
import type { NotificationService } from '@blocksuite/affine/shared/services';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { ShadowlessElement } from '@blocksuite/affine/std';
import {
  HistoryIcon,
  PinedIcon,
  PinIcon,
  PlusIcon,
} from '@blocksuite/icons/lit';
import { flip, offset, shift } from '@floating-ui/dom';
import { css, html, type PropertyValues } from 'lit';
import { property, query, state } from 'lit/decorators.js';

import type { AIChatRuntime, AIChatSnapshot } from '../../runtime/chat';
import type { DocDisplayConfig } from '../ai-chat-chips';
import { AISessionHistory } from './ai-session-history';

export class AIChatToolbar extends WithDisposable(ShadowlessElement) {
  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor runtime!: AIChatRuntime;

  @property({ attribute: false })
  accessor runtimeSnapshot!: AIChatSnapshot;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @property({ attribute: false })
  accessor onOpenDoc!: (docId: string, sessionId: string) => void;

  @property({ attribute: false })
  accessor onSessionDelete!: (
    session: BlockSuitePresets.AIRecentSession
  ) => void;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor onHistoryOpen:
    | ((close: () => void) => (() => void) | undefined)
    | undefined;

  @state()
  private accessor historyOpen = false;

  @query('.history-button')
  accessor historyButton!: HTMLButtonElement;

  private abortController: AbortController | null = null;
  private historyRuntime: AIChatRuntime | undefined;

  protected override willUpdate(changed: PropertyValues) {
    if (changed.has('runtime') && this.historyRuntime !== this.runtime) {
      this.closeHistoryMenu();
    }
  }

  override disconnectedCallback() {
    this.closeHistoryMenu();
    super.disconnectedCallback();
  }

  get isGenerating() {
    const status = this.runtimeSnapshot.status;
    return status === 'transmitting' || status === 'loading';
  }

  get canCreateNewSession() {
    return this.runtimeSnapshot.uiPolicy.canCreateNewSession;
  }

  static override styles = css`
    .ai-chat-toolbar {
      display: flex;
      gap: 8px;
      align-items: center;

      .chat-toolbar-icon {
        cursor: pointer;
        display: flex;
        justify-content: center;
        align-items: center;
        width: 24px;
        height: 24px;
        border: none;
        padding: 0;
        background: transparent;
        border-radius: 4px;
        &:hover {
          background-color: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
        }

        svg {
          width: 16px;
          height: 16px;
          color: ${unsafeCSSVarV2('icon/primary')};
        }

        &[data-disabled='true'] {
          cursor: not-allowed;
        }
      }
    }
  `;

  override render() {
    const pinned = this.session?.pinned;
    const pinLabel = pinned
      ? I18n['com.affine.ai.chat-panel.unpin']()
      : I18n['com.affine.ai.chat-panel.pin']();
    const pinDisabled =
      this.isGenerating || !this.runtimeSnapshot.uiPolicy.canPinActiveSession;
    return html`
      <div class="ai-chat-toolbar">
        ${
          this.canCreateNewSession
            ? html` <button
                type="button"
                class="chat-toolbar-icon"
                aria-label=${I18n['com.affine.ai.chat-panel.new-chat']()}
                @click=${this.onPlusClick}
                data-testid="ai-panel-new-chat"
              >
                ${PlusIcon()}
                <affine-tooltip
                  >${I18n['com.affine.ai.chat-panel.new-chat']()}</affine-tooltip
                >
              </button>`
            : null
        }
        <button
          type="button"
          class="chat-toolbar-icon"
          aria-label=${pinLabel}
          aria-pressed=${!!pinned}
          ?disabled=${pinDisabled}
          @click=${this.onPinClick}
          data-pinned=${!!pinned}
          data-disabled=${pinDisabled}
          data-testid="ai-panel-pin-chat"
        >
          ${pinned ? PinedIcon() : PinIcon()}
          <affine-tooltip> ${pinLabel} </affine-tooltip>
        </button>
        <button
          type="button"
          class="chat-toolbar-icon history-button"
          aria-label=${I18n['com.affine.ai.chat-panel.history']()}
          aria-haspopup="dialog"
          aria-expanded=${this.historyOpen}
          @click=${this.toggleHistoryMenu}
          data-testid="ai-panel-chat-history"
        >
          ${HistoryIcon()}
          ${this.historyOpen ? null : html`<affine-tooltip>${I18n['com.affine.ai.chat-panel.history']()}</affine-tooltip>`}
        </button>
      </div>
    `;
  }

  private readonly onPinClick = async () => {
    if (this.isGenerating) {
      this.notificationService.toast(
        'Cannot pin a chat while generating an answer'
      );
      return;
    }
    await this.runtime.dispatch({ type: 'togglePinActiveSession' });
  };

  private readonly unpinConfirm = async () => {
    const runtime = this.runtime;
    const snapshot = runtime.getSnapshot();
    const isScopeCurrent = runtime.captureScope();
    const isCurrent = () =>
      this.isConnected &&
      this.runtime === runtime &&
      isScopeCurrent() &&
      runtime.getSnapshot().activeSessionId === snapshot.activeSessionId;
    if (this.session && this.session.pinned) {
      try {
        const confirm = await this.notificationService.confirm({
          title: 'Switch Chat? Current chat is pinned',
          message:
            'Switching will unpinned the current chat. This will change the active chat panel, allowing you to navigate between different conversation histories.',
          confirmText: 'Switch Chat',
          cancelText: 'Cancel',
        });
        if (!confirm || !isCurrent()) {
          return false;
        }
        await runtime.dispatch({ type: 'togglePinActiveSession' });
      } catch {
        this.notificationService.toast('Failed to unpin the chat');
        return false;
      }
    }
    return isCurrent();
  };

  private readonly onPlusClick = async () => {
    const confirm = await this.unpinConfirm();
    if (confirm) {
      await this.runtime.dispatch({ type: 'createNewSession' });
    }
  };

  private readonly onSessionClick = async (sessionId: string) => {
    if (this.session?.sessionId === sessionId) {
      this.notificationService.toast('You are already in this chat');
      return;
    }
    const confirm = await this.unpinConfirm();
    if (confirm) {
      await this.runtime.dispatch({
        type: 'openSession',
        sessionId,
      });
      this.closeHistoryMenu();
    }
  };

  private readonly onDocClick = (docId: string, sessionId: string) => {
    if (this.docId === docId && this.session?.sessionId === sessionId) {
      this.notificationService.toast('You are already in this chat');
      return;
    }
    this.onOpenDoc(docId, sessionId);
    this.closeHistoryMenu();
  };

  private readonly toggleHistoryMenu = async () => {
    if (this.abortController) {
      this.abortController.abort();
      return;
    }

    const controller = new AbortController();
    const runtime = this.runtime;
    const isScopeCurrent = runtime.captureScope();
    const history = new AISessionHistory();
    let portal: HTMLElement | undefined;
    let unsubscribe: (() => void) | undefined;
    let unregister: (() => void) | undefined;
    let focusFrame: number | undefined;
    this.historyRuntime = runtime;
    this.abortController = controller;
    this.historyOpen = true;
    controller.signal.addEventListener(
      'abort',
      () => {
        unsubscribe?.();
        unregister?.();
        if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
        if (this.abortController === controller) {
          this.abortController = null;
          this.historyRuntime = undefined;
          this.historyOpen = false;
        }
        if (portal && document.activeElement === portal && this.isConnected) {
          this.historyButton.focus({ preventScroll: true });
        }
      },
      { once: true }
    );
    const refresh = async () => {
      if (controller.signal.aborted) return;
      try {
        await runtime.dispatch({
          type: 'refreshHistory',
          signal: controller.signal,
        });
      } catch {
        if (!controller.signal.aborted) {
          history.loading = false;
          history.error = true;
        }
      }
    };
    const updateHistory = () => {
      const snapshot = runtime.getSnapshot();
      if (this.runtime !== runtime || !isScopeCurrent()) {
        controller.abort();
        return;
      }
      history.session = snapshot.sessions.find(
        session => session.sessionId === snapshot.activeSessionId
      );
      history.currentDocSessions = snapshot.history.currentDoc;
      history.recentSessions = snapshot.history.recent;
      history.loading = snapshot.history.loading;
      history.error = !!snapshot.history.error;
    };
    history.docId = this.docId;
    history.docDisplayConfig = this.docDisplayConfig;
    history.onSessionClick = sessionId => {
      this.onSessionClick(sessionId).catch(() => {
        if (!controller.signal.aborted) {
          this.notificationService.toast(
            I18n['com.affine.ai.chat-panel.history-unavailable']()
          );
        }
      });
    };
    history.onSessionDelete = this.onSessionDelete;
    history.onDocClick = this.onDocClick;
    history.onRetry = () => void refresh();
    history.onClose = () => controller.abort();
    history.loading = true;
    portal = createLitPortal({
      template: html`${history}`,
      portalStyles: {
        zIndex: 'var(--affine-z-index-popover)',
      },
      container: document.body,
      computePosition: {
        referenceElement: this.historyButton,
        placement: 'bottom-end',
        middleware: [
          offset({ crossAxis: 0, mainAxis: 5 }),
          flip(),
          shift({ padding: 8 }),
        ],
        autoUpdate: { animationFrame: true },
      },
      abortController: controller,
      closeOnClickAway: true,
    }).portal;
    if (controller.signal.aborted) return;
    unsubscribe = runtime.subscribe(updateHistory);
    unregister = this.onHistoryOpen?.(() => controller.abort());
    if (controller.signal.aborted) {
      unregister?.();
      return;
    }
    void history.updateComplete
      .then(() => {
        if (controller.signal.aborted) return;
        focusFrame = requestAnimationFrame(() => {
          if (
            !controller.signal.aborted &&
            (document.activeElement === this.historyButton ||
              document.activeElement === document.body)
          ) {
            history
              .querySelector<HTMLElement>('[role="dialog"]')
              ?.focus({ preventScroll: true });
          }
        });
      })
      .catch(() => controller.abort());
    await refresh();
  };

  public closeHistoryMenu() {
    this.abortController?.abort();
  }
}
