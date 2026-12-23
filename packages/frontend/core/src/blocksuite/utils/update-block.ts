import type { TableBlockModel } from '@blocksuite/affine/model';
import { keepHiddenBlocks } from '@blocksuite/affine/shared/utils';
import {
  type BlockModel,
  type BlockSnapshot,
  deleteReplacedBlocks,
  type DeltaInsert,
  isPluginFlavour,
  Slice,
  Text,
  transferHooks,
  type Transformer,
} from '@blocksuite/affine/store';

import { align, getSimilarity, isBlankText, mergeText } from './merge-text';

/** A block converted from Markdown, before it is part of a document. */
export type BlockContent = {
  snapshot: BlockSnapshot;
  props: Record<string, unknown>;
  children: BlockContent[];
};

/** A block of the document, and what its own Markdown looks like converted. */
export type ShownBlock = {
  model: BlockModel;
  /**
   * What a reader of the Markdown sees. It can differ from the block: Markdown
   * shows no text colors, for example. Only what an edit changes compared to
   * this is a change that the edit asks for.
   */
  snapshot: BlockSnapshot;
  children: ShownBlock[];
  /** Part of a block that is not a line, such as a callout. Never deleted. */
  kept: boolean;
  /** The whole text, if the snapshot shows only the first part of it. */
  delta?: DeltaInsert[];
};

/** Convert a snapshot completely, so that a failure cannot lose content. */
export async function toBlockContent(
  transformer: Transformer,
  snapshot: BlockSnapshot
): Promise<BlockContent> {
  const data = await transformer.snapshotToModelData(snapshot);
  if (!data) {
    throw new Error(`Cannot convert a ${snapshot.flavour} block`);
  }
  const children: BlockContent[] = [];
  for (const child of snapshot.children) {
    children.push(await toBlockContent(transformer, child));
  }
  return { snapshot, props: { ...data.props }, children };
}

type Table = {
  rows: TableBlockModel['props']['rows'];
  columns: TableBlockModel['props']['columns'];
  cells: Record<string, { text: { delta: DeltaInsert[] } }>;
};

const sorted = <T extends { order: string }>(items: Record<string, T>) =>
  Object.values(items).sort((a, b) =>
    a.order < b.order ? -1 : a.order > b.order ? 1 : 0
  );

/** The cells of a table by position. Its row and column IDs are random. */
function getCells({ props }: BlockSnapshot) {
  const { rows, columns, cells } = props as unknown as Table;
  return sorted(rows).map(({ rowId }) =>
    sorted(columns).map(
      ({ columnId }) => cells[`${rowId}:${columnId}`]?.text?.delta ?? []
    )
  );
}

const getDelta = ({ props }: BlockSnapshot) =>
  (props.text as { delta: DeltaInsert[] } | undefined)?.delta;

// Markdown says nothing reliable about these properties.
const unreliable = new Set(['text', 'order', 'collapsed']);

function getProps({ flavour, props }: BlockSnapshot) {
  if (flavour === 'affine:table') return {};
  return Object.fromEntries(
    Object.entries(props).filter(
      ([key, value]) =>
        !unreliable.has(key) &&
        // The ID is empty if an image could not be loaded.
        (key !== 'sourceId' || value)
    )
  );
}

/** Equal for blocks that look the same in Markdown, without nested blocks. */
const getOwnKey = (snapshot: BlockSnapshot) =>
  JSON.stringify([
    snapshot.flavour,
    getProps(snapshot),
    snapshot.flavour === 'affine:table'
      ? getCells(snapshot)
      : getDelta(snapshot),
  ]);

const getTextDelta = ({ text }: BlockModel) =>
  (text?.toDelta() ?? []) as DeltaInsert[];

const getText = (snapshot: BlockSnapshot) =>
  (getDelta(snapshot) ?? []).map(({ insert }) => insert).join('');

// An edit can only delete or convert lines of text. Anything else nested in a
// block may be missing from the Markdown, so nobody can tell it is unwanted.
const isLine = ({ flavour, text }: BlockModel) =>
  !!text && !isPluginFlavour(flavour);

