import type {
  AffineInlineEditor,
  AffineTextAttributes,
} from '@blocksuite/affine-shared/types';
import {
  type Direction,
  getTextDirection,
} from '@blocksuite/affine-shared/utils';
import { IS_MAC } from '@blocksuite/global/env';
import { WithDisposable } from '@blocksuite/global/lit';
import { ShadowlessElement } from '@blocksuite/std';
import {
  type AttributeRenderer,
  InlineEditor,
  type InlineMarkdownMatch,
  type InlineRangeProvider,
  type VLine,
} from '@blocksuite/std/inline';
import type { DeltaInsert, Store } from '@blocksuite/store';
import { Text } from '@blocksuite/store';
import { effect, signal } from '@preact/signals-core';
import { css, html, nothing, type TemplateResult } from 'lit';
import { property, query, state } from 'lit/decorators.js';
import { classMap } from 'lit/directives/class-map.js';
import * as Y from 'yjs';
import { z } from 'zod';

import { FieldHistory } from './field-history.js';
import { onVBeforeinput, onVCompositionEnd } from './hooks.js';
import { followLine } from './line-direction.js';
import { getPrefixText } from './utils.js';

/** The same keys as those of the page. */
function getHistoryKey(event: KeyboardEvent) {
  if (event.altKey) return null;
  const key = event.key.toLowerCase();
  if (key === 'z' && (IS_MAC ? event.metaKey : event.ctrlKey)) {
    return event.shiftKey ? 'redo' : 'undo';
  }
  return key === 'y' && event.ctrlKey && !event.shiftKey && !IS_MAC
    ? 'redo'
    : null;
}

export class RichText extends WithDisposable(ShadowlessElement) {
  static override styles = css`
    rich-text {
      display: block;
      height: 100%;
      width: 100%;
      overflow-x: auto;
      overflow-y: hidden;

      scroll-margin-top: 50px;
      scroll-margin-bottom: 30px;
    }

    /* A line gives its direction to its bullet and its indent, not to the
      pictures, tables and other blocks in it. */
    [dir='auto'] > .affine-block-children-container > * {
      direction: ltr;
    }

    /* Brackets and slashes at the ends of code and addresses belong to them, also
      in text from right to left. The marks do not part a piece that has more than
      one format, as an isolation would. */
    rich-text code::before,
    rich-text code::after,
    rich-text .ltr-text::before,
    rich-text .ltr-text::after {
      content: '\\200E';
    }

    /* On the canvas each line has its own direction, as it is drawn. */
    rich-text.canvas-text v-line > div {
      unicode-bidi: plaintext;
    }

    .inline-editor {
      height: 100%;
      width: 100%;
      outline: none;
      cursor: text;
    }

    .inline-editor.readonly {
      cursor: default;
    }

    rich-text .nowrap-lines v-text span,
    rich-text .nowrap-lines v-element span {
      white-space: pre !important;
    }
  `;

  #verticalScrollContainer: HTMLElement | null = null;

  private readonly _inlineEditor$ = signal<AffineInlineEditor | null>(null);

  private readonly _onCopy = (e: ClipboardEvent) => {
    const inlineEditor = this.inlineEditor;
    if (!inlineEditor) return;

    const inlineRange = inlineEditor.getInlineRange();
    if (!inlineRange) return;

    const text = inlineEditor.yTextString.slice(
      inlineRange.index,
      inlineRange.index + inlineRange.length
    );

    e.clipboardData?.setData('text/plain', text);
    e.preventDefault();
    e.stopPropagation();
  };

  private readonly _onCut = (e: ClipboardEvent) => {
    const inlineEditor = this.inlineEditor;
    if (!inlineEditor) return;

    const inlineRange = inlineEditor.getInlineRange();
    if (!inlineRange) return;

    const text = inlineEditor.yTextString.slice(
      inlineRange.index,
      inlineRange.index + inlineRange.length
    );
    inlineEditor.deleteText(inlineRange);
    inlineEditor.setInlineRange({
      index: inlineRange.index,
      length: 0,
    });

    e.clipboardData?.setData('text/plain', text);
    e.preventDefault();
    e.stopPropagation();
  };

