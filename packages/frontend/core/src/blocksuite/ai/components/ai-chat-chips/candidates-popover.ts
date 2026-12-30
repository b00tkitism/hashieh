import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { scrollbarStyle } from '@blocksuite/affine/shared/styles';
import { unsafeCSSVar, unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { PlusIcon } from '@blocksuite/icons/lit';
import { type Signal, signal } from '@preact/signals-core';
import { css, html } from 'lit';
import { property } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { DocChip, DocDisplayConfig } from './type';

export class ChatPanelCandidatesPopover extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    .ai-candidates-popover {
      width: 280px;
      max-height: 450px;
      overflow-y: auto;
      border: 0.5px solid ${unsafeCSSVarV2('layer/insideBorder/border')};
      border-radius: 4px;
      background: ${unsafeCSSVarV2('layer/background/overlayPanel')};
      box-shadow: ${unsafeCSSVar('overlayPanelShadow')};
      padding: 8px;
    }

    .ai-candidates-popover icon-button {
      justify-content: flex-start;
      gap: 8px;
    }
    .ai-candidates-popover icon-button svg {
      width: 20px;
      height: 20px;
      color: var(--svg-icon-color);
    }

    ${scrollbarStyle('.ai-candidates-popover')}
  `;

  @property({ attribute: false })
  accessor referenceDocs: Signal<
    Array<{
      docId: string;
      title: string;
    }>
  > = signal([]);

  @property({ attribute: false })
  accessor abortController!: AbortController;

  @property({ attribute: false })
  accessor addChip!: (chip: DocChip) => void;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  private activatedDocId?: string;
  private scrollFrame?: number;
  private connectionRevision = 0;
  private menuIsCurrent = () => false;

  override connectedCallback() {
    super.connectedCallback();
    this.connectionRevision += 1;
    this.activatedDocId = undefined;
    this.addEventListener('keydown', this._handleKeyDown);
  }

  override firstUpdated() {
    this.querySelector<HTMLElement>('.ai-candidates-popover')?.focus();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.removeEventListener('keydown', this._handleKeyDown);
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = undefined;
  }

  override render() {
    const {
      abortController,
      addChip,
      referenceDocs,
      docDisplayConfig,
      connectionRevision,
    } = this;
    const isCurrent = () =>
      this.isConnected &&
      this.connectionRevision === connectionRevision &&
      this.abortController === abortController &&
      !abortController.signal.aborted &&
      this.addChip === addChip &&
      this.referenceDocs === referenceDocs &&
      this.docDisplayConfig === docDisplayConfig;
    this.menuIsCurrent = isCurrent;
    this.activatedDocId ??= referenceDocs.value[0]?.docId;
    return html`<div
      class="ai-candidates-popover"
      data-testid="ai-candidates-popover"
      tabindex="0"
      aria-label="Suggested documents"
    >
      ${repeat(
        this.referenceDocs.value,
        doc => doc.docId,
        (doc, curIdx) => {
          const { docId } = doc;
          const title = this.docDisplayConfig.getTitle(docId);
          const getIcon = this.docDisplayConfig.getIcon(docId);
          const docIcon = typeof getIcon === 'function' ? getIcon() : getIcon;

          return html`<div class="candidate-item">
            <icon-button
              width="280px"
              height="30px"
              data-id=${docId}
              data-index=${curIdx}
              .text=${title}
              hover=${this.activatedDocId === docId}
              @click=${() => this._addDocChip(docId, isCurrent)}
              @mousemove=${() => this._selectDoc(docId, isCurrent)}
            >
              ${docIcon}
              <span slot="suffix">${PlusIcon()}</span>
            </icon-button>
          </div>`;
        }
      )}
    </div>`;
  }

  private _selectDoc(docId: string, isCurrent: () => boolean) {
    if (
      !isCurrent() ||
      !this.referenceDocs.value.some(doc => doc.docId === docId)
    )
      return;
    this.activatedDocId = docId;
    this.requestUpdate();
  }

  private readonly _addDocChip = (docId: string, isCurrent: () => boolean) => {
    if (
      !isCurrent() ||
      !this.referenceDocs.value.some(doc => doc.docId === docId)
    )
      return;
    try {
      Promise.resolve(this.addChip({ docId, state: 'finished' })).catch(() => {
        console.warn('AI chat source could not be selected.');
      });
    } catch {
      console.warn('AI chat source could not be selected.');
    }
  };

  private readonly _handleKeyDown = (event: KeyboardEvent) => {
    const isCurrent = this.menuIsCurrent;
    if (event.isComposing || !isCurrent()) return;

    const { key } = event;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const docs = this.referenceDocs.value;
      const totalItems = docs.length;
      if (totalItems === 0) return;
      const currentIndex = docs.findIndex(
        doc => doc.docId === this.activatedDocId
      );
      const nextIndex =
        key === 'ArrowDown'
          ? (currentIndex + 1) % totalItems
          : (currentIndex < 0
              ? totalItems - 1
              : currentIndex - 1 + totalItems) % totalItems;
      this._selectDoc(docs[nextIndex].docId, isCurrent);
      this._scrollItemIntoView(isCurrent);
    } else if (key === 'Enter') {
      event.preventDefault();
      if (this.activatedDocId !== undefined)
        this._addDocChip(this.activatedDocId, isCurrent);
    } else if (key === 'Escape') {
      event.preventDefault();
      this.abortController.abort();
    }
  };

  private _scrollItemIntoView(isCurrent: () => boolean) {
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    const docId = this.activatedDocId;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      if (!isCurrent() || this.activatedDocId !== docId) return;
      const element = Array.from(
        this.renderRoot.querySelectorAll<HTMLElement>('[data-id]')
      ).find(item => item.dataset.id === docId);
      if (element) {
        element.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    });
  }
}