/** Text with an empty line in it looks like several blocks. Join them again. */
export function mergeParts(shown: ShownBlock[]): ShownBlock[] {
  const blocks = new Map<BlockModel, ShownBlock>();
  shown.forEach(part => {
    const first = blocks.get(part.model);
    if (!first) {
      blocks.set(part.model, part);
      return;
    }
    blocks.set(part.model, {
      ...first,
      children: [...first.children, ...part.children],
      delta: [
        ...(first.delta ?? getDelta(first.snapshot) ?? []),
        { insert: '\n\n' },
        ...(getDelta(part.snapshot) ?? []),
      ],
    });
  });
  return [...blocks.values()];
}

type AddedBlock = { id: string; snapshot: BlockSnapshot };
type RemovedBlock = {
  id: string;
  /** Not deleted, because an edit alone cannot ask for that. */
  isPresent: boolean;
  snapshot: BlockSnapshot;
  /** Carries the metadata of the block. */
  data?: BlockSnapshot;
  text: ShownText;
  /** The blocks that were nested in it and that Markdown does not show. */
  nested: string[];
};
/** A text, and what Markdown shows of it. */
type ShownText = { delta: DeltaInsert[]; shown: DeltaInsert[] };

// A line that moved and changed a little is still the same line.
const SIMILAR = 0.6;

/**
 * Take the item with the same content out of a list, or else a line that is
 * almost the same.
 */
function takeMoved<T extends { snapshot: BlockSnapshot }>(
  items: T[],
  snapshot: BlockSnapshot,
  isValid: (item: T) => boolean,
  isSimilarValid = isValid
): T | undefined {
  const key = getOwnKey(snapshot);
  let index = items.findIndex(
    item => getOwnKey(item.snapshot) === key && isValid(item)
  );
  if (index < 0 && getDelta(snapshot)) {
    let best = SIMILAR;
    items.forEach((item, i) => {
      const { flavour } = item.snapshot;
      if (flavour !== snapshot.flavour || !isSimilarValid(item)) return;
      const score = getSimilarity(getText(item.snapshot), getText(snapshot));
      if (score > best) [best, index] = [score, i];
    });
  }
  return index < 0 ? undefined : items.splice(index, 1)[0];
}

/**
 * Recognizes a block that an AI edit removes in one place and adds in another,
 * and hands over what the Markdown does not show: records, hidden blocks, and
 * parts of the text. Both can happen in different edits, in any order, and the
 * user can accept them one by one. So use the same object for all edits of one
 * AI answer.
 */
export class MovedBlocks {
  private readonly _added: AddedBlock[] = [];

  private readonly _removed: RemovedBlock[] = [];

  /** An edit added a block with this content. */
  add(model: BlockModel, snapshot: BlockSnapshot) {
    const { store, id, text } = model;
    if (text && isBlankText(getTextDelta(model))) return;
    // Undo can bring a deleted block back.
    const removed = takeMoved(
      this._removed,
      snapshot,
      ({ id, isPresent }) => store.hasBlock(id) === isPresent
    );
    if (!removed) {
      this._added.push({ id, snapshot });
      return;
    }
    const old = store.getModelById(removed.id);
    if (old) {
      deleteReplacedBlocks(old, id);
      return;
    }
    const { data } = removed;
    if (data) {
      store.transact(() =>
        transferHooks.afterRebuild.forEach(fn => fn(store.spaceDoc, id, data))
      );
    }
    this._setText(model, snapshot, removed.text);
    removed.nested.forEach(id => {
      const block = store.getModelById(id);
      if (block && store.schema.isValid(block.flavour, model.flavour)) {
        store.moveBlocks([block], model);
      }
    });
  }

