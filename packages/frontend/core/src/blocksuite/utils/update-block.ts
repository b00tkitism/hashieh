import type { TableBlockModel } from '@blocksuite/affine/model';
import { keepHiddenBlocks } from '@blocksuite/affine/shared/utils';
import {
  type BlockModel,
  type BlockSnapshot,
  deleteReplacedBlocks,
  type DeltaInsert,
  isPluginFlavour,
  Text,
  type Transformer,
} from '@blocksuite/affine/store';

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
  if (flavour === 'affine:image') {
    // The ID is empty if the image could not be loaded.
    return props.sourceId ? { sourceId: props.sourceId } : {};
  }
  return Object.fromEntries(
    Object.entries(props).filter(([key]) => !unreliable.has(key))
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

const getSnapshotKey = (snapshot: BlockSnapshot): string =>
  JSON.stringify([getOwnKey(snapshot), snapshot.children.map(getSnapshotKey)]);

const getShownKey = ({ snapshot, children }: ShownBlock): string =>
  JSON.stringify([
    getOwnKey(snapshot),
    [...snapshot.children.map(getSnapshotKey), ...children.map(getShownKey)],
  ]);

/** The positions of the longest common subsequence of two lists. */
function align(a: string[], b: string[]): [number, number][] {
  const pairs: [number, number][] = [];
  let start = 0;
  let [endA, endB] = [a.length, b.length];
  while (start < Math.min(endA, endB) && a[start] === b[start]) {
    pairs.push([start, start]);
    start++;
  }
  const tail: [number, number][] = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    tail.unshift([--endA, --endB]);
  }
  const lengths = Array.from({ length: endA + 1 }, () =>
    Array.from({ length: endB + 1 }, () => 0)
  );
  for (let i = endA - 1; i >= start; i--) {
    for (let j = endB - 1; j >= start; j--) {
      lengths[i][j] =
        a[i] === b[j]
          ? lengths[i + 1][j + 1] + 1
          : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    }
  }
  for (let i = start, j = start; i < endA && j < endB;) {
    if (a[i] === b[j]) {
      pairs.push([i++, j++]);
    } else if (lengths[i + 1][j] >= lengths[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return [...pairs, ...tail];
}

// An edit can only delete or convert lines of text. Anything else nested in a
// block may be missing from the Markdown, so nobody can tell it is unwanted.
const isLine = ({ flavour, text }: BlockModel) =>
  !!text && !isPluginFlavour(flavour);

class BlockUpdate {
  private readonly _added = new Map<string, string[]>();

  private readonly _removed: { shown: ShownBlock; home: BlockModel }[] = [];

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
      shown.map(getShownKey),
      contents.map(({ snapshot }) => getSnapshotKey(snapshot))
    );
    // Text with an empty line in it looks like several blocks. It is unchanged
    // only if every part is.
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
      const rest = contents.slice(fromContent, toContent);
      const parts = new Map<BlockModel, ShownBlock>();
      shown.slice(from, to).forEach(part => {
        const first = parts.get(part.model);
        parts.set(part.model, {
          ...(first ?? part),
          children: [...(first?.children ?? []), ...part.children],
        });
      });
      const canConvert = ({ model }: ShownBlock) =>
        model === target || isLine(model);
      const pair = (block: ShownBlock, content: BlockContent | undefined) => {
        if (!content) return;
        matched.set(content, block);
        rest.splice(rest.indexOf(content), 1);
        parts.delete(block.model);
      };
      [...parts.values()]
        .filter(block => !canConvert(block))
        .forEach(block => {
          const { flavour } = block.snapshot;
          pair(
            block,
            rest.find(({ snapshot }) => snapshot.flavour === flavour)
          );
        });
      [...parts.values()]
        .filter(canConvert)
        .forEach(block => pair(block, rest[0]));
      parts.forEach(block => {
        if (canConvert(block) && !block.kept) {
          this._removed.push({ shown: block, home: parent });
        }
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

  /** Delete what the edit removed. Records follow a line that only moved. */
  finish() {
    this._removed.forEach(({ shown, home }) => {
      const { store } = home;
      const visit = ({ model, snapshot, children }: ShownBlock) => {
        [...children].reverse().forEach(visit);
        const id = this._added.get(getOwnKey(snapshot))?.shift();
        if (!id || !store.hasBlock(model.id)) return;
        const next = store.getModelById(id);
        if (next) keepHiddenBlocks(model, next);
        deleteReplacedBlocks(model, id);
      };
      visit(shown);
      if (!store.hasBlock(shown.model.id)) return;
      keepHiddenBlocks(shown.model, home);
      store.deleteBlock(shown.model);
    });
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

  private _add(
    parent: BlockModel,
    { snapshot, props, children }: BlockContent,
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
    const id = store.addBlock(flavour, props, home, position);
    const key = getOwnKey(snapshot);
    this._added.set(key, [...(this._added.get(key) ?? []), id]);
    const model = store.getModelById(id);
    if (model) children.forEach(child => this._add(model, child));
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
    if (model.flavour === flavour) {
      store.transact(() => {
        if (flavour === 'affine:table') {
          updateTable(model as TableBlockModel, snapshot, content.snapshot);
          return;
        }
        const delta = JSON.stringify(getDelta(content.snapshot));
        if (model.text && delta !== JSON.stringify(getDelta(snapshot))) {
          model.text.clear();
          model.text.applyDelta(getDelta(content.snapshot) ?? []);
        }
        const before: Record<string, unknown> = getProps(snapshot);
        const changed = Object.entries(getProps(content.snapshot)).filter(
          ([key, value]) =>
            value !== undefined &&
            JSON.stringify(value) !== JSON.stringify(before[key])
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
    // The Markdown of an attachment, for example, shows an image.
    if (!parent || (flavour === snapshot.flavour && !model.text)) {
      return model.id;
    }
    const id = this._add(
      parent,
      { ...content, children: [] },
      parent.children.indexOf(model)
    );
    const next = store.getModelById(id);
    if (!next) return model.id;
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
        cell.text.clear();
        cell.text.applyDelta(delta);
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
  contents: BlockContent[]
): string[] {
  const { store } = model;
  const parent = store.getParent(model);
  if (!parent) return [];
  const update = new BlockUpdate();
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