  private readonly _onPaste = (e: ClipboardEvent) => {
    const inlineEditor = this.inlineEditor;
    if (!inlineEditor) return;

    const inlineRange = inlineEditor.getInlineRange();
    if (!inlineRange) return;

    const text = e.clipboardData
      ?.getData('text/plain')
      ?.replace(/\r?\n|\r/g, '\n');
    if (!text) return;

    inlineEditor.insertText(inlineRange, text);
    inlineEditor.setInlineRange({
      index: inlineRange.index + text.length,
      length: 0,
    });

    e.preventDefault();
    e.stopPropagation();
  };

  private _isHere = false;

  /** The caret can be known only after the first letter, which is in this step. */
  beginStep() {
    if (!this.readonly) this._isHere = true;
  }

  /** The history of the note, if this text is in the note. */
  private get _sharedHistory() {
    const history = this.store?.history;
    return history?.undoManager === this.undoManager ? history : null;
  }

  private readonly _onHistoryKey = (event: KeyboardEvent) => {
    const what = getHistoryKey(event);
    if (!what) return;
    event.preventDefault();
    event.stopPropagation();
    if (this.readonly) return;
    const { store } = this;
    if (!store || !this._sharedHistory) {
      this.undoManager[what]();
    } else if (what === 'undo' ? store.canUndo : store.canRedo) {
      store[what]();
    }
  };

  /** Whether Undo can put the caret into this text. */
  get canEnter() {
    return !this.readonly || !!this.enter;
  }

  get text() {
    return this._yText;
  }

  private get _yText() {
    return this.yText instanceof Text ? this.yText.yText : this.yText;
  }

  get inlineEditor() {
    return this._inlineEditor$.value;
  }

  get inlineEditorContainer() {
    return this._inlineEditorContainer;
  }

  /** That of the first letter, also of the title of a linked note. */
  get direction(): Direction | null {
    return (
      this._direction ??
      getTextDirection(this._inlineEditorContainer?.textContent ?? '')
    );
  }

  /** How the line runs, with or without a letter. */
  get flow(): Direction {
    return this.direction ?? (this.isAfterRtl ? 'rtl' : 'ltr');
  }

  private _direction: Direction | null | undefined = undefined;

  private readonly _updateDirection = () => {
    const direction = getTextDirection(this._yText.toString());
    if (direction !== this._direction) {
      this._direction = direction;
      followLine(this, !direction);
      this.dispatchEvent(new Event('line-direction', { bubbles: true }));
    }
  };