  /**
   * An edit no longer has these blocks. They are deleted, or stay if they are
   * present and did not move. The blocks nested in them that Markdown does not
   * show move along. If a block did not move, those for which `isKept` holds go
   * to its `home`.
   */
  remove(
    blocks: { shown: ShownBlock; home: BlockModel; isPresent?: boolean }[],
    isUnseen: (block: BlockModel) => boolean,
    isKept = isUnseen
  ) {
    const keys = new Set<string>();
    const collect = ({ snapshot, children }: ShownBlock) => {
      keys.add(getOwnKey(snapshot));
      children.forEach(collect);
    };
    blocks.forEach(({ shown }) => collect(shown));

    const remove = (
      { model, snapshot, children, delta }: ShownBlock,
      home: BlockModel,
      isPresent = false
    ) => {
      const { store, id } = model;
      // Nested blocks are gone once their parent is deleted.
      mergeParts(children)
        .reverse()
        .forEach(child => remove(child, home));
      if (!store.hasBlock(id)) return;
      const text = {
        delta: getTextDelta(model),
        shown: delta ?? getDelta(snapshot) ?? [],
      };
      const added = takeMoved(
        this._added,
        snapshot,
        ({ id }) => store.hasBlock(id),
        // Another removed block has exactly this content.
        ({ id, snapshot }) =>
          store.hasBlock(id) && !keys.has(getOwnKey(snapshot))
      );
      const next = added && store.getModelById(added.id);
      if (next) {
        keepHiddenBlocks(model, next, isUnseen);
        this._setText(next, added.snapshot, text);
        deleteReplacedBlocks(model, next.id);
        return;
      }
      if (isPresent) {
        this._removed.push({ id, isPresent, snapshot, text, nested: [] });
        return;
      }
      const nested = keepHiddenBlocks(model, home, isKept);
      const data = getPortableSnapshot(model);
      this._removed.push({ id, isPresent, snapshot, data, text, nested });
      store.deleteBlock(model);
    };
    blocks.forEach(({ shown, home, isPresent }) =>
      remove(shown, home, isPresent)
    );
  }

  /** Markdown does not show colors or equations, for example. */
  private _setText(
    { text }: BlockModel,
    snapshot: BlockSnapshot,
    { delta, shown }: ShownText
  ) {
    // Someone may have changed the text since the edit.
    if (!text || text.toString() !== getText(snapshot)) return;
    if (snapshot.flavour === 'affine:code') return;
    text.clear();
    text.applyDelta(delta);
    text.applyDelta(mergeText(delta, shown, getDelta(snapshot) ?? []));
  }
}

/** A snapshot with the metadata that embedders keep for the block. */
function getPortableSnapshot(model: BlockModel): BlockSnapshot | undefined {
  const { store } = model;
  const transformer = store.getTransformer([...transferHooks.snapshots]);
  const slice = Slice.fromModels(store, [model]);
  return transformer.sliceToSnapshot(slice)?.content[0];
}

const getChildText = (children: { snapshot: BlockSnapshot }[]) =>
  children.map(({ snapshot }) => getText(snapshot)).join(' ');

/**
 * Decide which block becomes which content, both in their order. The most
 * similar ones belong together, and what is left between them goes by position.
 */
function pairBlocks(
  blocks: ShownBlock[],
  contents: BlockContent[],
  unchanged: ReadonlySet<string>,
  /** Whether a snapshot is the same as one in another place. */
  isMoved: (snapshot: BlockSnapshot) => boolean,
  target: BlockModel | undefined
): [ShownBlock, BlockContent][] {
  const isUnchanged = ({ snapshot }: { snapshot: BlockSnapshot }) =>
    unchanged.has(snapshot.id);
  const getScore = (block: ShownBlock, content: BlockContent) => {
    const [old, next] = [block.snapshot, content.snapshot];
    if (isUnchanged(block) || isUnchanged(content)) {
      return old.id === next.id ? 100 : 0;
    }
    const isSame = old.flavour === next.flavour;
    if (!isLine(block.model)) return isSame ? 1 : 0;
    if (!getDelta(next)) return 0;
    if ((isMoved(old) || isMoved(next)) && getOwnKey(old) !== getOwnKey(next)) {
      return 0;
    }
    const type = isSame && old.props.type === next.props.type ? 0.05 : 0;
    const [a, b] = [block, content].map(({ children }) =>
      getChildText(children)
    );
    const nested = a && b ? 0.1 * getSimilarity(a, b) : 0;
    return getSimilarity(getText(old), getText(next)) + type + nested;
  };
  const canConvert = (block: ShownBlock, content: BlockContent) =>
    !isUnchanged(block) &&
    !isUnchanged(content) &&
    !isMoved(block.snapshot) &&
    !isMoved(content.snapshot) &&
    !block.kept &&
    (block.model === target ||
      (isLine(block.model) && !!getDelta(content.snapshot)));

  const [m, n] = [blocks.length, contents.length];
  const scores = blocks.map(block =>
    contents.map(content => getScore(block, content))
  );
  const best = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => 0)
  );
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      const paired = scores[i][j] ? scores[i][j] + best[i + 1][j + 1] : 0;
      best[i][j] = Math.max(paired, best[i + 1][j], best[i][j + 1]);
    }
  }

  const pairs: [ShownBlock, BlockContent][] = [];
  let [from, fromContent] = [0, 0];
  const convertUpTo = (to: number, toContent: number) => {
    for (; from < to; from++) {
      for (let j = fromContent; j < toContent; j++) {
        if (!canConvert(blocks[from], contents[j])) continue;
        pairs.push([blocks[from], contents[j]]);
        fromContent = j + 1;
        break;
      }
    }
    [from, fromContent] = [to + 1, toContent + 1];
  };
  for (let i = 0, j = 0; i < m && j < n;) {
    if (scores[i][j] && best[i][j] === scores[i][j] + best[i + 1][j + 1]) {
      convertUpTo(i, j);
      pairs.push([blocks[i++], contents[j++]]);
    } else if (best[i][j] === best[i + 1][j]) {
      i++;
    } else {
      j++;
    }
  }
  convertUpTo(m, n);
  return pairs;
}

