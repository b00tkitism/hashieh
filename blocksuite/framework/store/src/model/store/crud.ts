import { BlockSuiteError, ErrorCode } from '@blocksuite/global/exceptions';
import * as Y from 'yjs';

import { SYS_KEYS } from '../../consts.js';
import { isPathIn } from '../../reactive/flat-native-y/utils.js';
import { isPureObject, native2Y } from '../../reactive/index.js';
import type { Schema } from '../../schema/index.js';
import { transferHooks } from '../../transfer-hooks.js';
import type { BlockModel } from '../block/block-model.js';
import type { YBlock } from '../block/types.js';
import { internalPrimitives } from '../block/zod.js';
import { flattenProps } from './utils.js';

export class DocCRUD {
  get root(): string | null {
    let rootId: string | null = null;
    this._yBlocks.forEach(yBlock => {
      const flavour = yBlock.get('sys:flavour') as string;
      const schema = this._schema.flavourSchemaMap.get(flavour);
      if (!schema) return;

      if (schema.model.role === 'root') {
        rootId = yBlock.get('sys:id') as string;
      }
    });
    return rootId;
  }

  constructor(
    private readonly _yBlocks: Y.Map<YBlock>,
    private readonly _schema: Schema,
    private readonly _newId: () => string
  ) {}

  private _getSiblings<T>(
    id: string,
    fn: (index: number, parent: YBlock) => T
  ) {
    const parentId = this.getParent(id);
    if (!parentId) return null;
    const parent = this._yBlocks.get(parentId);
    if (!parent) return null;

    const children = parent.get('sys:children');
    const index = children.toArray().indexOf(id);
    if (index === -1) return null;

    return fn(index, parent);
  }

  /**
   * A block without a parent is lost for the user, although it stays in the
   * document. Give the children of a deleted block a place, unless another
   * block already lists them: at the position of the deleted block, or after
   * the nearest container that does not accept them.
   *
   * A block that belongs only into the deleted type has no such place. The
   * transcript of an attachment is a part of it and goes with it. What is
   * nested in a line is not: the line often only changes its type or joins
   * another one. An empty line of the old type then holds the block.
   */
  private _keepDetachedChildren(
    children: string[],
    parent: string,
    index: number,
    deleted: string
  ) {
    const { root } = this;
    if (children.length === 0 || !root) return;
    const attached = new Set<string>();
    const visit = (id: string) => {
      if (attached.has(id)) return;
      attached.add(id);
      this._yBlocks.get(id)?.get('sys:children').forEach(visit);
    };
    visit(root);

    const detached = children.filter(
      id => this._yBlocks.has(id) && !attached.has(id)
    );
    const flavourOf = (id: string) =>
      this._yBlocks.get(id)?.get('sys:flavour') as string;
    const deletedFlavour = flavourOf(deleted);
    const isLine =
      this._yBlocks.get(deleted)?.get('prop:text') instanceof Y.Text;
    const canHold = this._schema.isValid(deletedFlavour, flavourOf(parent));
    let holder: string | undefined;
    // Insert from last to first, so that the position stays the same.
    detached.reverse().forEach(id => {
      let target = parent;
      let position = index;
      while (!this._schema.isValid(flavourOf(id), flavourOf(target))) {
        const next = this.getParent(target);
        // The page itself accepts it, but shows only notes and the canvas.
        if (!next || next === root) {
          const owners = this._modelSchemaOf(id)?.parent;
          if (owners?.length && owners.every(own => own === deletedFlavour)) {
            if (!isLine) {
              this._deleteNested(id);
              return;
            }
            if (canHold) {
              if (!holder) {
                holder = this._newId();
                this.addBlock(holder, deletedFlavour, {}, parent, index);
              }
              target = holder;
              position = 0;
              break;
            }
          }
          // No container accepts it. Keep it close to where it was.
          target = parent;
          position = index;
          break;
        }
        position =
          this._yBlocks
            .get(next)!
            .get('sys:children')
            .toArray()
            .indexOf(target) + 1;
        target = next;
      }
      this._yBlocks.get(target)!.get('sys:children').insert(position, [id]);
    });
  }

