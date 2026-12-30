import type { CopilotChatHistoryFragment } from '@affine/graphql';
import { I18n } from '@affine/i18n';
import { WithDisposable } from '@blocksuite/affine/global/lit';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { CloseIcon } from '@blocksuite/icons/lit';
import { css, html, nothing, type PropertyValues } from 'lit';
import { property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { AIChatRuntime, AIChatSnapshot } from '../../runtime/chat';

const TITLE_MAX_LENGTH = 28;

type RenderTabItem =
  | { kind: 'draft' }
  | { kind: 'session'; session: CopilotChatHistoryFragment };

function truncate(text: string): string {
  if (text.length <= TITLE_MAX_LENGTH) return text;
  return `${text.slice(0, TITLE_MAX_LENGTH).trimEnd()}…`;
}

function deriveTabTitle(session: CopilotChatHistoryFragment): string {
  const explicit = session.title?.trim();
  if (explicit) return truncate(explicit);
  const firstUserMessage = session.messages?.find(m => m.role === 'user');
  const raw = firstUserMessage?.content?.trim();
  if (!raw) return I18n['com.affine.ai.chat-panel.new-chat']();
  const newlineIdx = raw.indexOf('\n');
  return truncate(newlineIdx === -1 ? raw : raw.slice(0, newlineIdx));
}

export class AIChatTabs extends WithDisposable(ShadowlessElement) {
  @property({ attribute: false })
  accessor runtimeSnapshot: AIChatSnapshot | null | undefined;

  @property({ attribute: false })
  accessor runtime!: AIChatRuntime;

  private closingButton: HTMLElement | null = null;

  override disconnectedCallback() {
    this.closingButton = null;
    super.disconnectedCallback();
  }

  static override styles = css`
    ai-chat-tabs {
      display: flex;
      align-items: center;
      width: 100%;
      min-width: 0;
      height: 100%;
      overflow: hidden;
    }

    .ai-chat-tabs {
      display: flex;
      align-items: center;
      gap: 4px;
      width: 100%;
      min-width: 0;
      height: 100%;
    }

    .tabs-scroll {
      display: flex;
      align-items: center;
      gap: 4px;
      flex: 1;
      min-width: 0;
      overflow-x: auto;
      scrollbar-width: none;
    }
    .tabs-scroll::-webkit-scrollbar {
      display: none;
    }

    .tab {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
      max-width: 180px;
      min-height: 26px;
      border-radius: 6px;
      color: ${unsafeCSSVarV2('text/secondary')};
      font-size: 12px;
      font-weight: 500;
      user-select: none;
      transition: background-color 0.15s ease;
    }

    .tab:hover {
      background-color: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
      color: ${unsafeCSSVarV2('text/primary')};
    }

    .tab[data-active='true'] {
      background-color: ${unsafeCSSVarV2('layer/background/secondary')};
      color: ${unsafeCSSVarV2('text/primary')};
    }

    .tab[data-kind='draft'] {
      padding: 0 10px;
    }

    .tab-title {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      min-width: 0;
    }

    .tab-select {
      border: none;
      background: transparent;
      color: inherit;
      font: inherit;
      cursor: pointer;
      padding: 6px 8px;
      border-radius: 4px;
    }

    .tab-close {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 24px;
      min-height: 26px;
      border: none;
      padding: 0;
      border-radius: 3px;
      background: transparent;
      color: inherit;
      cursor: pointer;
      opacity: 0.6;
    }
    .tab-close:hover {
      opacity: 1;
      background-color: ${unsafeCSSVarV2('layer/background/hoverOverlay')};
    }
    .tab-close svg {
      width: 12px;
      height: 12px;
    }
  `;

  override render() {
    const items = this._getRenderItems();
    if (!items.length) return html``;
    return html`
      <div class="ai-chat-tabs" data-testid="ai-chat-tabs">
        <div class="tabs-scroll" @wheel=${this._handleWheel}>
          ${repeat(
            items,
            item => (item.kind === 'draft' ? 'draft' : item.session.sessionId),
            item =>
              item.kind === 'draft'
                ? this._renderDraftTab()
                : this._renderTab(item.session)
          )}
        </div>
      </div>
    `;
  }

  private _getRenderItems(): RenderTabItem[] {
    const snapshot = this.runtimeSnapshot;
    if (!snapshot) return [];
    const sessions = new Map(
      snapshot.sessions.map(session => [session.sessionId, session])
    );
    const items: RenderTabItem[] = [];
    for (const tab of snapshot.tabs) {
      if (tab.kind === 'draft') {
        if (snapshot.uiPolicy.showDraftTab) {
          items.push({ kind: 'draft' });
        }
        continue;
      }
      const session = sessions.get(tab.sessionId);
      if (session) {
        items.push({ kind: 'session', session });
      }
    }
    return items;
  }

  private readonly _handleWheel = (e: WheelEvent) => {
    const el = e.currentTarget as HTMLElement;
    if (el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    }
  };

  private _renderTab(session: CopilotChatHistoryFragment) {
    const active = session.sessionId === this.runtimeSnapshot?.activeSessionId;
    const title = deriveTabTitle(session);
    return html`
      <div
        class="tab"
        data-active=${active}
        data-session-id=${session.sessionId}
        data-testid="ai-chat-tab"
        title=${title}
      >
        <button
          type="button"
          class="tab-title tab-select"
          dir="auto"
          aria-current=${active ? 'true' : nothing}
          @click=${() => this._handleSelect(session.sessionId)}
        >
          ${title}
        </button>
        <button
          type="button"
          class="tab-close"
          data-testid="ai-chat-tab-close"
          aria-label=${I18n['com.affine.ai.chat-panel.close-tab']({ title })}
          @click=${(e: Event) => this._handleClose(e, session.sessionId)}
        >
          ${CloseIcon()}
        </button>
      </div>
    `;
  }

  private _renderDraftTab() {
    const active = this.runtimeSnapshot?.activeTabId?.startsWith('draft:');
    return html`
      <div
        class="tab"
        data-kind="draft"
        data-active=${active}
        data-testid="ai-chat-draft-tab"
        role="group"
        tabindex="-1"
        aria-label=${I18n['com.affine.ai.chat-panel.new-chat']()}
        title=${I18n['com.affine.ai.chat-panel.new-chat']()}
      >
        <span class="tab-title"
          >${I18n['com.affine.ai.chat-panel.new-chat']()}</span
        >
      </div>
    `;
  }

  private readonly _handleSelect = (sessionId: string) => {
    if (sessionId === this.runtimeSnapshot?.activeSessionId) return;
    this.runtime
      .dispatch({ type: 'openSession', sessionId })
      .catch(console.error);
  };

  private readonly _handleClose = (e: Event, sessionId: string) => {
    e.stopPropagation();
    const button = e.currentTarget;
    this.closingButton =
      button instanceof HTMLElement && button.matches(':focus') ? button : null;
    this.runtime
      .dispatch({ type: 'closeTab', tabId: sessionId })
      .catch(console.error);
  };

  override updated(changedProps: PropertyValues) {
    super.updated(changedProps);
    if (changedProps.has('runtimeSnapshot')) {
      const activeSessionId = this.runtimeSnapshot?.activeSessionId;
      const activeTab = this.renderRoot.querySelector(
        activeSessionId
          ? `[data-session-id="${CSS.escape(activeSessionId)}"]`
          : `[data-testid="ai-chat-draft-tab"]`
      );
      activeTab?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
      if (this.closingButton && !this.closingButton.isConnected) {
        this.closingButton = null;
        const root = this.getRootNode();
        const focused =
          root instanceof ShadowRoot
            ? root.activeElement
            : document.activeElement;
        if (!focused || focused === document.body) {
          const target =
            activeTab?.querySelector<HTMLButtonElement>('.tab-select') ??
            activeTab;
          if (target instanceof HTMLElement)
            target.focus({ preventScroll: true });
        }
      }
    }
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'ai-chat-tabs': AIChatTabs;
  }
}
