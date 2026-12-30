import { I18n } from '@affine/i18n';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { scrollbarStyle } from '@blocksuite/affine/shared/styles';
import { unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { type EditorHost } from '@blocksuite/affine/std';
import { InformationIcon, ToggleDownIcon } from '@blocksuite/icons/lit';
import { signal } from '@preact/signals-core';
import { baseTheme } from '@toeverything/theme';
import { css, html, LitElement, nothing, unsafeCSS } from 'lit';
import { property } from 'lit/decorators.js';

import {
  AIAppEvents,
  type AIError,
  AIProviderFailedError,
  aiRole,
  AIUnavailableError,
  GeneralNetworkError,
  NoAccessError,
  NoAnswerYetError,
  PaymentRequiredError,
  QuestionMovedError,
  RequestTimeoutError,
  SelectedSourcesFailedError,
  SelectedSourcesLimitExceededError,
  SelectedSourcesProcessingError,
  SelectedSourcesUnavailableError,
  SentSourcesChangedError,
  UnauthorizedError,
} from '../provider';

export class AIErrorWrapper extends SignalWatcher(WithDisposable(LitElement)) {
  static override styles = css`
    .error-wrapper {
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: flex-start;
      gap: 8px;
      align-self: stretch;
      border-radius: 4px;
      padding: 8px 8px 12px 8px;
      background-color: ${unsafeCSSVarV2('aI/errorBackground')};
      font-family: ${unsafeCSS(baseTheme.fontSansFamily)};

      .content {
        align-items: flex-start;
        display: flex;
        gap: 8px;
        align-self: stretch;
        color: ${unsafeCSSVarV2('aI/errorText')};
        font-feature-settings:
          'clig' off,
          'liga' off;
        /* light/sm */
        font-size: var(--affine-font-sm);
        font-style: normal;
        font-weight: 400;
        line-height: 22px; /* 157.143% */

        .icon svg {
          position: relative;
          top: 3px;
        }
      }

      .text-container {
        display: flex;
        flex-direction: column;
        gap: 8px;
      }

      .detail-container {
        display: flex;
        flex-direction: column;
        gap: 4px;
        width: 100%;
      }
      .detail-title {
        display: flex;
        align-items: center;
      }
      .detail-title:hover {
        cursor: pointer;
      }
      .detail-content {
        padding: 8px;
        border-radius: 4px;
        background-color: ${unsafeCSSVarV2('aI/errorDetailBackground')};
        overflow: auto;
      }
      ${scrollbarStyle('.detail-content')}

      .toggle {
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .toggle.up svg {
        transform: rotate(180deg);
        transition: all 0.2s ease-in-out;
      }

      .action {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: 8px;
        width: 100%;
      }
      .action-button {
        cursor: pointer;
        min-width: 44px;
        min-height: 44px;
        color: ${unsafeCSSVarV2('text/primary')};
        background: ${unsafeCSSVarV2('button/secondary')};
        border-radius: 8px;
        border: 1px solid ${unsafeCSSVarV2('button/innerBlackBorder')};
        padding: 4px 12px;
        font-family: inherit;
        font-size: var(--affine-font-xs);
        font-style: normal;
        font-weight: 500;
        line-height: 20px;
      }
      .action-button:hover {
        transition: all 0.2s ease-in-out;
        background-image: linear-gradient(
          rgba(0, 0, 0, 0.04),
          rgba(0, 0, 0, 0.04)
        );
      }
    }
  `;

  private readonly _showDetailContent = signal(false);

  protected override render() {
    return html` <div class="error-wrapper">
      <div class="content">
        <div class="icon">${InformationIcon()}</div>
        <div class="text-container">
          <div role="alert" dir="auto">${this.text}</div>
          ${
            this.showDetailPanel
              ? html`<div class="detail-container">
                  <div
                    class="detail-title"
                    @click=${() =>
                      (this._showDetailContent.value =
                        !this._showDetailContent.value)}
                  >
                    <span>Show detail</span>
                    <span
                      class="toggle ${
                        this._showDetailContent.value ? 'down' : 'up'
                      }"
                    >
                      ${ToggleDownIcon({ width: '16px', height: '16px' })}
                    </span>
                  </div>
                  ${
                    this._showDetailContent.value
                      ? html`<div class="detail-content">
                          ${this.errorMessage}
                        </div>`
                      : nothing
                  }
                </div>`
              : nothing
          }
        </div>
      </div>
      ${
        this.showAction
          ? html`<div class="action">
              ${
                this.onRetry
                  ? html`<button
                      type="button"
                      class="action-button"
                      @click=${this.onRetry}
                      data-testid="ai-error-retry-button"
                    >
                      ${I18n['com.affine.ai.error.retry']()}
                    </button>`
                  : nothing
              }
              <button
                type="button"
                class="action-button"
                @click=${this.onClick}
                data-testid="ai-error-action-button"
              >
                ${this.actionText}
                ${
                  this.actionTooltip
                    ? html`<affine-tooltip tip-position="top">
                        ${this.actionTooltip}
                      </affine-tooltip>`
                    : nothing
                }
              </button>
            </div>`
          : nothing
      }
    </div>`;
  }

  @property({ attribute: false })
  accessor text: string = '';

  @property({ attribute: false })
  accessor onClick: () => void = () => {};

  @property({ attribute: false })
  accessor errorMessage: string = '';

  @property({ attribute: false })
  accessor actionText: string = 'Contact us';

  @property({ attribute: false })
  accessor actionTooltip: string = '';

  @property({ attribute: false })
  accessor showDetailPanel: boolean = false;

  @property({ attribute: false })
  accessor showAction: boolean = true;

  @property({ attribute: false })
  accessor onRetry: (() => void) | undefined;

  @property({ attribute: 'data-testid', reflect: true })
  accessor testId = 'ai-error';
}