/** Whether somebody who only reads the Markdown does not know of a block. */
function getUnseen(shown: ShownBlock[]) {
  const seen = new Set<string>();
  const see = ({ model, children }: ShownBlock) => {
    seen.add(model.id);
    children.forEach(see);
  };
  shown.forEach(see);
  return (block: BlockModel) =>
    block.isUnknown ||
    (!seen.has(block.id) &&
      !(isLine(block) && isBlankText(getTextDelta(block))));
}

class BlockUpdate {
  private readonly _removed: {
    shown: ShownBlock;
    home: BlockModel;
    isPresent: boolean;
  }[] = [];

  /** The IDs of snapshots of blocks that the edit left alone. */
  private readonly _unchanged = new Set<string>();

  /** How often each content is shown, and how often the edit has it. */
  private readonly _counts = new Map<string, { old: number; next: number }>();

  constructor(
    private readonly _shown: ShownBlock[],
    contents: BlockContent[],
    private readonly _moved: MovedBlocks
  ) {
    const ids = new Set<string>();
    const collect = ({ snapshot, children }: BlockContent) => {
      ids.add(snapshot.id);
      this._count(snapshot, 'next');
      children.forEach(collect);
    };
    contents.forEach(collect);
    const compare = ({ snapshot, children }: ShownBlock) => {
      if (ids.has(snapshot.id)) this._unchanged.add(snapshot.id);
      this._count(snapshot, 'old');
      children.forEach(compare);
    };
    _shown.forEach(compare);
  }

  private _count(snapshot: BlockSnapshot, side: 'old' | 'next') {
    const key = getOwnKey(snapshot);
    const counts = this._counts.get(key) ?? { old: 0, next: 0 };
    counts[side]++;
    this._counts.set(key, counts);
  }

  private readonly _isMoved = (snapshot: BlockSnapshot) => {
    const { old, next } = this._counts.get(getOwnKey(snapshot)) ?? {};
    return !!old && old === next;
  };

  private _getKey(snapshot: BlockSnapshot, shown: ShownBlock[] = []): string {
    return JSON.stringify([
      this._unchanged.has(snapshot.id) ? snapshot.id : getOwnKey(snapshot),
      [
        ...snapshot.children.map(child => this._getKey(child)),
        ...shown.map(({ snapshot, children }) =>
          this._getKey(snapshot, children)
        ),
      ],
    ]);
  }