  private _init() {
    if (this.inlineEditor) {
      console.error('Inline editor already exists.');
      return;
    }

    if (!this.enableFormat) {
      this.attributesSchema = z.object({});
    }

    // init inline editor
    this._inlineEditor$.value = new InlineEditor<AffineTextAttributes>(
      this._yText,
      {
        isEmbed: delta => this.embedChecker(delta),
        hooks: {
          beforeinput: onVBeforeinput,
          compositionEnd: onVCompositionEnd,
        },
        inlineRangeProvider: this.inlineRangeProvider,
        vLineRenderer: this.vLineRenderer,
      }
    );
    const inlineEditor = this._inlineEditor$.value;
    const { yText } = inlineEditor;
    this._updateDirection();
    yText.observe(this._updateDirection);
    inlineEditor.disposables.add(() => yText.unobserve(this._updateDirection));
    if (this.attributesSchema) {
      inlineEditor.setAttributeSchema(this.attributesSchema);
    }
    if (this.attributeRenderer) {
      inlineEditor.setAttributeRenderer(this.attributeRenderer);
    }

    const markdownMatches = this.markdownMatches;
    if (markdownMatches) {
      const markdownTransform = (isEnter: boolean = false) => {
        let inlineRange = inlineEditor.getInlineRange();
        if (!inlineRange) return false;

        let prefixText = getPrefixText(inlineEditor);
        if (isEnter) prefixText = `${prefixText} `;

        for (const match of markdownMatches) {
          const { pattern, action } = match;
          if (prefixText.match(pattern)) {
            if (isEnter) {
              inlineEditor.insertText(
                {
                  index: inlineRange.index,
                  length: 0,
                },
                ' '
              );
              inlineEditor.setInlineRange({
                index: inlineRange.index + 1,
                length: 0,
              });
              inlineRange = inlineEditor.getInlineRange();
              if (!inlineRange) return false;
            }

            action({
              inlineEditor,
              prefixText,
              inlineRange,
              pattern,
              undoManager: this.undoManager,
            });
            return true;
          }
        }
        return false;
      };

      inlineEditor.disposables.add(
        inlineEditor.slots.inputting.subscribe(data => {
          if (!inlineEditor.isComposing && data === ' ') {
            markdownTransform();
          }
        })
      );

      inlineEditor.disposables.add(
        inlineEditor.slots.keydown.subscribe(event => {
          if (event.key === 'Enter' && markdownTransform(true)) {
            event.stopPropagation();
            event.preventDefault();
          }
        })
      );
    }

    // What the user types here is a step of its own, and so is what comes after.
    inlineEditor.disposables.add(
      effect(() => {
        const wasHere = this._isHere;
        this._isHere = !!inlineEditor.inlineRange$.value;
        if (this._isHere !== wasHere) {
          this._sharedHistory?.undoManager.stopCapturing();
        }
      })
    );

    // init auto scroll
    inlineEditor.disposables.add(
      effect(() => {
        const inlineRange = inlineEditor.inlineRange$.value;
        if (!inlineRange) return;

        // lazy
        const verticalScrollContainer =
          this.#verticalScrollContainer ||
          (this.#verticalScrollContainer =
            this.verticalScrollContainerGetter?.() || null);

        inlineEditor
          .waitForUpdate()
          .then(() => {
            if (!inlineEditor.mounted || inlineEditor.rendering) return;

            const range = inlineEditor.toDomRange(inlineRange);
            if (!range) return;

            if (verticalScrollContainer) {
              const nativeRange = inlineEditor.getNativeRange();
              if (
                !nativeRange ||
                nativeRange.commonAncestorContainer.parentElement?.contains(
                  inlineEditor.rootElement
                )
              )
                return;

              const containerRect =
                verticalScrollContainer.getBoundingClientRect();
              const rangeRect = range.getBoundingClientRect();

              if (rangeRect.top < containerRect.top) {
                this.scrollIntoView({ block: 'start' });
              } else if (rangeRect.bottom > containerRect.bottom) {
                this.scrollIntoView({ block: 'end' });
              }
            }

            // scroll container is this
            if (this.enableAutoScrollHorizontally) {
              const containerRect = this.getBoundingClientRect();
              const rangeRect = range.getBoundingClientRect();

              let scrollLeft = this.scrollLeft;
              if (
                rangeRect.left + rangeRect.width >
                containerRect.left + containerRect.width
              ) {
                scrollLeft +=
                  rangeRect.left +
                  rangeRect.width -
                  (containerRect.left + containerRect.width) +
                  2;
              } else if (
                this.flow === 'rtl' &&
                rangeRect.left < containerRect.left
              ) {
                scrollLeft += rangeRect.left - containerRect.left - 2;
              }
              this.scrollLeft = scrollLeft;
            }
          })
          .catch(console.error);
      })
    );

    inlineEditor.mount(
      this.inlineEditorContainer,
      this.inlineEventSource,
      this.readonly
    );
  }

  private _unmount() {
    followLine(this, false);
    this._direction = undefined;
    if (this.inlineEditor?.mounted) {
      this.inlineEditor.unmount();
    }
    this._inlineEditor$.value = null;
  }