  /** Delete a block that no other block lists, and all blocks in it. */
  private _deleteNested(id: string, isKept?: (id: string) => boolean) {
    if (isKept?.(id)) return;
    const yBlock = this._yBlocks.get(id);
    if (!yBlock) return;
    yBlock
      .get('sys:children')
      .forEach(child => this._deleteNested(child, isKept));
    transferHooks.beforeDelete.forEach(fn => fn(this._yBlocks.doc, id));
    this._yBlocks.delete(id);
  }

  /**
   * The parent that only repeats the text of this block for clients without
   * its schema: this block is its first child, and nobody changed the text. A
   * block that shows a part of the parent stays with it, see `frames`.
   */
  getMirror(id: string): string | null {
    const block = this._yBlocks.get(id);
    const { mirror: flavour, frames } = this._modelSchemaOf(id) ?? {};
    if (!block || !flavour) return null;
    const parentId = this.getParent(id);
    const parent = parentId ? this._yBlocks.get(parentId) : undefined;
    if (!parentId || parent?.get('sys:flavour') !== flavour) return null;
    const children = parent.get('sys:children').toArray();
    // A client without this block can add a line before it.
    const first = frames
      ? children.find(child => this._modelSchemaOf(child)?.frames)
      : children[0];
    if (first !== id) return null;
    const text = block.get('prop:text')?.toString();
    return frames?.includes('text') ||
      (text !== undefined && parent.get('prop:text')?.toString() === text)
      ? parentId
      : null;
  }

  private _modelSchemaOf(id: string) {
    const flavour = this._yBlocks.get(id)?.get('sys:flavour');
    return this._schema.get(flavour as string)?.model;
  }

  /** The child that shows a part of this block. See `frames`. */
  private _getFrame(id: string) {
    const children = this._yBlocks.get(id)?.get('sys:children').toArray();
    return children?.find(
      child =>
        this._modelSchemaOf(child)?.frames && this.getMirror(child) === id
    );
  }

  /** Move what else a mirror holds out of it, to the lines after it. */
  private _emptyMirror(mirror: string, id: string) {
    const parent = this.getParent(mirror);
    if (!parent) return;
    const children = this._yBlocks.get(mirror)!.get('sys:children');
    const others = children.toArray().filter(child => child !== id);
    if (!others.length) return;
    others.forEach(child =>
      children.delete(children.toArray().indexOf(child), 1)
    );
    const siblings = this._yBlocks.get(parent)!.get('sys:children');
    this._keepDetachedChildren(
      others,
      parent,
      siblings.toArray().indexOf(mirror) + 1,
      mirror
    );
  }

