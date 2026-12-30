import {
  CodeBlockModel,
  type DocMode,
  DocModes,
  ImageBlockModel,
  type ParagraphBlockModel,
  type ReferenceInfo,
} from '@blocksuite/affine-model';
import { BlockSuiteError, ErrorCode } from '@blocksuite/global/exceptions';
import {
  BLOCK_ID_ATTR,
  type BlockComponent,
  BlockSelection,
  type EditorHost,
  PASTE_PLACE,
  type PastePlace,
  type TextRangePoint,
  TextSelection,
} from '@blocksuite/std';
import { isTypingOutside } from '@blocksuite/std/inline';
import {
  type BaseSelection,
  type BlockModel,
  type BlockSnapshot,
  type DeltaOperation,
  fromJSON,
  isPluginFlavour,
  type SliceSnapshot,
  type Text,
  transferHooks,
  type TransformerMiddleware,
} from '@blocksuite/store';
import * as Y from 'yjs';

import { REFERENCE_NODE } from '../../consts';
import { ImageSelection } from '../../selection';
import {
  NotificationProvider,
  ParseDocUrlProvider,
  type ParseDocUrlService,
  TelemetryProvider,
} from '../../services';
import type { AffineTextAttributes } from '../../types';
import { matchModels, referenceToNode } from '../../utils';

function findLastMatchingNode(
  root: BlockSnapshot[],
  fn: (node: BlockSnapshot) => boolean,
  skip: (node: BlockSnapshot) => boolean
): BlockSnapshot | null {
  let lastMatchingNode: BlockSnapshot | null = null;

  function traverse(node: BlockSnapshot) {
    if (skip(node)) return;
    if (fn(node)) {
      lastMatchingNode = node;
    }
    if (node.children) {
      for (const child of node.children) {
        traverse(child);
      }
    }
  }

  root.forEach(traverse);
  return lastMatchingNode;
}

class PointState {
  private readonly _blockFromPath = (id: string) => {
    const block = this.std.view.getBlock(id);
    if (!block) {
      throw new BlockSuiteError(
        ErrorCode.TransformerError,
        `Block not found when pasting: ${id}`
      );
    }
    return block;
  };

  readonly block: BlockComponent;

  readonly model: BlockModel;

  readonly text: Text;

  constructor(
    readonly std: EditorHost['std'],
    readonly point: TextRangePoint
  ) {
    this.block = this._blockFromPath(point.blockId);
    this.model = this.block.model;
    const text = this.model.text;
    if (!text) {
      console.error(this.point);
      throw new BlockSuiteError(
        ErrorCode.TransformerError,
        'Text point without text model'
      );
    }
    this.text = text;
  }
}

class PasteTr {
  // The block of an absent plugin is never rendered. Its text is the plugin's
  // data, so user text must not be merged with it.
  private readonly _isHidden = (snapshot: BlockSnapshot) =>
    this.std.store.schema.isUnknown(snapshot.flavour);

  // The text of such a line belongs to a block in it. See `Store.getMirror`.
  private readonly _isMirror = ({ flavour, children }: BlockSnapshot) =>
    children.some(
      child =>
        this.std.store.schema.get(child.flavour)?.model.mirror === flavour
    );

  // Text of a plugin block, present or absent, and the rows of a table are no
  // lines of the note. The text after the caret must not end up in them.
  private readonly _isOpaque = ({ flavour }: BlockSnapshot) =>
    isPluginFlavour(flavour) || flavour === 'affine:database';

  // find the last line, or else a block to focus
  private readonly _findLast = (content = this.snapshot.content) =>
    findLastMatchingNode(content, node => !!node.props.text, this._isOpaque) ??
    content.find(node => !this._isHidden(node));

  private readonly _getDeltas = () => {
    const firstTextSnapshot = this._textFromSnapshot(this.firstSnapshot!);
    const lastTextSnapshot = this._textFromSnapshot(this.lastSnapshot!);
    const fromDelta = this.pointState.text.sliceToDelta(
      0,
      this.pointState.point.index
    );
    const toDelta = this.pointState.text.sliceToDelta(
      this.pointState.point.index + this.pointState.point.length,
      this.pointState.text.length
    );
    const firstDelta = firstTextSnapshot.delta;
    const lastDelta = lastTextSnapshot.delta;
    return {
      firstTextSnapshot,
      lastTextSnapshot,
      fromDelta,
      toDelta,
      firstDelta,
      lastDelta,
    };
  };

