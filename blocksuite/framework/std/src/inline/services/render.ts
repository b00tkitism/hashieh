import { BlockSuiteError, ErrorCode } from '@blocksuite/global/exceptions';
import type { BaseTextAttributes } from '@blocksuite/store';
import { html, render } from 'lit';
import { repeat } from 'lit/directives/repeat.js';
import * as Y from 'yjs';

import type { VLine } from '../components/v-line.js';
import type { InlineEditor } from '../inline-editor.js';
import { isFocusOutside, isTypingOutside } from '../range/active.js';
import type { InlineRange } from '../types.js';
import { deltaInsertsToChunks } from '../utils/delta-convert.js';

// An embedder sets this key in `transaction.meta` when it edits text by itself.
// Nobody else moves the caret then, so it has to stay with the text around it,
// as it does for edits from other devices.
const externalEdit = 'blocksuite:external-edit';

export class RenderService<TextAttributes extends BaseTextAttributes> {
  private _pendingRemoteInlineRangeSync = false;

  /** The user changed the text, for example with a menu, and goes on in it. */
  private _changedByUser = false;

  private _carriageReturnValidationCounter = 0;

  private _renderVersion = 0;

  private readonly _syncRemoteInlineRange = (keepsFocus: boolean) => {
    const inlineRange = this.editor.inlineRange$.peek();
    if (!inlineRange) return;

    const lastStartRelativePosition = this.editor.lastStartRelativePosition;
    const lastEndRelativePosition = this.editor.lastEndRelativePosition;
    if (!lastStartRelativePosition || !lastEndRelativePosition) return;

    const doc = this.editor.yText.doc;
    if (!doc) {
      console.error('doc is not found when syncing yText');
      return;
    }
    const absoluteStart = Y.createAbsolutePositionFromRelativePosition(
      lastStartRelativePosition,
      doc
    );
    const absoluteEnd = Y.createAbsolutePositionFromRelativePosition(
      lastEndRelativePosition,
      doc
    );

    const startIndex = absoluteStart?.index;
    const endIndex = absoluteEnd?.index;
    if (startIndex == null || endIndex == null) return;

    const newInlineRange: InlineRange = {
      index: startIndex,
      length: endIndex - startIndex,
    };
    if (!this.editor.isValidInlineRange(newInlineRange)) return;

    if (!keepsFocus) {
      this.editor.setInlineRange(newInlineRange);
      return;
    }
    this.editor.rangeService.keepInlineRange(newInlineRange);
  };

  private _stopWaiting: (() => void) | null = null;
  /** Until the user comes back, the page has a wrong selection in this line. */
  get isWaitingForUser() {
    return !!this._stopWaiting;
  }

  /**
   * A line that is drawn again loses its place in the selection of the page.
   * To set that would also move the focus, so wait until the user comes back.
   */
  private readonly _syncOnReturn = (rootElement: HTMLElement) => {
    const host = rootElement.closest<HTMLElement>('editor-host');
    if (!host || this._stopWaiting || !this.editor.inlineRange$.peek()) return;

    const onFocus = ({ target }: FocusEvent) => {
      if (!(target instanceof Node && host.contains(target))) return;
      this._stopWaiting?.();
      if (target.contains(rootElement) && this.editor.inlineRange$.peek()) {
        this.editor.syncInlineRange();
      }
    };
    document.addEventListener('focusin', onFocus);
    this._stopWaiting = () => {
      document.removeEventListener('focusin', onFocus);
      this._stopWaiting = null;
    };
  };

  private readonly _onYTextChange = (
    _: Y.YTextEvent,
    transaction: Y.Transaction
  ) => {
    this.editor.slots.textChange.next();

    const yText = this.editor.yText;

    if (
      (this._carriageReturnValidationCounter++ & 0x3f) === 0 &&
      yText.toString().includes('\r')
    ) {
      throw new BlockSuiteError(
        ErrorCode.InlineEditorError,
        'yText must not contain "\\r" because it will break the range synchronization'
      );
    }

    if (!transaction.local || transaction.meta.has(externalEdit)) {
      this._pendingRemoteInlineRangeSync = true;
    } else {
      this._changedByUser = true;
    }

    this.render();
  };

