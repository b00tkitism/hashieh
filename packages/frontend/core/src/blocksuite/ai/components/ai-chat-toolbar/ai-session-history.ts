import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { I18n } from '@affine/i18n';
import { WithDisposable } from '@blocksuite/affine/global/lit';
import { scrollbarStyle } from '@blocksuite/affine/shared/styles';
import { unsafeCSSVar, unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { CloseIcon, DeleteIcon } from '@blocksuite/icons/lit';
import { css, html, nothing } from 'lit';
import { property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { DocDisplayConfig } from '../ai-chat-chips';

interface GroupedSessions {
  today: BlockSuitePresets.AIRecentSession[];
  last7Days: BlockSuitePresets.AIRecentSession[];
  last30Days: BlockSuitePresets.AIRecentSession[];
  older: BlockSuitePresets.AIRecentSession[];
}

type HistorySessionWithMessages = BlockSuitePresets.AIRecentSession &
  Partial<Pick<CopilotChatHistoryFragment, 'messages'>>;

const TITLE_MAX_LENGTH = 28;

function truncateSessionTitle(text: string) {
  if (text.length <= TITLE_MAX_LENGTH) return text;
  return `${text.slice(0, TITLE_MAX_LENGTH).trimEnd()}…`;
}

function deriveSessionTitle(session: HistorySessionWithMessages) {
  const explicit = session.title?.trim();
  if (explicit) return truncateSessionTitle(explicit);
  const firstUserMessage = session.messages?.find(
    message => message.role === 'user'
  );
  const raw = firstUserMessage?.content?.trim();
  if (!raw) return I18n['com.affine.ai.chat-panel.new-chat']();
  const newlineIdx = raw.indexOf('\n');
  return truncateSessionTitle(
    newlineIdx === -1 ? raw : raw.slice(0, newlineIdx)
  );
}

export class AISessionHistory extends WithDisposable(ShadowlessElement) {
  static override styles = css`
    .ai-session-history {
      box-sizing: border-box;
      width: min(360px, calc(100vw - 16px));
      max-height: min(440px, calc(100dvh - 16px));
      padding: 12px 8px;
      display: flex;
      flex-direction: column;
      overflow: hidden;
      border: 0.5px solid ${unsafeCSSVarV2('layer/insideBorder/border')};
      border-radius: 4px;
      background: ${unsafeCSSVarV2('layer/background/overlayPanel')};
      box-shadow: ${unsafeCSSVar('overlayPanelShadow')};

      button {
        border: none;
        background: transparent;
        color: inherit;
        font: inherit;
        cursor: pointer;
        border-radius: 4px;
        min-height: 32px;
      }

      button:hover {
        background: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
      }

      .history-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-shrink: 0;
        font-weight: 600;
        padding-inline-start: 4px;
      }

      .history-close {
        display: grid;
        place-items: center;
        min-width: 32px;
      }

      .history-close svg {
        width: 16px;
        height: 16px;
      }

      .history-body {
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .loading-container,
      .empty-container,
      .error-container {
        display: flex;
        flex-direction: column;
        gap: 12px;
        align-items: center;
        justify-content: center;
        min-height: 160px;
        padding: 16px;
        text-align: center;
      }

      .loading-title,
      .empty-title {
        font-weight: 600;
        font-size: var(--affine-font-sm);
        color: var(--affine-text-secondary-color);
      }

      .ai-session-group {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .ai-session-group-title {
        font-size: 12px;
        font-weight: 400;
        line-height: 20px;
        height: 20px;
        color: ${unsafeCSSVarV2('text/secondary')};
      }

      .ai-session-item {
        display: flex;
        align-items: center;
        gap: 4px;
        border-radius: 4px;
      }

      .ai-session-title[aria-current='true'] {
        color: ${unsafeCSSVarV2('text/emphasis')};
      }

      .ai-session-title {
        flex: 1;
        min-width: 0;
        text-align: start;
        font-size: 12px;
        font-weight: 400;
        line-height: 20px;
        padding: 2px 4px;
        color: ${unsafeCSSVarV2('text/primary')};
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .ai-session-doc {
        display: flex;
        max-width: 100px;
        padding: 2px;
        align-items: center;
        gap: 4px;
        border-radius: 2px;
        cursor: pointer;

        svg {
          width: 16px;
          height: 16px;
          color: ${unsafeCSSVarV2('icon/primary')};
        }

        .doc-title {
          font-size: 12px;
          font-weight: 400;
          line-height: 20px;
          color: ${unsafeCSSVarV2('text/secondary')};
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
        }
      }

      .ai-session-item-delete {
        display: flex;
        align-items: center;
        justify-content: center;
        min-width: 32px;
        flex-shrink: 0;
        border-radius: 2px;
        padding: 2px;

        svg {
          width: 16px;
          height: 16px;
          color: ${unsafeCSSVarV2('icon/primary')};
        }
      }

      @media (pointer: coarse), (max-width: 720px) {
        button,
        .history-close,
        .ai-session-item-delete {
          min-width: 44px;
          min-height: 44px;
        }
      }
    }

    ${scrollbarStyle('.history-body')}
  `;

  @property({ attribute: false })
  accessor session!: CopilotChatHistoryFragment | null | undefined;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @property({ attribute: false })
  accessor recentSessions: BlockSuitePresets.AIRecentSession[] = [];

  @property({ attribute: false })
  accessor currentDocSessions: BlockSuitePresets.AIRecentSession[] = [];

  @property({ attribute: false })
  accessor loading = false;

  @property({ attribute: false })
  accessor error = false;

  @property({ attribute: false })
  accessor onRetry: (() => void) | undefined;

  @property({ attribute: false })
  accessor onClose: (() => void) | undefined;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor onSessionClick!: (sessionId: string) => void;

  @property({ attribute: false })
  accessor onSessionDelete!: (
    session: BlockSuitePresets.AIRecentSession
  ) => void;

  @property({ attribute: false })
  accessor onDocClick!: (docId: string, sessionId: string) => void;

  private previousFocus: Element | null = null;

  protected override willUpdate() {
    const root = this.getRootNode();
    const focused =
      root instanceof ShadowRoot ? root.activeElement : document.activeElement;
    this.previousFocus = focused && this.contains(focused) ? focused : null;
  }

  protected override updated() {
    const previous = this.previousFocus;
    this.previousFocus = null;
    if (!previous || previous.isConnected) return;
    const root = this.getRootNode();
    if (
      document.activeElement === document.body ||
      (root instanceof ShadowRoot &&
        document.activeElement === root.host &&
        !root.activeElement)
    ) {
      this.querySelector<HTMLElement>('[role="dialog"]')?.focus({
        preventScroll: true,
      });
    }
  }

  private groupSessionsByTime(
    sessions: BlockSuitePresets.AIRecentSession[]
  ): GroupedSessions {
    const now = new Date();
    const todayStart = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate()
    );
    const last7DaysStart = new Date(
      todayStart.getTime() - 6 * 24 * 60 * 60 * 1000
    );
    const last30DaysStart = new Date(
      todayStart.getTime() - 29 * 24 * 60 * 60 * 1000
    );

    const grouped: GroupedSessions = {
      today: [],
      last7Days: [],
      last30Days: [],
      older: [],
    };

    sessions.forEach(session => {
      const updatedAt = new Date(session.updatedAt);

      if (updatedAt >= todayStart) {
        grouped.today.push(session);
      } else if (updatedAt >= last7DaysStart) {
        grouped.last7Days.push(session);
      } else if (updatedAt >= last30DaysStart) {
        grouped.last30Days.push(session);
      } else {
        grouped.older.push(session);
      }
    });

    // Sort each group by updatedAt in descending order (newest first)
    (Object.keys(grouped) as Array<keyof GroupedSessions>).forEach(key => {
      grouped[key].sort(
        (a, b) =>
          new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
      );
    });

    return grouped;
  }

  private renderSessionGroup(
    title: string,
    sessions: BlockSuitePresets.AIRecentSession[]
  ) {
    if (sessions.length === 0) {
      return nothing;
    }
    return html`
      <div class="ai-session-group">
        <div class="ai-session-group-title">${title}</div>
        ${repeat(
          sessions,
          session => session.sessionId,
          session => {
            const sessionTitle = deriveSessionTitle(session);
            return html`
              <div class="ai-session-item" data-session-id=${session.sessionId}>
                <button
                  type="button"
                  class="ai-session-title"
                  dir="auto"
                  aria-current=${
                    this.session?.sessionId === session.sessionId
                      ? 'true'
                      : nothing
                  }
                  @click=${() => {
                    if (session.docId)
                      this.onDocClick(session.docId, session.sessionId);
                    else this.onSessionClick(session.sessionId);
                  }}
                >
                  ${sessionTitle}
                </button>
                ${
                  session.docId
                    ? this.renderSessionDoc(session.docId, session.sessionId)
                    : nothing
                }
                <button
                  type="button"
                  class="ai-session-item-delete"
                  aria-label=${I18n['com.affine.ai.chat-panel.delete-chat']({
                    title: sessionTitle,
                  })}
                  @click=${() => {
                    this.onSessionDelete(session);
                  }}
                >
                  ${DeleteIcon()}
                </button>
              </div>
            `;
          }
        )}
      </div>
    `;
  }

  private renderSessionDoc(docId: string, sessionId: string) {
    const getIcon = this.docDisplayConfig.getIcon(docId);
    const docIcon = typeof getIcon === 'function' ? getIcon() : getIcon;
    const title = this.docDisplayConfig.getTitle(docId);
    return html`<button
      type="button"
      class="ai-session-doc"
      aria-label=${I18n['com.affine.ai.chat-panel.open-doc']({ title })}
      @click=${() => {
        this.onDocClick(docId, sessionId);
      }}
    >
      ${docIcon}
      <span class="doc-title" dir="auto">${title}</span>
    </button>`;
  }

  private renderLoading() {
    return html`
      <div class="loading-container" role="status">
        <div class="loading-title">
          ${I18n['com.affine.ai.chat-panel.loading-history']()}
        </div>
      </div>
    `;
  }

  private renderEmpty() {
    return html`
      <div class="empty-container" role="status">
        <div class="empty-title">
          ${I18n['com.affine.ai.chat-panel.empty-history']()}
        </div>
      </div>
    `;
  }

  private renderHistory() {
    if (this.loading) {
      return this.renderLoading();
    }
    if (this.error) {
      return html`<div class="error-container">
        <p role="alert" dir="auto">
          ${I18n['com.affine.ai.chat-panel.history-unavailable']()}
        </p>
        <button type="button" @click=${() => this.onRetry?.()}>
          ${I18n['com.affine.ai.error.retry']()}
        </button>
      </div>`;
    }

    const currentDocSessions = this.currentDocSessions;
    const currentDocSessionIds = new Set(
      currentDocSessions.map(session => session.sessionId)
    );
    const otherSessions = this.recentSessions.filter(
      session =>
        !currentDocSessionIds.has(session.sessionId) &&
        (!this.docId || session.docId !== this.docId)
    );

    if (currentDocSessions.length === 0 && otherSessions.length === 0) {
      return this.renderEmpty();
    }

    const groupedSessions = this.groupSessionsByTime(otherSessions);
    return html`
      ${this.renderSessionGroup(
        I18n['com.affine.ai.chat-panel.current-document'](),
        currentDocSessions
      )}
      ${this.renderSessionGroup(
        I18n['com.affine.today'](),
        groupedSessions.today
      )}
      ${this.renderSessionGroup(
        I18n['com.affine.ai.chat-panel.last-7-days'](),
        groupedSessions.last7Days
      )}
      ${this.renderSessionGroup(
        I18n['com.affine.ai.chat-panel.last-30-days'](),
        groupedSessions.last30Days
      )}
      ${this.renderSessionGroup(
        I18n['com.affine.ai.chat-panel.older'](),
        groupedSessions.older
      )}
    `;
  }

  override render() {
    return html`
      <div
        class="ai-session-history"
        role="dialog"
        aria-label=${I18n['com.affine.ai.chat-panel.history']()}
        tabindex="-1"
        @keydown=${(event: KeyboardEvent) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.isComposing && !event.repeat) this.onClose?.();
        }}
      >
        <div class="history-header">
          <span>${I18n['com.affine.ai.chat-panel.history']()}</span>
          <button
            type="button"
            class="history-close"
            aria-label=${I18n['com.affine.ai.chat-panel.close-history']()}
            @click=${() => this.onClose?.()}
          >
            ${CloseIcon()}
          </button>
        </div>
        <div class="history-body">${this.renderHistory()}</div>
      </div>
    `;
  }
}