  private readonly _isCode = () =>
    matchModels(this.pointState.model, [CodeBlockModel]);

  private readonly _mergeCode = () => {
    const deltas: DeltaOperation[] = [{ retain: this.pointState.point.index }];
    // if there is text selection, delete the text selected
    if (this.pointState.text.length - this.pointState.point.index > 0) {
      deltas.push({
        delete: this.pointState.text.length - this.pointState.point.index,
      });
    }
    // paste the text from the snapshot to code block
    this.snapshot.content.forEach((blockSnapshot, i) => {
      if (blockSnapshot.props.text && !this._isHidden(blockSnapshot)) {
        const text = this._textFromSnapshot(blockSnapshot);
        if (i > 0) {
          deltas.push({ insert: '\n' });
        }
        deltas.push(...text.delta);
      }
    });
    // paste the text after the text selection from the snapshot to code block
    const { toDelta } = this._getDeltas();
    if (toDelta.length > 0) {
      deltas.push(...toDelta);
    }
    this.pointState.text.applyDelta(deltas);
    this.snapshot.content = this.snapshot.content.filter(this._isHidden);
  };

  private readonly _mergeMultiple = () => {
    this._updateFlavour();

    const { lastTextSnapshot, toDelta, firstDelta, lastDelta } =
      this._getDeltas();

    this.pointState.text.applyDelta([
      { retain: this.pointState.point.index },
      this.pointState.text.length - this.pointState.point.index > 0
        ? { delete: this.pointState.text.length - this.pointState.point.index }
        : {},
      ...firstDelta,
    ]);

    const removedFirstSnapshot = this.snapshot.content.shift();
    this.pasteStartModelChildren = removedFirstSnapshot?.children ?? [];
    this.snapshot.content.unshift(...this.pasteStartModelChildren);

    this._updateSnapshot();

    lastTextSnapshot.delta = [...lastDelta, ...toDelta];
  };

  private readonly _mergeSingle = () => {
    this._updateFlavour();
    const { firstDelta } = this._getDeltas();
    const { index, length } = this.pointState.point;

    // Pastes a link
    if (length && firstDelta.length === 1 && firstDelta[0].attributes?.link) {
      this.pointState.text.format(index, length, firstDelta[0].attributes);
    } else {
      const ops: DeltaOperation[] = [{ retain: index }];
      if (length) ops.push({ delete: length });
      ops.push(...firstDelta);

      this.pointState.text.applyDelta(ops);
    }

    // Only the text was merged. Keep the blocks that belong to the line, such
    // as a plugin block. Code takes only text, so the user sees the others go.
    const [merged] = this.snapshot.content.splice(0, 1);
    this._updateSnapshot();
    this.pasteStartModelChildren = this._isCode()
      ? merged.children.filter(this._isHidden)
      : merged.children;
    this.snapshot.content.unshift(...this.pasteStartModelChildren);
  };

  private readonly _textFromSnapshot = (snapshot: BlockSnapshot) => {
    return (snapshot.props.text ?? { delta: [] }) as Record<
      'delta',
      DeltaOperation[]
    >;
  };

  private readonly _updateSnapshot = () => {
    if (this.snapshot.content.length === 0) {
      this.firstSnapshot = this.lastSnapshot = undefined;
      return;
    }
    this.firstSnapshot = this.snapshot.content[0];
    this.lastSnapshot = this._findLast();
  };

  private firstSnapshot?: BlockSnapshot;

  private readonly firstSnapshotIsPlainText: boolean;

  private readonly lastIndex: number;

  private lastSnapshot?: BlockSnapshot;

  private needCleanup = false;

  private pasteStartModelChildren: BlockSnapshot[] = [];

  private readonly pointState: PointState;

  /** Of the line, before the paste. */
  private readonly lineLength: number;

  canMerge = () => {
    if (this.snapshot.content.length === 0) {
      return false;
    }
    if (
      !this.firstSnapshot!.props.text ||
      this._isHidden(this.firstSnapshot!) ||
      // Merging the text of a plugin block would drop the block itself.
      ((isPluginFlavour(this.firstSnapshot!.flavour) ||
        this._isMirror(this.firstSnapshot!)) &&
        !this._isCode())
    ) {
      return false;
    }
    const firstTextSnapshot = this._textFromSnapshot(this.firstSnapshot!);
    const lastTextSnapshot = this._textFromSnapshot(this.lastSnapshot!);
    return (
      firstTextSnapshot &&
      lastTextSnapshot &&
      (this.pointState.text.length > 0 || this.firstSnapshotIsPlainText)
    );
  };