  /**
   * Give the shown blocks of `parent` the edited content. Returns the IDs of
   * the blocks that hold it, in order.
   */
  updateBlocks(
    parent: BlockModel,
    index: number,
    shown: ShownBlock[],
    contents: BlockContent[],
    /** This block is what the edit is about, whatever its type is. */
    target?: BlockModel
  ): string[] {
    const matched = new Map<BlockContent, ShownBlock>();
    const pairs = align(
      shown.map(({ snapshot, children }) => this._getKey(snapshot, children)),
      contents.map(({ snapshot }) => this._getKey(snapshot))
    );
    // Text with an empty line in it is unchanged only if every part is.
    const changed = new Set(shown.map(({ model }) => model));
    const same = new Set(pairs.map(([i]) => i));
    shown.forEach(({ model }, i) => {
      if (shown.every((part, j) => part.model !== model || same.has(j))) {
        changed.delete(model);
      } else {
        same.delete(i);
      }
    });
    const anchors = pairs.filter(([i]) => !changed.has(shown[i].model));
    anchors.forEach(([i, j]) => matched.set(contents[j], shown[i]));

    let [from, fromContent] = [0, 0];
    for (const [to, toContent] of [
      ...anchors,
      [shown.length, contents.length],
    ]) {
      const blocks = mergeParts(shown.slice(from, to));
      const rest = contents.slice(fromContent, toContent);
      const left = new Set(blocks);
      pairBlocks(blocks, rest, this._unchanged, this._isMoved, target).forEach(
        ([block, content]) => {
          matched.set(content, block);
          left.delete(block);
        }
      );
      left.forEach(block => {
        const { model, snapshot, kept } = block;
        const isPresent = !isLine(model) && model !== target;
        // A database, for example, is shown as something else.
        if (kept || (isPresent && model.flavour !== snapshot.flavour)) return;
        this._removed.push({ shown: block, home: parent, isPresent });
      });
      [from, fromContent] = [to + 1, toContent + 1];
    }

    const ids: string[] = [];
    let previous: BlockModel | null = null;
    for (const content of contents) {
      const block = matched.get(content);
      let id: string;
      if (!block) {
        id = this._add(parent, content, this._after(previous, parent) ?? index);
      } else if (changed.has(block.model)) {
        id = this._update(block, content);
      } else {
        id = block.model.id;
      }
      if (ids.at(-1) !== id) ids.push(id);
      previous = parent.store.getModelById(id);
    }
    return ids;
  }

  /** Delete what the edit removed. */
  finish() {
    this._moved.remove(this._removed, getUnseen(this._shown));
  }

  /** The position after a block, or after the block of `parent` it is part of. */
  private _after(block: BlockModel | null, parent: BlockModel) {
    let model = block;
    while (model) {
      const container = parent.store.getParent(model);
      if (container === parent) return parent.children.indexOf(model) + 1;
      model = container;
    }
    return;
  }

  private _create(
    parent: BlockModel,
    { snapshot, props }: BlockContent,
    index?: number
  ): string {
    const { store } = parent;
    const { flavour } = snapshot;
    // Some containers accept only a few types. Leave them.
    let [home, position] = [parent, index];
    while (!store.schema.isValid(flavour, home.flavour)) {
      const container = store.getParent(home);
      if (!container) break;
      position = container.children.indexOf(home) + 1;
      home = container;
    }
    return store.addBlock(flavour, props, home, position);
  }

  private _add(
    parent: BlockModel,
    content: BlockContent,
    index?: number
  ): string {
    const id = this._create(parent, content, index);
    const model = parent.store.getModelById(id);
    if (model) {
      content.children.forEach(child => this._add(model, child));
      this._moved.add(model, content.snapshot);
    }
    return id;
  }

