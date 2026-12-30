import type { TagMeta } from '@affine/core/components/page-list';
import type { CollectionMeta } from '@affine/core/modules/collection';
import track, { type EventArgs } from '@affine/track';
import { SignalWatcher, WithDisposable } from '@blocksuite/affine/global/lit';
import { scrollbarStyle } from '@blocksuite/affine/shared/styles';
import { unsafeCSSVar, unsafeCSSVarV2 } from '@blocksuite/affine/shared/theme';
import { openFilesWith } from '@blocksuite/affine/shared/utils';
import { ShadowlessElement } from '@blocksuite/affine/std';
import type { DocMeta } from '@blocksuite/affine/store';
import {
  CollectionsIcon,
  ImageIcon,
  MoreHorizontalIcon,
  SearchIcon,
  TagsIcon,
  UploadIcon,
} from '@blocksuite/icons/lit';
import { Signal } from '@preact/signals-core';
import { css, html, type PropertyValues, type TemplateResult } from 'lit';
import { property, query, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

import type { SearchMenuConfig } from '../ai-chat-add-context';
import { addFilesToChat } from './attachment-utils';
import type { ChatChip, DocDisplayConfig } from './type';

enum AddPopoverMode {
  Default = 'default',
  Tags = 'tags',
  Collections = 'collections',
}

export type MenuGroup = {
  name: string;
  items: MenuItem[] | Signal<MenuItem[]>;
  maxDisplay?: number;
  overflowText?: string | Signal<string>;
  divider?: () => TemplateResult<1>;
  noResult?: () => TemplateResult<1>;
};

export type MenuItem = {
  key: string;
  name: string | TemplateResult<1>;
  icon: TemplateResult<1>;
  action: MenuAction;
  suffix?: string | TemplateResult<1>;
  testId?: string;
};

export type MenuAction = () => Promise<void> | void;

export function resolveSignal<T>(data: T | Signal<T>): T {
  return data instanceof Signal ? data.value : data;
}

export class ChatPanelAddPopover extends SignalWatcher(
  WithDisposable(ShadowlessElement)
) {
  static override styles = css`
    .ai-add-popover {
      width: 280px;
      max-height: 450px;
      overflow-y: auto;
      border: 0.5px solid ${unsafeCSSVarV2('layer/insideBorder/border')};
      border-radius: 4px;
      background: ${unsafeCSSVarV2('layer/background/overlayPanel')};
      box-shadow: ${unsafeCSSVar('overlayPanelShadow')};
      padding: 8px;
    }
    .ai-add-popover icon-button {
      justify-content: flex-start;
      gap: 8px;
    }
    .ai-add-popover icon-button svg {
      width: 20px;
      height: 20px;
    }
    .ai-add-popover .divider {
      border-top: 0.5px solid ${unsafeCSSVarV2('layer/insideBorder/border')};
      margin: 8px 0;
    }
    .search-input-wrapper {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px;
    }
    .search-input-wrapper input {
      border: none;
      line-height: 20px;
      height: 20px;
      font-size: var(--affine-font-sm);
      color: ${unsafeCSSVarV2('text/primary')};
      flex-grow: 1;
      background-color: transparent;
    }
    .search-input-wrapper input::placeholder {
      color: ${unsafeCSSVarV2('text/placeholder')};
    }
    .search-input-wrapper input:focus {
      outline: none;
    }
    .search-input-wrapper svg {
      width: 20px;
      height: 20px;
      color: ${unsafeCSSVarV2('icon/primary')};
    }
    .no-result {
      padding: 4px;
      font-size: var(--affine-font-sm);
      color: ${unsafeCSSVarV2('text/secondary')};
    }
    .menu-items icon-button {
      outline: none;
    }

    ${scrollbarStyle('.ai-add-popover')}
  `;

  private accessor _query = '';
  private picker?: { controller: AbortController; popup: AbortController };
  private pickerSequence = 0;
  private focusFrame?: number;
  private scrollFrame?: number;
  private activatedKey?: string;
  private menuIsCurrent = () => false;

  @property({ attribute: false })
  accessor independentMode: boolean | undefined;

  @property({ attribute: false })
  accessor docId: string | undefined;

  @state()
  private accessor _searchGroups: MenuGroup[] = [];

  private readonly _toggleMode = (mode: AddPopoverMode) => {
    this._mode = mode;
    this._query = '';
    this._updateSearchGroup();
    this._focusSearchInput();
  };

  private _focusSearchInput() {
    if (this.focusFrame !== undefined) cancelAnimationFrame(this.focusFrame);
    this.focusFrame = requestAnimationFrame(() => {
      this.focusFrame = undefined;
      if (this.isConnected) this.searchInput?.focus();
    });
  }

  private readonly tcGroup: MenuGroup = {
    name: 'Tag & Collection',
    items: [
      {
        key: 'tags',
        name: 'Tags',
        testId: 'ai-chat-with-tags',
        icon: TagsIcon(),
        action: () => {
          this._toggleMode(AddPopoverMode.Tags);
        },
      },
      {
        key: 'collections',
        name: 'Collections',
        testId: 'ai-chat-with-collections',
        icon: CollectionsIcon(),
        action: () => {
          this._toggleMode(AddPopoverMode.Collections);
        },
      },
    ],
  };

  private readonly _addFileChip = () => this.pickFiles(false);

  private readonly _addImageChip = () => this.pickFiles(true);

  private async pickFiles(imagesOnly: boolean) {
    const { abortController, addImages, addChip } = this;
    if (!this.isConnected || abortController.signal.aborted) return;
    const sequence = ++this.pickerSequence;
    this.picker?.controller.abort();
    if (
      sequence !== this.pickerSequence ||
      !this.isConnected ||
      this.abortController !== abortController ||
      abortController.signal.aborted
    )
      return;
    const picker = {
      controller: new AbortController(),
      popup: abortController,
    };
    this.picker = picker;
    const signal = AbortSignal.any([
      picker.controller.signal,
      abortController.signal,
    ]);
    const isCurrent = () =>
      this.isConnected &&
      this.picker === picker &&
      this.abortController === abortController &&
      !signal.aborted;
    try {
      const files = await openFilesWith(imagesOnly ? 'Images' : 'Any', true, {
        signal,
      });
      if (!files?.length || !isCurrent()) return;
      this.picker = undefined;
      abortController.abort();
      if (imagesOnly) addImages(files);
      else {
        await addFilesToChat(files, { addImages, addChip });
        this._track('file');
      }
    } catch {
      if (isCurrent()) console.warn('AI chat files could not be selected.');
    } finally {
      if (this.picker === picker) this.picker = undefined;
      picker.controller.abort();
    }
  }

  private readonly uploadGroup: MenuGroup = {
    name: 'Upload',
    items: [
      {
        key: 'images',
        name: 'Upload images',
        testId: 'ai-chat-with-images',
        icon: ImageIcon(),
        action: this._addImageChip,
      },
      {
        key: 'files',
        name: 'Upload files (pdf, txt, csv)',
        testId: 'ai-chat-with-files',
        icon: UploadIcon(),
        action: this._addFileChip,
      },
    ],
  };

  private get _menuGroup() {
    let groups: MenuGroup[] = [];

    switch (this._mode) {
      case AddPopoverMode.Tags:
        groups = this._searchGroups;
        break;
      case AddPopoverMode.Collections:
        groups = this._searchGroups;
        break;
      default:
        if (this._query) {
          groups = [...this._searchGroups, this.uploadGroup];
        } else {
          groups = [...this._searchGroups, this.tcGroup, this.uploadGroup];
        }
    }

    // Process maxDisplay for each group
    return groups.map(group => {
      const items = resolveSignal(group.items);
      const maxDisplay = group.maxDisplay ?? items.length;
      const hasMore = items.length > maxDisplay;
      if (!hasMore) {
        return group;
      }
      const more = {
        key: `${group.name} More`,
        name: resolveSignal(group.overflowText) ?? 'more',
        icon: MoreHorizontalIcon(),
        action: () => {
          this._resetMaxDisplay(group);
          this._focusSearchInput();
        },
      };
      return {
        ...group,
        items: [...items.slice(0, maxDisplay), more],
      };
    });
  }

  private get _flattenMenuGroup() {
    return this._menuGroup.flatMap(group => {
      return resolveSignal(group.items).map(item => ({
        key: JSON.stringify([group.name, item.key]),
        item,
      }));
    });
  }

  @state()
  private accessor _mode: AddPopoverMode = AddPopoverMode.Default;

  @property({ attribute: false })
  accessor searchMenuConfig!: SearchMenuConfig;

  @property({ attribute: false })
  accessor docDisplayConfig!: DocDisplayConfig;

  @property({ attribute: false })
  accessor addChip!: (chip: ChatChip) => Promise<void>;

  @property({ attribute: false })
  accessor addImages!: (images: File[]) => void;

  @property({ attribute: false })
  accessor abortController!: AbortController;

  @property({ attribute: 'data-testid', reflect: true })
  accessor testId: string = 'ai-search-input';

  @property({ attribute: false })
  accessor uploadImageCount!: number;

  @query('.search-input')
  accessor searchInput!: HTMLInputElement;

  private _menuGroupAbortController = new AbortController();

  override connectedCallback() {
    super.connectedCallback();
    this._updateSearchGroup();
    this.addEventListener('keydown', this._handleKeyDown);
  }

  override firstUpdated() {
    this._focusSearchInput();
  }

  override disconnectedCallback() {
    this.picker?.controller.abort();
    this.picker = undefined;
    if (this.focusFrame !== undefined) cancelAnimationFrame(this.focusFrame);
    this.focusFrame = undefined;
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = undefined;
    super.disconnectedCallback();
    this.removeEventListener('keydown', this._handleKeyDown);
    this._menuGroupAbortController.abort();
  }

  protected override willUpdate(_changedProperties: PropertyValues) {
    if (this.picker && this.picker.popup !== this.abortController)
      this.picker.controller.abort();
  }

  override render() {
    const {
      abortController,
      addChip,
      addImages,
      searchMenuConfig,
      docDisplayConfig,
    } = this;
    const search = this._menuGroupAbortController;
    const isCurrent = () =>
      this.isConnected &&
      this.abortController === abortController &&
      !abortController.signal.aborted &&
      this._menuGroupAbortController === search &&
      !search.signal.aborted &&
      this.addChip === addChip &&
      this.addImages === addImages &&
      this.searchMenuConfig === searchMenuConfig &&
      this.docDisplayConfig === docDisplayConfig;
    this.menuIsCurrent = isCurrent;
    this.activatedKey ??= this._flattenMenuGroup[0]?.key;
    return html`<div class="ai-add-popover" data-testid="ai-add-popover">
      ${this._renderSearchInput()} ${this._renderDivider()}
      ${this._renderMenuGroup(this._menuGroup, isCurrent)}
    </div>`;
  }

  private _renderSearchInput() {
    return html`<div class="search-input-wrapper">
      ${SearchIcon()}
      <input
        class="search-input"
        type="text"
        placeholder=${this._getPlaceholder()}
        .value=${this._query}
        @input=${this._onInput}
        @compositionend=${this._onCompositionEnd}
      />
    </div>`;
  }

  private _getPlaceholder() {
    switch (this._mode) {
      case AddPopoverMode.Tags:
        return 'Search tags';
      case AddPopoverMode.Collections:
        return 'Search collections';
      default:
        return 'Search docs, tags, collections';
    }
  }

  private _renderDivider() {
    return html`<div class="divider"></div>`;
  }

  private _renderNoResult() {
    return html`<div class="no-result">No Result</div>`;
  }

  private _renderMenuGroup(groups: MenuGroup[], isCurrent: () => boolean) {
    let startIndex = 0;
    return repeat(
      groups,
      group => group.name,
      (group, idx) => {
        const items = resolveSignal(group.items);

        const menuGroup = html`<div class="menu-group">
          ${
            items.length > 0
              ? this._renderMenuItems(group.name, items, startIndex, isCurrent)
              : (group.noResult?.() ?? this._renderNoResult())
          }
          ${
            idx < groups.length - 1
              ? (group.divider?.() ?? this._renderDivider())
              : ''
          }
        </div>`;
        startIndex += items.length;
        return menuGroup;
      }
    );
  }

  private _renderMenuItems(
    group: string,
    items: MenuItem[],
    startIndex: number,
    isCurrent: () => boolean
  ) {
    return html`<div class="menu-items">
      ${repeat(
        items,
        item => item.key,
        ({ key, name, icon, testId }, idx) => {
          const curIdx = startIndex + idx;
          const identity = JSON.stringify([group, key]);
          return html`<icon-button
            width="280px"
            height="30px"
            data-id=${key}
            data-index=${curIdx}
            data-menu-key=${identity}
            data-testid=${testId}
            .text=${name}
            hover=${this.activatedKey === identity}
            @click=${() => this._activateItem(identity, isCurrent)}
            @mousemove=${() => this._selectItem(identity, isCurrent)}
          >
            ${icon}
          </icon-button>`;
        }
      )}
    </div>`;
  }

  private _onCompositionEnd(event: CompositionEvent) {
    event.stopPropagation();
    this._updateQuery((event.target as HTMLInputElement).value.trim());
  }

  private _onInput(event: InputEvent) {
    if (event.isComposing) return;
    event.stopPropagation();
    this._updateQuery((event.target as HTMLInputElement).value.trim());
  }

  private _updateQuery(query: string) {
    this._query = query;
    this._updateSearchGroup();
  }

  private _resetMaxDisplay(group: MenuGroup) {
    group.maxDisplay = undefined;
    this.requestUpdate();
  }

  private _updateSearchGroup() {
    this._menuGroupAbortController.abort();
    this._menuGroupAbortController = new AbortController();
    this.activatedKey = undefined;
    switch (this._mode) {
      case AddPopoverMode.Tags: {
        this._searchGroups = [
          this.searchMenuConfig.getTagMenuGroup(
            this._query,
            this._addTagChip,
            this._menuGroupAbortController.signal
          ),
        ];
        break;
      }
      case AddPopoverMode.Collections: {
        this._searchGroups = [
          this.searchMenuConfig.getCollectionMenuGroup(
            this._query,
            this._addCollectionChip,
            this._menuGroupAbortController.signal
          ),
        ];
        break;
      }
      default: {
        const docGroup = this.searchMenuConfig.getDocMenuGroup(
          this._query,
          this._addDocChip,
          this._menuGroupAbortController.signal
        );
        if (!this._query) {
          this._searchGroups = [docGroup];
        } else {
          const tagGroup = this.searchMenuConfig.getTagMenuGroup(
            this._query,
            this._addTagChip,
            this._menuGroupAbortController.signal
          );
          const collectionGroup = this.searchMenuConfig.getCollectionMenuGroup(
            this._query,
            this._addCollectionChip,
            this._menuGroupAbortController.signal
          );
          const nothing = html``;
          this._searchGroups = [
            {
              ...docGroup,
              divider: () => nothing,
              noResult: () => nothing,
            },
            {
              ...tagGroup,
              divider: () => nothing,
              noResult: () => nothing,
            },
            {
              ...collectionGroup,
              divider: () => this._renderDivider(),
              noResult: () => {
                const hasNoResult = this._searchGroups.every(group => {
                  return resolveSignal(group.items).length === 0;
                });
                return hasNoResult ? this._renderNoResult() : nothing;
              },
            },
          ];
        }
        break;
      }
    }
  }

  private readonly _addDocChip = async (meta: DocMeta) => {
    if (!this.isConnected || this.abortController.signal.aborted) return;
    const { addChip } = this;
    const docId = meta.id;
    const mode = this.docDisplayConfig.getDocPrimaryMode(docId);
    const method = docId === this.docId ? 'cur-doc' : 'doc';
    this.abortController.abort();
    await addChip({
      docId,
      state: 'finished',
    });
    this._track(method, mode);
  };

  private readonly _addTagChip = async (tag: TagMeta) => {
    if (!this.isConnected || this.abortController.signal.aborted) return;
    const { addChip } = this;
    const tagId = tag.id;
    this.abortController.abort();
    await addChip({
      tagId,
      state: 'finished',
    });
    this._track('tags');
  };

  private readonly _addCollectionChip = async (collection: CollectionMeta) => {
    if (!this.isConnected || this.abortController.signal.aborted) return;
    const { addChip } = this;
    const collectionId = collection.id;
    this.abortController.abort();
    await addChip({
      collectionId,
      state: 'finished',
    });
    this._track('collections');
  };

  private readonly _handleKeyDown = (event: KeyboardEvent) => {
    const isCurrent = this.menuIsCurrent;
    if (event.isComposing || !isCurrent()) return;

    const { key } = event;

    if (key === 'ArrowDown' || key === 'ArrowUp') {
      event.preventDefault();
      const entries = this._flattenMenuGroup;
      const totalItems = entries.length;
      if (totalItems === 0) return;
      const currentIndex = entries.findIndex(
        entry => entry.key === this.activatedKey
      );
      const nextIndex =
        key === 'ArrowDown'
          ? (currentIndex + 1) % totalItems
          : (currentIndex < 0
              ? totalItems - 1
              : currentIndex - 1 + totalItems) % totalItems;
      this._selectItem(entries[nextIndex].key, isCurrent);
      this._scrollItemIntoView(isCurrent);
    } else if (key === 'Enter') {
      event.preventDefault();
      if (this.activatedKey !== undefined)
        this._activateItem(this.activatedKey, isCurrent);
    } else if (key === 'Escape') {
      event.preventDefault();
      this.abortController.abort();
    }
  };

  private _selectItem(key: string, isCurrent: () => boolean) {
    if (
      !isCurrent() ||
      !this._flattenMenuGroup.some(entry => entry.key === key)
    )
      return;
    this.activatedKey = key;
    this.requestUpdate();
  }

  private _activateItem(key: string, isCurrent: () => boolean) {
    if (!isCurrent()) return;
    const entry = this._flattenMenuGroup.find(entry => entry.key === key);
    if (!entry) return;
    try {
      Promise.resolve(entry.item.action()).catch(() => {
        console.warn('AI chat source could not be selected.');
      });
    } catch {
      console.warn('AI chat source could not be selected.');
    }
  }

  private _scrollItemIntoView(isCurrent: () => boolean) {
    if (this.scrollFrame !== undefined) cancelAnimationFrame(this.scrollFrame);
    const key = this.activatedKey;
    this.scrollFrame = requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      if (!isCurrent() || this.activatedKey !== key) return;
      const element = Array.from(
        this.renderRoot.querySelectorAll<HTMLElement>('[data-menu-key]')
      ).find(item => item.dataset.menuKey === key);
      if (element) {
        element.scrollIntoView({
          behavior: 'smooth',
          block: 'nearest',
        });
      }
    });
  }

  private _track(
    method: EventArgs['addEmbeddingDoc']['method'],
    type?: 'page' | 'edgeless'
  ) {
    const page = this.independentMode
      ? track.$.intelligence
      : track.$.chatPanel;
    page.chatPanelInput.addEmbeddingDoc({
      control: 'addButton',
      method,
      type,
    });
  }
}