  mount = () => {
    const editor = this.editor;
    const yText = editor.yText;

    yText.observe(this._onYTextChange);
    editor.disposables.add({
      dispose: () => {
        yText.unobserve(this._onYTextChange);
        this._pendingRemoteInlineRangeSync = false;
        this._stopWaiting?.();
      },
    });
  };

  private _rendering = false;
  get rendering() {
    return this._rendering;
  }
  // render current deltas to VLines
  render = () => {
    if (!this.editor.rootElement) return;

    const renderVersion = ++this._renderVersion;
    this._rendering = true;

    const rootElement = this.editor.rootElement;
    const embedDeltas = this.editor.deltaService.embedDeltas;
    const chunks = deltaInsertsToChunks(embedDeltas);

    let deltaIndex = 0;
    // every chunk is a line
    const lines = chunks.map((chunk, lineIndex) => {
      if (lineIndex > 0) {
        deltaIndex += 1; // for '\n'
      }

      const lineStartOffset = deltaIndex;
      if (chunk.length > 0) {
        const elements: VLine['elements'] = chunk.map(delta => {
          const startOffset = deltaIndex;
          deltaIndex += delta.insert.length;
          const endOffset = deltaIndex;

          return [
            html`<v-element
              .inlineEditor=${this.editor}
              .delta=${{
                insert: delta.insert,
                attributes: this.editor.attributeService.normalizeAttributes(
                  delta.attributes
                ),
              }}
              .startOffset=${startOffset}
              .endOffset=${endOffset}
              .lineIndex=${lineIndex}
            ></v-element>`,
            delta,
          ];
        });

        return html`<v-line
          .elements=${elements}
          .index=${lineIndex}
          .startOffset=${lineStartOffset}
          .endOffset=${deltaIndex}
        ></v-line>`;
      } else {
        return html`<v-line
          .elements=${[]}
          .index=${lineIndex}
          .startOffset=${lineStartOffset}
          .endOffset=${deltaIndex}
        ></v-line>`;
      }
    });

    try {
      render(
        repeat(
          lines.map((line, i) => ({ line, index: i })),
          entry => entry.index,
          entry => entry.line
        ),
        rootElement
      );
    } catch {
      // Lit may be crashed by IME input and we need to rerender whole editor for it
      this.editor.rerenderWholeEditor();
    }

    this.editor
      .waitForUpdate()
      .then(() => {
        if (renderVersion !== this._renderVersion) return;
        // A line that is drawn again by itself must not take the focus out of a
        // field or away from a button, which would then not get the next key.
        const keepsFocus =
          isTypingOutside(rootElement) ||
          (!this._changedByUser && isFocusOutside(rootElement));
        this._changedByUser = false;
        if (this._pendingRemoteInlineRangeSync) {
          this._pendingRemoteInlineRangeSync = false;
          this._syncRemoteInlineRange(keepsFocus);
        }
        this._rendering = false;
        this.editor.slots.renderComplete.next();
        if (!keepsFocus) {
          this.editor.syncInlineRange();
        } else if (rootElement.isConnected && isFocusOutside(rootElement)) {
          this._syncOnReturn(rootElement);
        }
      })
      .catch(error => {
        if (renderVersion === this._renderVersion) {
          this._rendering = false;
        }
        console.error(error);
      });
  };

  rerenderWholeEditor = () => {
    const rootElement = this.editor.rootElement;

    if (!rootElement || !rootElement.isConnected) return;

    rootElement.replaceChildren();
    // Because we bypassed Lit and disrupted the DOM structure, this will cause an inconsistency in the original state of `ChildPart`.
    // Therefore, we need to remove the original `ChildPart`.
    // https://github.com/lit/lit/blob/a2cd76cfdea4ed717362bb1db32710d70550469d/packages/lit-html/src/lit-html.ts#L2248

    delete (rootElement as any)['_$litPart$'];
    this.render();
  };

  waitForUpdate = async () => {
    if (!this.editor.rootElement) return;
    const vLines = Array.from(
      this.editor.rootElement.querySelectorAll('v-line')
    );
    await Promise.all(vLines.map(line => line.updateComplete));
  };

  constructor(readonly editor: InlineEditor<TextAttributes>) {}
}
