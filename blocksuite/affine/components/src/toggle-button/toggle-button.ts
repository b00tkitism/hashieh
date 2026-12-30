import { unsafeCSSVarV2 } from '@blocksuite/affine-shared/theme';
import { WithDisposable } from '@blocksuite/global/lit';
import { ToggleDownIcon, ToggleRightIcon } from '@blocksuite/icons/lit';
import { ShadowlessElement } from '@blocksuite/std';
import { css, unsafeCSS } from 'lit';
import { property } from 'lit/decorators.js';
import { html } from 'lit-html';

export const TOGGLE_BUTTON_PARENT_CLASS = 'blocksuite-toggle-button-parent';

/**
 * An arrow that points to where a line begins or ends, so to the left for text
 * from right to left. Both arrows are there, and only the one at the start of
 * the line has room. (`:dir()` is not up to date in Safari.)
 */
export const collapsedIcon = (size: { width: string; height: string }) => html`
  <span
    style="display: flex; overflow: hidden; width: ${size.width}; height: ${size.height}"
  >
    <span style="display: flex; flex: none; direction: ltr">
      ${ToggleRightIcon(size)}
      ${ToggleRightIcon({ ...size, style: 'transform: scaleX(-1)' })}
    </span>
  </span>
`;

export class ToggleButton extends WithDisposable(ShadowlessElement) {
  static override styles = css`
    .toggle-icon {
      display: flex;
      align-items: start;
      justify-content: start;
      position: absolute;
      padding: 0;
      border: 0;
      color: inherit;
      background: transparent;
      font: inherit;
      width: 16px;
      height: 16px;
      top: calc((1em - 16px) / 2 + 5px);
      inset-inline-start: -16px;
      border-radius: 4px;
      cursor: pointer;
      opacity: 0;
      transition: opacity 0.2s ease-in-out;
    }

    .toggle-icon:hover {
      background: var(--affine-hover-color);
    }

    .toggle-icon:focus-visible {
      opacity: 1;
      outline: 1px solid var(--affine-primary-color);
    }

    .toggle-icon[data-collapsed='true'] {
      opacity: 1;
    }

    .${unsafeCSS(TOGGLE_BUTTON_PARENT_CLASS)}:hover .toggle-icon {
      opacity: 1;
    }

    .with-drag-handle .toggle-icon {
      opacity: 1;
    }
    .with-drag-handle .affine-block-children-container .toggle-icon {
      opacity: 0;
    }

    .toggle-icon {
      svg {
        color: ${unsafeCSSVarV2('icon/primary', '#77757D')};
      }
    }
  `;

  override render() {
    return html`
      <button
        type="button"
        contenteditable="false"
        class="toggle-icon"
        data-collapsed=${this.collapsed}
        aria-label=${this.collapsed ? 'Expand content' : 'Collapse content'}
        aria-expanded=${!this.collapsed}
        aria-controls=${this.controls}
        @click=${() => this.updateCollapsed(!this.collapsed)}
      >
        ${(this.collapsed ? collapsedIcon : ToggleDownIcon)({
          width: '16px',
          height: '16px',
        })}
      </button>
    `;
  }

  @property({ attribute: false })
  accessor collapsed!: boolean;

  @property({ attribute: false })
  accessor updateCollapsed!: (collapsed: boolean) => void;

  @property({ attribute: false })
  accessor controls!: string;
}

declare global {
  interface HTMLElementTagNameMap {
    'blocksuite-toggle-button': ToggleButton;
  }
}