  override connectedCallback() {
    super.connectedCallback();

    if (!this._yText) {
      console.error('rich-text need yText to init.');
      return;
    }
    if (!this._yText.doc) {
      console.error('yText should be bind to yDoc.');
      return;
    }

    if (!this.undoManager) {
      const shared = this.store?.history.undoManager;
      this.undoManager =
        shared?.doc === this._yText.doc
          ? shared
          : new Y.UndoManager(this._yText, {
              trackedOrigins: new Set([this._yText.doc.clientID]),
            });
    }
    if (this._sharedHistory) {
      this.disposables.addFromEvent(this, 'focusin', () =>
        this.undoManager.stopCapturing()
      );
    }

    if (this.enableUndoRedo) {
      // First, because some cells keep all keys to themselves.
      this.disposables.addFromEvent(this, 'keydown', this._onHistoryKey, true);
      this.disposables.add(FieldHistory.of(this.undoManager).add(this));
    }

    if (this.enableClipboard) {
      this.disposables.addFromEvent(this, 'copy', this._onCopy);
      this.disposables.addFromEvent(this, 'cut', this._onCut);
      this.disposables.addFromEvent(this, 'paste', this._onPaste);
    }

    this.updateComplete
      .then(() => {
        if (!this.isConnected) return;
        this._unmount();
        this._init();

        this.disposables.add({
          dispose: () => {
            this._unmount();
          },
        });
      })
      .catch(console.error);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    followLine(this, false);
  }

  override async getUpdateComplete(): Promise<boolean> {
    const result = await super.getUpdateComplete();
    await this.inlineEditor?.waitForUpdate();
    return result;
  }

  override render() {
    const classes = classMap({
      'inline-editor': true,
      'nowrap-lines': !this.wrapText,
      readonly: this.readonly,
    });

    return html`<div
        contenteditable=${this.readonly ? 'false' : 'true'}
        class=${classes}
      ></div>
      ${this.isAfterRtl ? html`<span hidden>‏</span>` : nothing}`;
  }

  override updated(changedProperties: Map<string | number | symbol, unknown>) {
    const inlineEditor = this.inlineEditor;
    if (inlineEditor && this._yText && this._yText !== inlineEditor.yText) {
      this._unmount();
      this._init();
      return;
    }
    if (this.inlineEditor && changedProperties.has('readonly')) {
      this.inlineEditor.setReadonly(this.readonly);
    }
  }

  @query('.inline-editor')
  private accessor _inlineEditorContainer!: HTMLDivElement;

  @property({ attribute: false })
  accessor attributeRenderer: AttributeRenderer | undefined = undefined;

  @property({ attribute: false })
  accessor attributesSchema: z.ZodSchema | undefined = undefined;

  @property({ attribute: false })
  accessor embedChecker: <
    TextAttributes extends AffineTextAttributes = AffineTextAttributes,
  >(
    delta: DeltaInsert<TextAttributes>
  ) => boolean = () => false;

  @property({ attribute: false })
  accessor enableAutoScrollHorizontally = true;

  // If it is true rich-text will prevent events related to clipboard bubbling up and handle them by itself.
  @property({ attribute: false })
  accessor enableClipboard = true;

  // `attributesSchema` will be overwritten to `z.object({})` if `enableFormat` is false.
  @property({ attribute: false })
  accessor enableFormat = true;

  // If it is false, the page handles the keys for Undo and Redo and puts the caret
  // back, as for the lines of a note.
  @property({ attribute: false })
  accessor enableUndoRedo = true;

  @property({ attribute: false })
  accessor inlineEventSource: HTMLElement | undefined = undefined;

  @property({ attribute: false })
  accessor inlineRangeProvider: InlineRangeProvider | undefined = undefined;

  /** The direction of a line without letters. */
  @state()
  accessor isAfterRtl = false;

  @property({ attribute: false })
  accessor markdownMatches: InlineMarkdownMatch<AffineTextAttributes>[] = [];

  @property({ attribute: false })
  accessor readonly = false;

  // Lets the user type here, if that needs more than the focus. Returns whether
  // that was not so before.
  @property({ attribute: false })
  accessor enter: (() => boolean) | undefined = undefined;

  // The store of the note that the text is in. Then its history is that of the
  // note, as for the lines of the note.
  @property({ attribute: false })
  accessor store: Store | undefined = undefined;

  // rich-text will create a undoManager if neither it nor `store` is provided.
  @property({ attribute: false })
  accessor undoManager!: Y.UndoManager;

  @property({ attribute: false })
  accessor verticalScrollContainerGetter:
    | (() => HTMLElement | null)
    | undefined = undefined;

  @property({ attribute: false })
  accessor vLineRenderer: ((vLine: VLine) => TemplateResult) | undefined;

  @property({ attribute: false })
  accessor wrapText = true;

  @property({ attribute: false })
  accessor yText!: Y.Text | Text;
}
