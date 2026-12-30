import {
  cleanSpecifiedTail,
  getTextContentFromInlineRange,
} from '@blocksuite/affine-rich-text';
import { VirtualKeyboardProvider } from '@blocksuite/affine-shared/services';
import { getViewportElement } from '@blocksuite/affine-shared/utils';
import { SignalWatcher, WithDisposable } from '@blocksuite/global/lit';
import { MoreHorizontalIcon } from '@blocksuite/icons/lit';
import { PropTypes, requiredProperties } from '@blocksuite/std';
import { signal } from '@preact/signals-core';
import { html, LitElement, nothing } from 'lit';
import { property } from 'lit/decorators.js';
import { join } from 'lit/directives/join.js';
import { repeat } from 'lit/directives/repeat.js';

import type {
  LinkedDocContext,
  LinkedMenuGroup,
  LinkedMenuItem,
} from './config.js';
import { mobileLinkedDocMenuStyles } from './styles.js';
import { resolveSignal } from './utils.js';

export const AFFINE_MOBILE_LINKED_DOC_MENU = 'affine-mobile-linked-doc-menu';

@requiredProperties({
  context: PropTypes.object,
})
export class AffineMobileLinkedDocMenu extends SignalWatcher(
  WithDisposable(LitElement)
) {
  static override styles = mobileLinkedDocMenuStyles;

  private readonly _expand = new Set<string>();

  private readonly _linkedDocGroup$ = signal<LinkedMenuGroup[]>([]);

  private readonly _renderGroup = (group: LinkedMenuGroup) => {
    let items = resolveSignal(group.items);

    const isOverflow = !!group.maxDisplay && items.length > group.maxDisplay;
    const expanded = this._expand.has(group.name);

    let moreItem = null;
    if (!expanded && isOverflow) {
      items = items.slice(0, group.maxDisplay);

      moreItem = html`<div
        class="mobile-linked-doc-menu-item"
        @click=${() => {
          this._expand.add(group.name);
          this.requestUpdate();
        }}
      >
        ${MoreHorizontalIcon()}
        <div class="text">${group.overflowText || 'more'}</div>
      </div>`;
    }

    return html`
      ${repeat(items, item => item.key, this._renderItem)} ${moreItem}
    `;
  };

  private readonly _renderItem = ({
    key,
    name,
    icon,
    action,
    ariaLabel,
  }: LinkedMenuItem) => {
    return html`<button
      class="mobile-linked-doc-menu-item"
      data-id=${key}
      aria-label=${ariaLabel ?? nothing}
      @click=${(event: MouseEvent) => {
        // Accessible button activation has no corresponding pointerup.
        if (event.detail === 0) action()?.catch(console.error);
      }}
      @pointerup=${() => {
        action()?.catch(console.error);
      }}
    >
      ${icon}
      <div dir="auto" class="text">${name}</div>
    </button>`;
  };

  private readonly _scrollInputToTop = () => {
    const { inlineEditor } = this.context;
    const { scrollContainer, scrollTopOffset } = this.context.config.mobile;

    let container = null;
    let containerScrollTop = 0;
    if (typeof scrollContainer === 'string') {
      container = document.querySelector(scrollContainer);
      containerScrollTop = container?.scrollTop ?? 0;
    } else if (scrollContainer instanceof HTMLElement) {
      container = scrollContainer;
      containerScrollTop = scrollContainer.scrollTop;
    } else if (scrollContainer === window) {
      container = window;
      containerScrollTop = scrollContainer.scrollY;
    } else {
      container = getViewportElement(this.context.std.host);
      containerScrollTop = container?.scrollTop ?? 0;
    }

    let offset = 0;
    if (typeof scrollTopOffset === 'function') {
      offset = scrollTopOffset();
    } else {
      offset = scrollTopOffset ?? 0;
    }

    if (!inlineEditor.rootElement || !container) return;
    container.scrollTo({
      top:
        inlineEditor.rootElement.getBoundingClientRect().top +
        containerScrollTop -
        offset,
      behavior: 'smooth',
    });
  };

  private readonly _updateLinkedDocGroup = async () => {
    if (this._updateLinkedDocGroupAbortController) {
      this._updateLinkedDocGroupAbortController.abort();
    }
    this._updateLinkedDocGroupAbortController = new AbortController();
    const { signal } = this._updateLinkedDocGroupAbortController;
    const groups = await this.context.config.getMenus(
      this._query ?? '',
      () => {
        this.context.close();
        cleanSpecifiedTail(
          this.context.std,
          this.context.inlineEditor,
          this.context.triggerKey + (this._query ?? '')
        );
      },
      this.context.std.host,
      this.context.inlineEditor,
      signal,
      this.context.close
    );
    if (!signal.aborted && this.isConnected)
      this._linkedDocGroup$.value = groups;
  };

  private _updateLinkedDocGroupAbortController: AbortController | null = null;

  private get _query() {
    return getTextContentFromInlineRange(
      this.context.inlineEditor,
      this.context.startRange
    );
  }

  get keyboard() {
    return this.context.std.get(VirtualKeyboardProvider);
  }

  override connectedCallback() {
    super.connectedCallback();

    const { inlineEditor, close } = this.context;

    this._updateLinkedDocGroup().catch(console.error);

    // prevent editor blur when click menu
    this._disposables.addFromEvent(this, 'pointerdown', e => {
      e.preventDefault();
    });

    // close menu when click outside
    this.disposables.addFromEvent(
      window,
      'pointerdown',
      e => {
        if (e.target === this) return;
        close();
      },
      true
    );

    // bind some key events
    {
      const { eventSource } = inlineEditor;
      if (!eventSource) return;

      this.disposables.addFromEvent(eventSource, 'keydown', event => {
        if (
          event instanceof KeyboardEvent &&
          event.key === 'Escape' &&
          !event.isComposing
        ) {
          event.preventDefault();
          event.stopPropagation();
          close();
        }
      });
      // Android often sends beforeinput without a useful key. Query the
      // resulting text and caret after the inline editor has drawn them.
      let pending = 0;
      const update = () => {
        const version = ++pending;
        this._updateLinkedDocGroupAbortController?.abort();
        // renderComplete may have fired before our beforeinput listener.
        inlineEditor
          .waitForUpdate()
          .then(() => {
            if (
              version !== pending ||
              !this.isConnected ||
              inlineEditor.isComposing
            )
              return;
            const curRange = inlineEditor.getInlineRange();
            if (curRange && curRange.index < this.context.startRange.index) {
              close();
              return;
            }
            return this._updateLinkedDocGroup();
          })
          .catch(console.error);
      };
      this.disposables.addFromEvent(eventSource, 'beforeinput', update);
      this.disposables.addFromEvent(eventSource, 'compositionend', update);
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this._updateLinkedDocGroupAbortController?.abort();
  }

  override firstUpdated() {
    this._scrollInputToTop();
  }

  override render() {
    const groups = this._linkedDocGroup$.value.filter(
      group => !resolveSignal(group.hidden) && resolveSignal(group.items).length
    );
    if (groups.length === 0) {
      return nothing;
    }

    // The toolbar sits above the app tabs when no soft keyboard is open.
    // Keep the last result tappable in both layouts, including safe areas.
    const bottom = this.keyboard.visible$.value
      ? `${this.keyboard.height$.value}px`
      : this.keyboard.appTabSafeArea$.value;
    this.style.setProperty('--linked-menu-bottom', `calc(${bottom} + 46px)`);

    return html`
      ${join(
        groups.map(
          group => html` <section aria-label=${group.name}>
            <div class="heading" dir="auto">${group.name}</div>
            ${this._renderGroup(group)}
          </section>`
        ),
        html`<div class="divider"></div>`
      )}
    `;
  }

  @property({ attribute: false })
  accessor context!: LinkedDocContext;
}
