import { I18n } from '@affine/i18n';
import { createLitPortal } from '@blocksuite/affine/components/portal';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { PlusIcon } from '@blocksuite/icons/lit';
import { flip, offset } from '@floating-ui/dom';
import { css, html, type PropertyValues } from 'lit';
import { property, query } from 'lit/decorators.js';

import type { ChatChip, DocDisplayConfig } from '../ai-chat-chips';
import type { SearchMenuConfig } from './type';

export class AIChatAddContext extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    .ai-chat-add-context {
      display: flex;
      flex-shrink: 0;
      flex-grow: 0;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      border: none;
      padding: 0;
      color: inherit;
      background: transparent;

      &[aria-disabled='true'] {
        cursor: not-allowed;
      }
    }
  `;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @property({ attribute: false })
  accessor independentMode: boolean | undefined;

  @property({ attribute: false })
  accessor addChip!: (chip: ChatChip) => Promise<void>;

  @property({ attribute: false })
  accessor addImages!: (images: File[]) => void;

  @property({ attribute: false })
  accessor contextSignal: AbortSignal | undefined;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor portalContainer: HTMLElement | null = null;

  @query('.ai-chat-add-context')
  accessor addButton!: HTMLButtonElement;

  private abortController: AbortController | null = null;
  private popupSignal: AbortSignal | undefined;

  protected override willUpdate(_changedProperties: PropertyValues) {
    if (this.abortController && this.popupSignal !== this.contextSignal)
      this.abortController.abort();
  }

  override disconnectedCallback() {
    this.abortController?.abort();
    super.disconnectedCallback();
  }

  override render() {
    const disabled = !this.searchMenuConfig.addContextAvailable;
    return html`
      <button
        type="button"
        class="ai-chat-add-context"
        aria-label=${I18n['com.affine.ai.chat-panel.add-context']()}
        aria-disabled=${disabled}
        ?disabled=${disabled}
        data-testid="chat-panel-with-button"
        @click=${this.toggleAddDocMenu}
      >
        ${PlusIcon()}
        ${
          disabled
            ? html`<affine-tooltip>
                ${I18n[
                  'com.affine.ai.chat-panel.local-workspace-context-unavailable'
                ]()}
              </affine-tooltip>`
            : null
        }
      </button>
    `;
  }

  private readonly toggleAddDocMenu = () => {
    if (
      !this.isConnected ||
      !this.searchMenuConfig.addContextAvailable ||
      this.contextSignal?.aborted
    ) {
      return;
    }

    if (this.abortController) {
      this.abortController.abort();
      return;
    }

    const controller = new AbortController();
    const signal = this.contextSignal;
    this.popupSignal = signal;
    this.abortController = controller;
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    controller.signal.addEventListener(
      'abort',
      () => {
        signal?.removeEventListener('abort', abort);
        if (this.abortController === controller) this.abortController = null;
      },
      { once: true }
    );

    createLitPortal({
      template: html`
        <chat-panel-add-popover
          .docId=${this.docId}
          .independentMode=${this.independentMode}
          .addChip=${this.addChip}
          .addImages=${this.addImages}
          .searchMenuConfig=${this.searchMenuConfig}
          .docDisplayConfig=${this.docDisplayConfig}
          .abortController=${controller}
        ></chat-panel-add-popover>
      `,
      portalStyles: {
        zIndex: 'var(--affine-z-index-popover)',
      },
      container: this.portalContainer ?? document.body,
      computePosition: {
        referenceElement: this.addButton,
        placement: 'top-start',
        middleware: [offset({ crossAxis: -30, mainAxis: 8 }), flip()],
        autoUpdate: { animationFrame: true },
      },
      abortController: controller,
      closeOnClickAway: true,
    });
  };
}