  convertToLinkedDoc = () => {
    const parseDocUrlService = this.std.getOptional(ParseDocUrlProvider);

    if (!parseDocUrlService) {
      return;
    }

    const linkToDocId = new Map<string, string | null>();

    for (const blockSnapshot of this.snapshot.content) {
      if (blockSnapshot.props.text && !isPluginFlavour(blockSnapshot.flavour)) {
        const [delta, transformed] = this._transformLinkDelta(
          this._textFromSnapshot(blockSnapshot).delta,
          linkToDocId,
          parseDocUrlService
        );
        const model = this.std.store.getBlock(blockSnapshot.id)?.model;
        if (transformed && model) {
          this.std.store.captureSync();
          this.std.store.transact(() => {
            const text = model.text as Text;
            text.clear();
            text.applyDelta(delta);
          });
        }
      }
    }

    const fromPointStateText = this.pointState.model.text;
    if (!fromPointStateText) {
      return;
    }
    const [delta, transformed] = this._transformLinkDelta(
      fromPointStateText.toDelta(),
      linkToDocId,
      parseDocUrlService
    );
    if (!transformed) {
      return;
    }
    this.std.store.captureSync();
    this.std.store.transact(() => {
      fromPointStateText.clear();
      fromPointStateText.applyDelta(delta);
    });
  };

  /** The user may type in a field, such as Ask AI, while the paste loads. */
  private readonly _select = (selected: BaseSelection) => {
    const { host, range, selection } = this.std;
    const select = () => selection.setGroup('note', [selected]);
    if (isTypingOutside(host)) {
      range.binding?.leaveCaret(select);
    } else {
      select();
    }
  };

  focusPasted = () => {
    const host = this.std.host;

    const cursorBlock =
      this.pointState.model.flavour === 'affine:code' || !this.lastSnapshot
        ? this.std.store.getBlock(this.pointState.model.id)
        : // It may have been left out.
          (this.std.store.getBlock(this.lastSnapshot.id) ??
          this.std.store.getBlock(this.pointState.model.id));
    if (!cursorBlock) {
      return;
    }
    const { model: cursorModel } = cursorBlock;

    host.updateComplete
      .then(() => {
        const target = this.std.host.querySelector<BlockComponent>(
          `[${BLOCK_ID_ATTR}="${cursorModel.id}"]`
        );
        if (!target) {
          return;
        }
        if (!cursorModel.text || isPluginFlavour(cursorModel.flavour)) {
          if (matchModels(cursorModel, [ImageBlockModel])) {
            const selection = this.std.selection.create(ImageSelection, {
              blockId: target.blockId,
            });
            this._select(selection);
            return;
          }
          const selection = this.std.selection.create(BlockSelection, {
            blockId: target.blockId,
          });
          this._select(selection);
          return;
        }
        const selection = this.std.selection.create(TextSelection, {
          from: {
            blockId: target.blockId,
            index: cursorModel.text ? this.lastIndex : 0,
            length: 0,
          },
          to: null,
        });
        this._select(selection);
      })
      .catch(console.error);
  };

  /**
   * Leave the caret with a user who went on elsewhere. In the line of the
   * paste, it moves with the text that was behind the place of the paste.
   */
  keepCaret = (kept: TextSelection) => {
    const { store, selection } = this.std;
    const { model, point } = this.pointState;
    const { from, to, reverse } = kept;
    const now = selection.find(TextSelection) ?? kept;
    if (![now.from, now.to].some(at => at?.blockId === model.id)) {
      return;
    }
    const target = this.needCleanup ? this.lastSnapshot : model;
    const line = target && store.getBlock(target.id)?.model;
    if (!line?.text) {
      this.focusPasted();
      return;
    }
    const added = line.text.length - this.lineLength;
    const move = (at: TextRangePoint): TextRangePoint => {
      const { blockId, index, length } = at;
      if (blockId !== model.id || index + length <= point.index) return at;
      return index > point.index
        ? { blockId: line.id, index: index + added, length }
        : { blockId: line.id, index, length: length + added };
    };
    const isTorn =
      line !== model &&
      from.blockId === model.id &&
      from.index <= point.index &&
      from.index + from.length > point.index;
    if (isTorn) {
      this.focusPasted();
      return;
    }
    this._select(
      selection.create(TextSelection, {
        from: move(from),
        to: to && move(to),
        reverse,
      })
    );
  };