const PaymentRequiredErrorRenderer = (host?: EditorHost | null) => html`
  <ai-error-wrapper
    .text=${"You've reached the current usage cap for AFFiNE AI. You can subscribe to AFFiNE AI(with free 7-day-trial) to continue the AI experience!"}
    .actionText=${'Upgrade'}
    .onClick=${() => AIAppEvents.requestUpgradePlan.next({ host })}
  ></ai-error-wrapper>
`;

const LoginRequiredErrorRenderer = (host?: EditorHost | null) => html`
  <ai-error-wrapper
    .text=${'You need to login to AFFiNE Cloud to continue using AFFiNE AI.'}
    .actionText=${'Login'}
    .onClick=${() => AIAppEvents.requestLogin.next({ host })}
  ></ai-error-wrapper>
`;

type ErrorProps = {
  text?: string;
  errorMessage?: string;
  actionText?: string;
  actionTooltip?: string;
  onClick?: () => void;
  showAction?: boolean;
  /** For a second button, beside an action that leads elsewhere. */
  onRetry?: () => void;
};

const generalErrorText =
  'An error occurred, If this issue persists please let us know.';

const GeneralErrorRenderer = (props: ErrorProps = {}) => {
  const contactSupport = () => {
    window.open('mailto:support@toeverything.info', '_blank');
  };

  return html`<ai-error-wrapper
    .text=${props.text ?? generalErrorText}
    .errorMessage=${props.errorMessage ?? ''}
    .showDetailPanel=${!!props.errorMessage}
    .actionText=${props.actionText ?? 'Contact us'}
    .actionTooltip=${props.actionTooltip ?? 'support@toeverything.info'}
    .onClick=${props.onClick ?? contactSupport}
    .showAction=${props.showAction ?? true}
    .onRetry=${props.onRetry}
  ></ai-error-wrapper>`;
};

const PROVIDER_TEXTS = {
  key: 'com.affine.ai.error.key',
  credit: 'com.affine.ai.error.credit',
  limit: 'com.affine.ai.error.limit',
  unavailable: 'com.affine.ai.error.unavailable',
  unreachable: 'com.affine.ai.error.unreachable',
  model: 'com.affine.ai.error.model',
  request: 'com.affine.ai.error.request',
  pictures: 'com.affine.ai.error.pictures',
} as const;

const MEMBER_TEXTS = {
  key: 'com.affine.ai.error.key.member',
  credit: 'com.affine.ai.error.credit.member',
  unreachable: 'com.affine.ai.error.unreachable.member',
  model: 'com.affine.ai.error.model.member',
  request: 'com.affine.ai.error.request.member',
} as const;