  /** Returns the ID of the block that holds the content. */
  private _update(block: ShownBlock, content: BlockContent): string {
    const { model, snapshot } = block;
    const { store } = model;
    const { flavour } = content.snapshot;
    // The block of a plugin that is missing cannot be edited here either.
    for (let parent = store.getParent(model); parent;) {
      if (parent.isUnknown) return model.id;
      parent = store.getParent(parent);
    }
    const [before, after] = [
      block.delta ?? getDelta(snapshot) ?? [],
      getDelta(content.snapshot) ?? [],
    ];
    if (model.flavour === flavour) {
      store.transact(() => {
        if (flavour === 'affine:table') {
          updateTable(model as TableBlockModel, snapshot, content.snapshot);
          return;
        }
        if (model.text && JSON.stringify(before) !== JSON.stringify(after)) {
          model.text.applyDelta(mergeText(getTextDelta(model), before, after));
        }
        const props: Record<string, unknown> = getProps(snapshot);
        const changed = Object.entries(getProps(content.snapshot)).filter(
          ([key, value]) =>
            value !== undefined &&
            JSON.stringify(value) !== JSON.stringify(props[key])
        );
        if (changed.length) {
          store.updateBlock(
            model,
            Object.fromEntries(
              changed.map(([key]) => [key, content.props[key]])
            )
          );
        }
      });
      this.updateBlocks(model, 0, block.children, content.children);
      return model.id;
    }

    const parent = store.getParent(model);
    // The Markdown of a database, for example, shows a table.
    if (!parent || (flavour === snapshot.flavour && !model.text)) {
      return model.id;
    }
    const id = this._create(parent, content, parent.children.indexOf(model));
    const next = store.getModelById(id);
    if (!next) return model.id;
    if (
      next.text &&
      model.text &&
      ![flavour, model.flavour].includes('affine:code')
    ) {
      const current = getTextDelta(model);
      next.text.clear();
      next.text.applyDelta(current);
      next.text.applyDelta(mergeText(current, before, after));
    }
    const accepted = model.children.every(child =>
      store.schema.isValid(child.flavour, flavour)
    );
    const home = accepted ? next : parent;
    deleteReplacedBlocks(model, id, { bringChildrenTo: home });
    this.updateBlocks(
      home,
      accepted ? 0 : parent.children.indexOf(next) + 1,
      block.children,
      content.children
    );
    return id;
  }
}

/** Change only the cells, rows and columns that the edit changed. */
function updateTable(
  model: TableBlockModel,
  before: BlockSnapshot,
  after: BlockSnapshot
) {
  const { props } = model;
  const next = after.props as unknown as Table;
  const [oldCells, newCells] = [getCells(before), getCells(after)];

  // Which old row or column each new one is. Between those that are unchanged,
  // the first new one is the first old one, and so on.
  const match = (from: DeltaInsert[][][], to: DeltaInsert[][][]) => {
    const [a, b] = [from, to].map(items =>
      items.map(item => JSON.stringify(item))
    );
    const matches = new Map<number, number>();
    let [i, j] = [0, 0];
    for (const [endA, endB] of [...align(a, b), [a.length, b.length]]) {
      while (i < endA && j < endB) matches.set(j++, i++);
      if (endB < b.length) matches.set(endB, endA);
      [i, j] = [endA + 1, endB + 1];
    }
    return matches;
  };
  const [oldHeader = []] = oldCells;
  const [newHeader = []] = newCells;
  const columnMatches = match(
    oldHeader.map(cell => [cell]),
    newHeader.map(cell => [cell])
  );
  // A row is the same row if a column was added or removed.
  const shared = [...columnMatches];
  const rowMatches = match(
    oldCells.map(row => shared.map(([, i]) => row[i])),
    newCells.map(row => shared.map(([i]) => row[i]))
  );
  // The order in which the Markdown shows them.
  const inMarkdown = <T extends { order: string }>(items: Record<string, T>) =>
    Object.values(items).sort((a, b) => a.order.localeCompare(b.order));
  const oldRows = inMarkdown(props.rows);
  const oldColumns = inMarkdown(props.columns);

  const rows = sorted(next.rows).map((row, i) => {
    const old = oldRows[rowMatches.get(i) ?? -1];
    return { ...row, ...old, rowId: old?.rowId ?? row.rowId, order: row.order };
  });
  const columns = sorted(next.columns).map((column, i) => {
    const old = oldColumns[columnMatches.get(i) ?? -1];
    return {
      ...column,
      ...old,
      columnId: old?.columnId ?? column.columnId,
      order: column.order,
    };
  });
  if (rows.length !== oldRows.length || rowMatches.size !== rows.length) {
    for (const row of rows) props.rows[row.rowId] = row;
  }
  if (
    columns.length !== oldColumns.length ||
    columnMatches.size !== columns.length
  ) {
    for (const column of columns) props.columns[column.columnId] = column;
  }
  const keys = new Set<string>();
  rows.forEach(({ rowId }, i) =>
    columns.forEach(({ columnId }, j) => {
      const key = `${rowId}:${columnId}`;
      keys.add(key);
      const old =
        oldCells[rowMatches.get(i) ?? -1]?.[columnMatches.get(j) ?? -1];
      const delta = newCells[i][j];
      const cell = props.cells[key];
      if (cell && JSON.stringify(old) === JSON.stringify(delta)) return;
      if (cell) {
        const current = cell.text.toDelta() as DeltaInsert[];
        cell.text.applyDelta(mergeText(current, old ?? current, delta));
      } else {
        props.cells[key] = { text: new Text(delta) };
      }
    })
  );
  Object.keys(props.cells).forEach(key => {
    if (!keys.has(key)) delete props.cells[key];
  });
  oldRows.forEach(({ rowId }) => {
    if (!rows.some(row => row.rowId === rowId)) delete props.rows[rowId];
  });
  oldColumns.forEach(({ columnId }) => {
    if (!columns.some(column => column.columnId === columnId)) {
      delete props.columns[columnId];
    }
  });
}

