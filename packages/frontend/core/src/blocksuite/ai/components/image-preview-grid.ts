import { I18n } from '@affine/i18n';
import { scrollbarStyle } from '@blocksuite/affine/shared/styles';
import { CloseIcon } from '@blocksuite/icons/lit';
import { css, html, LitElement, nothing } from 'lit';
import { property } from 'lit/decorators.js';

export class ImagePreviewGrid extends LitElement {
  static override styles = css`
    .image-preview-wrapper {
      overflow-x: auto;
      overflow-y: hidden;
      max-height: 80px;
      white-space: nowrap;

      padding-top: 8px;
      margin-top: -8px;
    }

    ${scrollbarStyle('.image-preview-wrapper')}

    .images-container {
      display: flex;
      flex-direction: row;
      gap: 8px;
      flex-wrap: nowrap;
      position: relative;
    }

    .image-container {
      width: 68px;
      height: 68px;
      border-radius: 4px;
      position: relative;
      display: flex;
      justify-content: center;
      align-items: center;
      flex: 0 0 auto;
      border: 1px solid var(--affine-v2-layer-insideBorder-border);
    }

    .image-container img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      border-radius: inherit;
    }

    .close-wrapper {
      width: 44px;
      height: 44px;
      padding: 14px;
      border-radius: 4px;
      border: 0;
      justify-content: center;
      align-items: center;
      display: flex;
      position: absolute;
      background: transparent;
      color: var(--affine-v2-icon-primary);
      z-index: 1;
      cursor: pointer;
      top: 0;
      inset-inline-end: 0;
    }

    .close-wrapper svg {
      width: 16px;
      height: 16px;
      flex-shrink: 0;
      background-color: var(--affine-v2-layer-background-primary);
      border-radius: 4px;
    }

    .close-wrapper:hover,
    .close-wrapper:focus-visible {
      background-color: var(--affine-v2-layer-background-error);
      color: var(--affine-v2-button-error);
    }
  `;

  private readonly _urlMap = new Map<File, string>();

  private _disposeUrls() {
    for (const url of this._urlMap.values()) {
      URL.revokeObjectURL(url);
    }
    this._urlMap.clear();
  }

  private _getObjectUrl(file: File) {
    let url = this._urlMap.get(file);
    if (!url) {
      url = URL.createObjectURL(file);
      this._urlMap.set(file, url);
    }
    return url;
  }

  protected override willUpdate() {
    const retained = new Set(this.images);
    for (const [file, url] of this._urlMap) {
      if (!retained.has(file)) {
        URL.revokeObjectURL(url);
        this._urlMap.delete(file);
      }
    }
  }

  override connectedCallback() {
    super.connectedCallback();
    this.requestUpdate();
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._disposeUrls();
  }

  override render() {
    if (!this.isConnected) return nothing;
    return html`
      <div class="image-preview-wrapper">
        <div class="images-container">
          ${this.images.map(
            (image, index) => html`
              <div class="image-container">
                <img src=${this._getObjectUrl(image)} alt=${image.name} />
                <button
                  type="button"
                  class="close-wrapper"
                  aria-label=${I18n['com.affine.ai.chat-panel.remove-image']({ name: image.name })}
                  @click=${() => this.onImageRemove?.(index)}
                >
                  ${CloseIcon()}
                </button>
              </div>
            `
          )}
        </div>
      </div>
    `;
  }

  @property({ type: Array })
  accessor images: File[] = [];

  @property({ attribute: false })
  accessor onImageRemove: ((index: number) => void) | null = null;
}

declare global {
  interface HTMLElementTagNameMap {
    'image-preview-grid': ImagePreviewGrid;
  }
}