/** What a person can do about the failure, if that is known. */
export function aiErrorAdvice(
  error?: Error
):
  | { text: string; settings?: 'off' | 'provider'; canRetry?: false }
  | undefined {
  const role = aiRole.value;
  if (error instanceof AIUnavailableError) {
    if (error.reason === 'off') {
      return { text: I18n['com.affine.ai.error.off'](), settings: 'off' };
    }
    if (role === 'manager') {
      return {
        text: I18n['com.affine.ai.error.noProvider'](),
        settings: 'provider',
      };
    }
    return {
      text:
        role === 'local'
          ? I18n['com.affine.ai.error.noProvider.local']()
          : I18n['com.affine.ai.error.noProvider.member'](),
    };
  }
  if (error instanceof AIProviderFailedError) {
    const { reason } = error;
    if (role !== 'manager' && reason in MEMBER_TEXTS) {
      return {
        text: I18n[MEMBER_TEXTS[reason as keyof typeof MEMBER_TEXTS]](),
      };
    }
    return {
      text: I18n[PROVIDER_TEXTS[reason]](),
      settings:
        role === 'manager' && ['key', 'model'].includes(reason)
          ? 'provider'
          : undefined,
      ...(reason === 'pictures' && { canRetry: false }),
    };
  }
  if (error instanceof NoAccessError) {
    return { text: I18n['com.affine.ai.error.noAccess']() };
  }
  if (error instanceof NoAnswerYetError) {
    return { text: I18n['com.affine.ai.error.noAnswer']() };
  }
  if (error instanceof QuestionMovedError) {
    return { text: I18n['com.affine.ai.error.moved'](), canRetry: false };
  }
  if (error instanceof RequestTimeoutError) {
    return { text: I18n['com.affine.ai.error.timeout']() };
  }
  if (error instanceof GeneralNetworkError && error.disconnected) {
    return { text: I18n['com.affine.ai.error.connection']() };
  }
  return undefined;
}

export function AIChatErrorRenderer(
  error: AIError,
  host?: EditorHost | null,
  retryMessage?: (asNew?: boolean) => void
) {
  const advice = aiErrorAdvice(error);
  const retry =
    retryMessage && advice?.canRetry !== false
      ? () => retryMessage()
      : undefined;
  if (advice) {
    const { text, settings } = advice;
    return GeneralErrorRenderer({
      text,
      actionText: settings
        ? I18n['com.affine.ai.error.openSettings']()
        : I18n['com.affine.ai.error.retry'](),
      actionTooltip: '',
      onClick: settings
        ? () => AIAppEvents.requestAISettings.next({ reason: settings })
        : retry,
      showAction: !!(settings || retry),
      onRetry: settings && retry,
    });
  }
  if (error instanceof PaymentRequiredError) {
    return PaymentRequiredErrorRenderer(host);
  } else if (error instanceof UnauthorizedError) {
    return LoginRequiredErrorRenderer(host);
  } else if (error instanceof SelectedSourcesProcessingError) {
    return GeneralErrorRenderer({
      text: I18n['com.affine.ai.error.selectedSourcesProcessing'](),
      actionText: I18n['com.affine.ai.error.retry'](),
      actionTooltip: '',
      onClick: retry,
      showAction: !!retry,
    });
  } else if (error instanceof SelectedSourcesFailedError) {
    return GeneralErrorRenderer({
      text: I18n['com.affine.ai.error.selectedSourcesFailed'](),
      actionText: I18n['com.affine.ai.error.retry'](),
      actionTooltip: '',
      onClick: retry,
      showAction: !!retry,
    });
  } else if (error instanceof SelectedSourcesUnavailableError) {
    return GeneralErrorRenderer({
      text: I18n['com.affine.ai.error.selectedSourcesUnavailable'](),
      actionText: I18n['com.affine.ai.error.retry'](),
      actionTooltip: '',
      onClick: retry,
      showAction: !!retry,
    });
  } else if (error instanceof SentSourcesChangedError) {
    return GeneralErrorRenderer({
      text: I18n['com.affine.ai.error.sentSourcesChanged'](),
      actionText: I18n['com.affine.ai.error.sendAsNew'](),
      actionTooltip: '',
      onClick: retryMessage && (() => retryMessage(true)),
      showAction: !!retryMessage,
    });
  } else if (error instanceof SelectedSourcesLimitExceededError) {
    return GeneralErrorRenderer({
      text: I18n['com.affine.ai.error.selectedSourcesLimitExceeded'](),
      showAction: false,
    });
  } else {
    return GeneralErrorRenderer(
      retry
        ? {
            actionText: I18n['com.affine.ai.error.retry'](),
            actionTooltip: '',
            onClick: retry,
          }
        : {}
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'ai-error-wrapper': AIErrorWrapper;
  }
}
