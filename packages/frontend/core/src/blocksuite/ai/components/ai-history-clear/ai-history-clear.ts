import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { WithDisposable } from '@blocksuite/affine/global/lit';
import { type NotificationService } from '@blocksuite/affine/shared/services';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { ShadowlessElement } from '@blocksuite/affine/std';
import type { Store } from '@blocksuite/affine/store';
import { css, html } from 'lit';
import { property, state } from 'lit/decorators.js';

import type { AIChatRuntime } from '../../runtime/chat';
import type { ChatContextValue } from '../ai-chat-content';

export class AIHistoryClear extends WithDisposable(ShadowlessElement) {
  @property({ attribute: false })
  accessor chatContextValue!: ChatContextValue;

  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor notificationService!: NotificationService;

  @property({ attribute: false })
  accessor doc!: Store;

  @property({ attribute: false })
  accessor runtime: AIChatRuntime | null | undefined;

  @state()
  private accessor pending = false;

  @property({ attribute: false })
  accessor onHistoryCleared!: () => void | Promise<void>;

  @property({ attribute: false })
  accessor onClearHistory!: (sessionIds: string[]) => Promise<void> | void;

  static override styles = css`
    .chat-history-clear {
      background: transparent;
      border: 0;
      font: inherit;
      min-width: 44px;
      min-height: 44px;
      cursor: pointer;
      color: ${unsafeCSSVarV2('icon/primary')};
    }
    .chat-history-clear:disabled {
      cursor: not-allowed;
      color: ${unsafeCSSVarV2('icon/secondary')};
    }
  `;

  private get _isHistoryClearDisabled() {
    return (
      this.chatContextValue.status === 'loading' ||
      this.chatContextValue.status === 'transmitting' ||
      !this.chatContextValue.messages.length ||
      !this.runtime ||
      !this.session
    );
  }

  private readonly _cleanupHistories = async () => {
    if (
      this.pending ||
      this._isHistoryClearDisabled ||
      !this.session ||
      !this.runtime
    ) {
      return;
    }
    const sessionId = this.session.sessionId;
    const runtime = this.runtime;
    const capturedScope = runtime.captureScope();
    const doc = this.doc;
    const messages = this.chatContextValue.messages;
    const onClearHistory = this.onClearHistory;
    const onHistoryCleared = this.onHistoryCleared;
    const notification = this.notificationService;
    const isCurrent = () =>
      this.isConnected &&
      this.doc === doc &&
      this.runtime === runtime &&
      capturedScope();
    this.pending = true;
    try {
      const confirm = await this.notificationService.confirm({
        title: 'Clear History',
        message:
          'Are you sure you want to clear all history? This action will permanently delete all content, including all chat logs and data, and cannot be undone.',
        confirmText: 'Confirm',
        cancelText: 'Cancel',
      });

      if (
        confirm &&
        isCurrent() &&
        this.session?.sessionId === sessionId &&
        this.chatContextValue.messages === messages &&
        !this._isHistoryClearDisabled
      ) {
        const actionIds = messages
          .filter(item => 'sessionId' in item)
          .map(item => item.sessionId);
        await onClearHistory([
          ...(sessionId ? [sessionId] : []),
          ...(actionIds || []),
        ]);
        if (
          !isCurrent() ||
          (this.session && this.session.sessionId !== sessionId)
        )
          return;
        await onHistoryCleared?.();
        if (isCurrent()) notification.toast('History cleared');
      }
    } catch {
      if (isCurrent()) notification.toast('Failed to clear history');
    } finally {
      this.pending = false;
    }
  };

  override render() {
    return html`
      <button
        type="button"
        class="chat-history-clear"
        aria-label="Clear chat history"
        ?disabled=${this.pending || this._isHistoryClearDisabled}
        @click=${this._cleanupHistories}
        data-testid="chat-panel-clear"
      >
        Clear
      </button>
    `;
  }
}