  pasted = () => {
    const { store } = this.std;
    const { model } = this.pointState;
    const movePastedChildren = () => {
      const place = store.getParent(model);
      this.pasteStartModelChildren.forEach(({ id }) => {
        const child = store.getModelById(id);
        if (!child || !store.schema.isValid(child.flavour, model.flavour)) {
          return;
        }
        // What fits only in a line came in an empty one.
        const holder = store.getParent(child);
        store.moveBlocks([child], model);
        if (holder && holder !== place && !holder.children.length) {
          store.deleteBlock(holder);
        }
      });
    };

    // If only blocks that belong to the line, or hidden ones, were pasted, the
    // line stays as their visible place.
    const onlyNested = !this.lastSnapshot && this.snapshot.content.length > 0;
    if (
      onlyNested ||
      !(this.needCleanup || this.pointState.text.length === 0)
    ) {
      movePastedChildren();
      return;
    }

    if (this.lastSnapshot) {
      const lastModel = store.getBlock(this.lastSnapshot.id)?.model;
      if (!lastModel) {
        return;
      }
      // Otherwise they stay in the note when the line is deleted below.
      const accepted = model.children.every(child =>
        store.schema.isValid(child.flavour, lastModel.flavour)
      );
      if (accepted) store.moveBlocks(model.children, lastModel);
    }

    movePastedChildren();

    if (!this.firstSnapshotIsPlainText && this.pointState.text.length == 0) {
      // Its parent may not accept what is still nested in the empty line.
      store.deleteBlock(model, { deleteChildren: false });
    }
  };

  constructor(
    readonly std: EditorHost['std'],
    readonly text: TextSelection,
    readonly snapshot: SliceSnapshot
  ) {
    const { from } = text;

    this.pointState = new PointState(std, from);
    this.lineLength = this.pointState.text.length;

    this.firstSnapshot = snapshot.content[0];
    this.lastSnapshot = this._findLast();
    if (
      this.firstSnapshot !== this.lastSnapshot &&
      this.lastSnapshot?.props.text &&
      !matchModels(this.pointState.model, [CodeBlockModel])
    ) {
      const text = fromJSON(this.lastSnapshot.props.text) as Text;
      const doc = new Y.Doc();
      const temp = doc.getMap('temp');
      temp.set('text', text.yText);
      this.lastIndex = text.length;
    } else {
      const pastedLength = this.snapshot.content
        .filter(
          snapshot =>
            snapshot === this.lastSnapshot ||
            // Blocks behind the only line add nothing to it.
            (this.firstSnapshot !== this.lastSnapshot &&
              !this._isOpaque(snapshot))
        )
        .map(snapshot =>
          this._textFromSnapshot(snapshot)
            .delta.map(op => {
              if (op.insert) {
                return op.insert.length;
              } else if (op.delete) {
                return -op.delete;
              } else {
                return 0;
              }
            })
            .reduce((a, b) => a + b, 0)
        )
        .reduce((a, b) => a + b + 1, -1);
      this.lastIndex = this.pointState.point.index + Math.max(pastedLength, 0);
    }
    this.firstSnapshotIsPlainText =
      this.firstSnapshot.flavour === 'affine:paragraph' &&
      this.firstSnapshot.props.type === 'text';
  }

  private _transformLinkDelta(
    delta: DeltaOperation[],
    linkToDocId: Map<string, string | null>,
    parseDocUrlService: ParseDocUrlService
  ): [DeltaOperation[], boolean] {
    let transformed = false;
    const needToConvert = new Map<DeltaOperation, string>();
    for (const op of delta) {
      if (op.attributes?.link) {
        let docId = linkToDocId.get(op.attributes.link);
        if (!docId) {
          const searchResult = parseDocUrlService.parseDocUrl(
            op.attributes.link
          );
          if (searchResult) {
            const doc = this.std.workspace.getDoc(searchResult.docId);
            if (doc) {
              docId = doc.id;
              linkToDocId.set(op.attributes.link, doc.id);
            }
          }
        }
        if (docId) {
          needToConvert.set(op, docId);
        }
      }
    }
    const newDelta = delta.map(op => {
      if (!needToConvert.has(op)) {
        return { ...op };
      }

      const link = op.attributes?.link;

      if (!link) {
        return { ...op };
      }

      const pageId = needToConvert.get(op);

      if (!pageId) {
        // External link
        this.std.getOptional(TelemetryProvider)?.track('Link', {
          page: 'doc editor',
          category: 'pasted link',
          other: 'external link',
          type: 'link',
        });

        return { ...op };
      }

      const reference: AffineTextAttributes['reference'] = {
        pageId,
        type: 'LinkedPage',
      };
      // Title alias
      if (op.insert && op.insert !== REFERENCE_NODE && op.insert !== link) {
        reference.title = op.insert;
      }

      const extractedParams = extractSearchParams(link);
      const isLinkedBlock = extractedParams
        ? referenceToNode({ pageId, ...extractedParams })
        : false;

      Object.assign(reference, extractedParams);

      // Internal link
      this.std.getOptional(TelemetryProvider)?.track('LinkedDocCreated', {
        page: 'doc editor',
        category: 'pasted link',
        other: 'existing doc',
        type: isLinkedBlock ? 'block' : 'doc',
      });

      transformed = true;

      return {
        ...op,
        attributes: { reference },
        insert: REFERENCE_NODE,
      };
    });
    return [newDelta, transformed];
  }