/**
 * Apply an edited Markdown version of a block. Blocks stay the same blocks where
 * possible: their IDs, plugin records, nested blocks that Markdown cannot show,
 * and settings such as a collapsed state survive.
 *
 * `shown` is the block, with everything else that its Markdown shows. Returns
 * the IDs of the blocks that hold the content, in order. The block has a new ID
 * if its type changed.
 */
export function updateBlock(
  model: BlockModel,
  shown: ShownBlock[],
  contents: BlockContent[],
  moved = new MovedBlocks()
): string[] {
  const { store } = model;
  const parent = store.getParent(model);
  if (!parent) return [];
  const update = new BlockUpdate(shown, contents, moved);
  const ids = update.updateBlocks(
    parent,
    parent.children.indexOf(model),
    shown,
    contents,
    model
  );
  update.finish();
  return ids;
}

/** Add what an AI edit inserts. Returns the IDs of the added blocks. */
export function insertBlocks(
  parent: BlockModel,
  index: number,
  contents: BlockContent[],
  moved = new MovedBlocks()
): string[] {
  const update = new BlockUpdate([], contents, moved);
  return update.updateBlocks(parent, index, [], contents);
}

/**
 * Delete a block that an AI edit removes as a whole. The hidden blocks of
 * absent plugins stay, because the user cannot see that they would be deleted.
 */
export function removeBlock(
  model: BlockModel,
  shown: ShownBlock | undefined,
  moved = new MovedBlocks()
) {
  const { store } = model;
  const home = store.getParent(model);
  if (home && shown) {
    moved.remove(
      [{ shown, home }],
      getUnseen([shown]),
      block => block.isUnknown
    );
  } else {
    if (home) keepHiddenBlocks(model, home);
    store.deleteBlock(model);
  }
}

/**
 * Replace selected blocks with new blocks that are already in the document.
 * Plugin records go to the new block at the same position, and hidden blocks
 * of absent plugins stay. Nested blocks count too.
 */
export function deleteForReplacement(
  selected: BlockModel[],
  added: BlockModel[]
) {
  const store = added[0]?.store;
  if (!store) return;
  const isNested = (model: BlockModel): boolean => {
    const parent = store.getParent(model);
    return !!parent && (selected.includes(parent) || isNested(parent));
  };
  // Rows belong to their table.
  const getChildren = ({ flavour, children }: BlockModel) =>
    flavour === 'affine:database'
      ? []
      : children.filter(child => !child.isUnknown);
  const flatten = (models: BlockModel[]): BlockModel[] =>
    models.flatMap(model => [model, ...flatten(getChildren(model))]);

  const targets = new Map<BlockModel, BlockModel[]>();
  const pair = (from: BlockModel[], to: BlockModel[], last: BlockModel) => {
    const isAligned = from.length === to.length;
    const [a, b] = isAligned ? [from, to] : [flatten(from), flatten(to)];
    a.forEach((model, i) => {
      const target = b[i] ?? b.at(-1) ?? last;
      targets.set(target, [...(targets.get(target) ?? []), model]);
      if (isAligned) pair(getChildren(model), getChildren(target), target);
    });
  };
  const roots = selected.filter(
    model => store.hasBlock(model.id) && !isNested(model)
  );
  pair(roots, added, added[0]);

  // Nested blocks come later, and are gone once their parent is deleted.
  [...targets].reverse().forEach(([target, models]) => {
    [...models].reverse().forEach(model => keepHiddenBlocks(model, target));
    deleteReplacedBlocks(models, target.id);
  });
}
