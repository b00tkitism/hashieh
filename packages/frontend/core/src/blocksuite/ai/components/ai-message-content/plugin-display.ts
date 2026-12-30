import { getPluginAI, type PluginAIDisplay } from '@affine-ext/host/ai';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { ShadowlessElement } from '@blocksuite/affine/std';
import { css, html, nothing } from 'lit';
import { property, query } from 'lit/decorators.js';

const MAX_MARKDOWN = 8000;
const MAX_LINKS = 20;

const text = (value: unknown, maximum = 200) =>
  typeof value === 'string' ? value.trim().slice(0, maximum) : '';

/** The history of a chat can hold anything here, so it is checked again. */
export function readPluginDisplay(value: unknown): PluginAIDisplay | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { title, markdown, links } = value as Record<string, unknown>;
  const display = {
    title: text(title),
    markdown: text(markdown, MAX_MARKDOWN),
    links: (Array.isArray(links) ? links.slice(0, MAX_LINKS) : []).flatMap(
      (link: unknown) => {
        const { docId, blockId, label } = (link ?? {}) as Record<
          string,
          unknown
        >;
        const name = text(label);
        return typeof docId === 'string' && docId && name
          ? [
              {
                docId,
                label: name,
                ...(typeof blockId === 'string' && { blockId }),
              },
            ]
          : [];
      }
    ),
  };
  return display.title || display.markdown || display.links.length
    ? display
    : undefined;
}

/** What a plugin wants the user to see. The host draws all of it. */
export class PluginToolDisplay extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    plugin-tool-display {
      display: block;
      margin: 8px 0;
      padding: 12px;
      border: 0.5px solid var(--affine-border-color);
      border-radius: 8px;
      font-size: var(--affine-font-sm);
    }

    plugin-tool-display .plugin-display-title {
      margin: 0 0 8px;
      font-weight: 600;
    }

    plugin-tool-display .plugin-display-links {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin: 8px 0 0;
      padding: 0;
      list-style: none;
    }

    plugin-tool-display .plugin-display-links button {
      min-height: 32px;
      max-width: 100%;
      padding: 4px 12px;
      overflow: hidden;
      border: 1px solid var(--affine-border-color);
      border-radius: 8px;
      background: transparent;
      color: var(--affine-link-color);
      font: inherit;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }

    @media (pointer: coarse) {
      plugin-tool-display .plugin-display-links button {
        min-height: 44px;
      }
    }
  `;

  @property({ attribute: false })
  accessor display!: PluginAIDisplay;

  @query('.plugin-display-markdown')
  private accessor body!: HTMLElement | null;

  private shown?: { element: Element; markdown: string; dispose(): void };

  override disconnectedCallback() {
    this.clear();
    super.disconnectedCallback();
  }

  override connectedCallback() {
    super.connectedCallback();
    this.requestUpdate();
  }

  private clear() {
    this.shown?.dispose();
    this.shown = undefined;
  }

  protected override updated() {
    const { markdown = '' } = this.display;
    const element = this.body;
    if (this.shown?.element === element && this.shown?.markdown === markdown) {
      return;
    }
    this.clear();
    if (!element || !markdown) return;
    const view = getPluginAI().renderMarkdown(element, markdown);
    this.shown = { element, markdown, dispose: () => view.dispose() };
  }

  protected override render() {
    const { title, markdown, links } = this.display;
    return html`${title ? html`<p class="plugin-display-title" dir="auto">${title}</p>` : nothing}
    ${markdown ? html`<div class="plugin-display-markdown"></div>` : nothing}
    ${
      links?.length
        ? html`<ul class="plugin-display-links">
            ${links.map(
              ({ docId, blockId, label }) =>
                html`<li>
                  <button
                    type="button"
                    @click=${() => getPluginAI().openDoc(docId, blockId)}
                  >
                    ${label}
                  </button>
                </li>`
            )}
          </ul>`
        : nothing
    }`;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'plugin-tool-display': PluginToolDisplay;
  }
}