  addBlock(
    id: string,
    flavour: string,
    initialProps: Record<string, unknown> = {},
    parent?: string | null,
    parentIndex?: number
  ) {
    const schema = this._schema.resolve(flavour);
    if (!schema) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        `schema for flavour: ${flavour} not found`
      );
    }

    const hasBlock = this._yBlocks.has(id);
    if (hasBlock) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        `Should not add existing block: ${id}`
      );
    }

    const parentFlavour = parent
      ? this._yBlocks.get(parent)?.get('sys:flavour')
      : undefined;

    this._schema.validateExisting(flavour, parentFlavour as string);

    const yBlock = new Y.Map() as YBlock;
    this._yBlocks.set(id, yBlock);

    const version = schema.version;
    const children = (
      initialProps.children as undefined | (string | BlockModel)[]
    )?.map(child => (typeof child === 'string' ? child : child.id));

    yBlock.set('sys:id', id);
    yBlock.set('sys:flavour', flavour);
    yBlock.set('sys:version', version);
    yBlock.set('sys:children', Y.Array.from(children ?? []));

    const defaultProps = schema.model.props?.(internalPrimitives) ?? {};
    const props = {
      ...defaultProps,
      ...initialProps,
    };

    delete props.id;
    delete props.flavour;
    delete props.children;

    const isFlatData = schema.model.isFlatData;
    if (isFlatData) {
      Object.entries(flattenProps(props)).forEach(([path, value]) => {
        yBlock.set(`prop:${path}`, native2Y(value));
      });
    } else {
      Object.entries(props).forEach(([key, value]) => {
        if (value === undefined) return;

        yBlock.set(`prop:${key}`, native2Y(value));
      });
    }

    const parentId =
      parent ?? (schema.model.role === 'root' ? null : this.root);

    if (!parentId) return;

    const yParent = this._yBlocks.get(parentId);
    if (!yParent) return;

    const yParentChildren = yParent.get('sys:children') as Y.Array<string>;
    const index =
      parentIndex != null
        ? parentIndex > yParentChildren.length
          ? yParentChildren.length
          : parentIndex
        : yParentChildren.length;
    yParentChildren.insert(index, [id]);
  }

  deleteBlock(
    id: string,
    options: {
      bringChildrenTo?: string;
      bringRejectedTo?: string;
      bringRejectedAt?: number;
      deleteChildren?: boolean;
      keepHiddenChildren?: boolean;
      keepMirror?: boolean;
    } = {
      deleteChildren: true,
    }
  ) {
    const {
      bringChildrenTo,
      bringRejectedTo,
      bringRejectedAt,
      deleteChildren,
      keepHiddenChildren,
      keepMirror,
    } = options;
    if (bringChildrenTo && deleteChildren) {
      console.error(
        'Cannot bring children to another block and delete them at the same time'
      );
      return;
    }

    const yModel = this._yBlocks.get(id);
    if (!yModel) return;
    const mirror = this.getMirror(id);
    const framed = this._modelSchemaOf(id)?.frames ?? [];

    const yModelChildren = yModel.get('sys:children') as Y.Array<string>;

    const parent = this.getParent(id);

    if (!parent) return;
    const yParent = this._yBlocks.get(parent) as YBlock;
    const yParentChildren = yParent.get('sys:children') as Y.Array<string>;
    const modelIndex = yParentChildren.toArray().indexOf(id);
    const flavourOf = (id: string) =>
      this._yBlocks.get(id)?.get('sys:flavour') as string;
    const isRejected = (child: string, target: string) =>
      this._yBlocks.has(child) &&
      !this._schema.isValid(flavourOf(child), flavourOf(target));
    const rejected: string[] = [];

    // A transaction does not roll back. Check everything that can be refused
    // before the first change, or a refusal leaves the children detached.
    if (bringChildrenTo && yModelChildren.length > 0) {
      const target = this._yBlocks.get(bringChildrenTo);
      if (!target) {
        throw new BlockSuiteError(
          ErrorCode.ModelCRUDError,
          `Cannot bring children to missing block: ${bringChildrenTo}`
        );
      }
      const targetFlavour = target.get('sys:flavour');
      yModelChildren.forEach(child => {
        if (bringRejectedTo && isRejected(child, bringChildrenTo)) {
          rejected.push(child);
          return;
        }
        const childModel = this._yBlocks.get(child);
        if (!childModel) return;
        this._schema.validate(
          childModel.get('sys:flavour') as string,
          targetFlavour as string
        );
      });
    }

    // A frame is nothing without the block that it is around.
    const frame = deleteChildren ? undefined : this._getFrame(id);
    if (frame) {
      yModelChildren.delete(yModelChildren.toArray().indexOf(frame), 1);
      transferHooks.beforeDelete.forEach(fn => fn(this._yBlocks.doc, frame));
      this._yBlocks.delete(frame);
    }

    if (modelIndex > -1) {
      yParentChildren.delete(modelIndex, 1);
    }

    const apply = () => {
      if (bringChildrenTo) {
        const children = yModelChildren
          .toArray()
          .filter(child => !rejected.includes(child));
        const bringChildrenToModel = () => {
          if (bringChildrenTo === parent) {
            // When bring children to parent, insert children to the original position of model
            yParentChildren.insert(modelIndex, children);
            return;
          }

          const yBringChildrenTo = this._yBlocks.get(bringChildrenTo);
          if (!yBringChildrenTo) return;

          const yBringChildrenToChildren = yBringChildrenTo.get(
            'sys:children'
          ) as Y.Array<string>;
          yBringChildrenToChildren.push(children);
        };

        bringChildrenToModel();

        const other = bringRejectedTo && this._yBlocks.get(bringRejectedTo);
        if (other) {
          const siblings = other.get('sys:children');
          siblings.insert(
            Math.min(bringRejectedAt ?? siblings.length, siblings.length),
            rejected.filter(child => !isRejected(child, bringRejectedTo))
          );
        }
        this._keepDetachedChildren(rejected, parent, modelIndex, id);
        return;
      }

      if (deleteChildren) {
        // delete children recursively
        const hidden: string[] = [];
        const isKept = (id: string) => {
          const kept =
            !!keepHiddenChildren && this._schema.isUnknown(flavourOf(id));
          if (kept) hidden.push(id);
          return kept;
        };
        yModelChildren.forEach(id => this._deleteNested(id, isKept));
        this._keepDetachedChildren(hidden, parent, modelIndex, id);
        return;
      }

      this._keepDetachedChildren(
        yModelChildren.toArray(),
        parent,
        modelIndex,
        id
      );
    };

    apply();

    transferHooks.beforeDelete.forEach(fn => fn(this._yBlocks.doc, id));
    this._yBlocks.delete(id);

    // Without this block, its fallback text would appear in the note.
    if (mirror && !keepMirror) {
      // A selection can end within the block. Then the other lines stay.
      const deleteChildren = framed.includes('children') && !bringChildrenTo;
      if (!deleteChildren) this._emptyMirror(mirror, id);
      this.deleteBlock(mirror, { deleteChildren, keepHiddenChildren });
    }
  }

  getNext(id: string) {
    return this._getSiblings(
      id,
      (index, parent) =>
        parent
          .get('sys:children')
          .toArray()
          .at(index + 1) ?? null
    );
  }

  getParent(targetId: string): string | null {
    const root = this.root;
    if (!root || root === targetId) return null;

    const findParent = (parentId: string): string | null => {
      const parentYBlock = this._yBlocks.get(parentId);
      if (!parentYBlock) return null;

      const children = parentYBlock.get('sys:children');

      for (const childId of children.toArray()) {
        if (childId === targetId) return parentId;

        const parent = findParent(childId);
        if (parent != null) return parent;
      }

      return null;
    };

    return findParent(root);
  }

  getPrev(id: string) {
    return this._getSiblings(
      id,
      (index, parent) =>
        parent
          .get('sys:children')
          .toArray()
          .at(index - 1) ?? null
    );
  }

  moveBlocks(
    blocksToMove: string[],
    newParent: string,
    targetSibling: string | null = null,
    shouldInsertBeforeSibling = true
  ) {
    // A block moves with its mirror, and other blocks go beside that mirror,
    // not between the two.
    const mirrors = new Map<string, string>();
    blocksToMove = blocksToMove.flatMap(id => {
      const mirror = this.getMirror(id);
      if (!mirror) return [id];
      if (blocksToMove.includes(mirror)) return [];
      mirrors.set(mirror, id);
      return [mirror];
    });
    const sibling = targetSibling && this.getMirror(targetSibling);
    if (sibling && sibling === newParent) {
      const { length } = this._yBlocks.get(sibling)!.get('sys:children');
      if (
        shouldInsertBeforeSibling ||
        length === 1 ||
        mirrors.has(sibling) ||
        this._getFrame(sibling)
      ) {
        targetSibling = sibling;
      }
    }
    if (mirrors.has(newParent) && !targetSibling) {
      const last = this._yBlocks.get(newParent)!.get('sys:children').toArray();
      if (last.length === 1) return;
      targetSibling = last.at(-1)!;
      shouldInsertBeforeSibling = false;
    }
    if (mirrors.has(newParent) || targetSibling === newParent) {
      newParent = this.getParent(newParent) ?? newParent;
    }

    if (
      blocksToMove.length > 1 &&
      targetSibling &&
      blocksToMove.includes(targetSibling)
    ) {
      console.error(
        'Cannot move blocks when the target sibling is in the blocks to move'
      );
      return;
    }

    if (blocksToMove.length === 1 && targetSibling === blocksToMove[0]) {
      return;
    }

    if (blocksToMove.includes(newParent)) {
      console.error(
        'Cannot move blocks when the new parent is in the blocks to move'
      );
      return;
    }

    // A map to store parent block and their respective child blocks
    const childBlocksPerParent = new Map<string, string[]>();

    const parentBlock = this._yBlocks.get(newParent);
    if (!parentBlock) return;

    const parentFlavour = parentBlock.get('sys:flavour');

    blocksToMove.forEach(blockId => {
      const parent = this.getParent(blockId);
      if (!parent) return;

      const block = this._yBlocks.get(blockId);
      if (!block) return;

      this._schema.validate(
        block.get('sys:flavour') as string,
        parentFlavour as string
      );

      const children = childBlocksPerParent.get(parent);
      if (!children) {
        childBlocksPerParent.set(parent, [blockId]);
        return;
      }

      const siblings = this._yBlocks.get(parent)!.get('sys:children').toArray();
      const last = siblings.indexOf(children[children.length - 1]);
      const current = siblings.indexOf(blockId);
      const between = siblings.slice(last + 1, current);
      const flavourOf = (id: string) =>
        this._yBlocks.get(id)?.get('sys:flavour') as string;
      if (
        current < last ||
        between.some(id => !this._schema.isUnknown(flavourOf(id)))
      ) {
        throw new BlockSuiteError(
          ErrorCode.ModelCRUDError,
          'The blocks to move are not contiguous under their parent'
        );
      }

      // The user cannot see the block of an absent plugin, nor select it. It
      // keeps its place between the moved blocks where the parent accepts it.
      children.push(
        ...between.filter(
          id =>
            id !== targetSibling &&
            this._schema.isValid(flavourOf(id), parentFlavour as string)
        ),
        blockId
      );
    });

    mirrors.forEach((id, mirror) => {
      if (!this._modelSchemaOf(id)?.frames?.includes('children')) {
        this._emptyMirror(mirror, id);
      }
    });

    let insertIndex = 0;
    Array.from(childBlocksPerParent.entries()).forEach(
      ([parentBlock, blocksToMove], index) => {
        const targetParentBlock = this._yBlocks.get(newParent);
        if (!targetParentBlock) return;
        const targetParentChildren = targetParentBlock.get('sys:children');
        const sourceParentBlock = this._yBlocks.get(parentBlock);
        if (!sourceParentBlock) return;
        const sourceParentChildren = sourceParentBlock.get('sys:children');

        // Get the IDs of blocks to move
        // Remove the blocks from their current parent. Hidden blocks that
        // cannot move stay behind, so the blocks may not be contiguous.
        blocksToMove.forEach(id => {
          sourceParentChildren.delete(
            sourceParentChildren.toArray().indexOf(id),
            1
          );
        });

        const updateInsertIndex = () => {
          const first = index === 0;
          if (!first) {
            insertIndex++;
            return;
          }

          if (!targetSibling) {
            insertIndex = targetParentChildren.length;
            return;
          }

          let targetIndex = targetParentChildren
            .toArray()
            .findIndex(id => id === targetSibling);
          if (targetIndex === -1) {
            console.error('Target sibling not found, just insert to the end');
            targetIndex = targetParentChildren.length;
          }
          insertIndex = shouldInsertBeforeSibling
            ? targetIndex
            : targetIndex + 1;
        };

        updateInsertIndex();

        targetParentChildren.insert(insertIndex, blocksToMove);
      }
    );
  }

  /**
   * Change props as the model of the block does. A new block has no model until
   * the transaction that adds it has ended.
   */
  updateBlock(id: string, props: Record<string, unknown>) {
    const yBlock = this._yBlocks.get(id);
    if (!yBlock) return;
    const flavour = yBlock.get('sys:flavour') as string;
    const schema = this._schema.resolve(flavour);
    if (!schema) {
      throw new BlockSuiteError(
        ErrorCode.ModelCRUDError,
        `schema for flavour: ${flavour} not found`
      );
    }
    const defaultProps = schema.model.props?.(internalPrimitives) ?? {};
    const set = (path: string, value: unknown) => {
      const yValue = native2Y(value);
      if (yBlock.get(`prop:${path}`) !== yValue) {
        yBlock.set(`prop:${path}`, yValue);
      }
    };

    Object.entries(props).forEach(([key, value]) => {
      if (SYS_KEYS.has(key) || value === undefined) return;
      if (!schema.model.isFlatData) {
        if (key in defaultProps || yBlock.has(`prop:${key}`)) set(key, value);
        return;
      }
      if (isPureObject(value)) {
        // It takes the place of all that is stored below this key.
        [...yBlock.keys()]
          .filter(path => isPathIn(path, `prop:${key}`))
          .forEach(path => yBlock.delete(path));
      }
      Object.entries(flattenProps({ [key]: value })).forEach(entry =>
        set(...entry)
      );
    });
  }

  updateBlockChildren(id: string, children: string[]) {
    const yBlock = this._yBlocks.get(id);
    if (!yBlock) return;

    const yChildrenArray = yBlock.get('sys:children') as Y.Array<string>;
    yChildrenArray.delete(0, yChildrenArray.length);
    yChildrenArray.push(children);
  }
}