  private _updateFlavour() {
    this.firstSnapshot!.flavour = this.pointState.model.flavour;
    if (this.firstSnapshot!.props.type) {
      this.firstSnapshot!.props.type = (
        this.pointState.model as ParagraphBlockModel
      ).props.type;
    }
  }

  merge() {
    const { firstSnapshot: first, lineLength, snapshot } = this;
    const { model } = this.pointState;
    this._merge();
    // An empty line takes the place of the pasted one, with its metadata.
    if (first?.pluginData && !lineLength && !this._isCode()) {
      const { store } = this.std;
      store.transact(() => {
        transferHooks.afterRebuild.forEach(fn =>
          fn(store.spaceDoc, model.id, first, snapshot.pageId)
        );
      });
    }
  }

  private _merge() {
    if (this.firstSnapshot === this.lastSnapshot) {
      this._mergeSingle();
      return;
    }

    if (this.pointState.model.flavour === 'affine:code') {
      this._mergeCode();
      return;
    }

    this.needCleanup = true;
    this._mergeMultiple();
  }
}

function flatNote(snapshot: SliceSnapshot) {
  if (snapshot.content[0]?.flavour === 'affine:note') {
    snapshot.content = snapshot.content[0].children;
  }
}

export const pasteMiddleware = (
  std: EditorHost['std']
): TransformerMiddleware => {
  return ({ slots, transformerConfigs }) => {
    const place = transformerConfigs.get(PASTE_PLACE) as PastePlace | undefined;
    let tr: PasteTr | undefined;
    // What the user has selected instead of the place of the paste.
    let kept: TextSelection | null | undefined;
    const beforeImportSubscription = slots.beforeImport.subscribe(payload => {
      if (payload.type === 'slice') {
        const { snapshot } = payload;
        flatNote(snapshot);

        const selected = std.selection.find(TextSelection);
        const text = place ? place.selection : selected;
        if (!text) {
          return;
        }
        if (!selected?.equals(text)) {
          kept = selected ?? null;
        }
        tr = new PasteTr(std, text, payload.snapshot);
        if (tr.canMerge()) {
          tr.merge();
          payload.merged = true;
        }
      }
    });
    const afterImportSubscription = slots.afterImport.subscribe(payload => {
      if (payload.type === 'slice' && payload.skipped.length) {
        std
          .getOptional(NotificationProvider)
          ?.toast('Some blocks cannot be added here and were left out.');
      }
      if (tr && payload.type === 'slice') {
        tr.pasted();
        if (kept === undefined) {
          tr.focusPasted();
        }
        tr.convertToLinkedDoc();
        if (kept) {
          tr.keepCaret(kept);
        }
      }
    });

    return () => {
      beforeImportSubscription.unsubscribe();
      afterImportSubscription.unsubscribe();
    };
  };
};

function extractSearchParams(link: string) {
  try {
    const url = new URL(link);
    const mode = url.searchParams.get('mode') as DocMode | undefined;

    if (mode && DocModes.includes(mode)) {
      const params: ReferenceInfo['params'] = { mode: mode as DocMode };
      const blockIds = url.searchParams
        .get('blockIds')
        ?.trim()
        .split(',')
        .map(id => id.trim())
        .filter(id => id.length);
      const elementIds = url.searchParams
        .get('elementIds')
        ?.trim()
        .split(',')
        .map(id => id.trim())
        .filter(id => id.length);

      if (blockIds?.length) {
        params.blockIds = blockIds;
      }

      if (elementIds?.length) {
        params.elementIds = elementIds;
      }

      return { params };
    }
  } catch (err) {
    console.error(err);
  }

  return null;
}
