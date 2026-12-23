import { keepHiddenBlocks } from '@blocksuite/affine/shared/utils';
import {
  type BlockModel,
  type BlockSnapshot,
  deleteReplacedBlocks,
  type DeltaInsert,
  isPluginFlavour,
  type Transformer,
} from '@blocksuite/affine/store';

/** A block converted from Markdown, before it is part of a document. */
export type BlockContent = {
  flavour: string;
  props: Record<string, unknown>;
  /** The text, if the block is a line. An unused `Text` cannot be read. */
  delta?: DeltaInsert[];
  children: BlockContent[];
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
  const text = snapshot.props.text as { delta: DeltaInsert[] } | undefined;
  return {
    flavour: data.flavour,
    props: { ...data.props },
    delta: text?.delta,
    children,
  };
}

export function addBlockContent(
  parent: BlockModel,
  { flavour, props, children }: BlockContent,
  index?: number
): string {
  const { store } = parent;
  const id = store.addBlock(flavour, props, parent, index);
  const model = store.getModelById(id);
  if (model) children.forEach(child => addBlockContent(model, child));
  return id;
}

// Markdown shows lines of text. Everything else nested in a block, such as a
// plugin block, may be missing from it, so an edit cannot tell it is unwanted.
const isLine = ({ flavour, text }: BlockModel) =>
  !!text && !isPluginFlavour(flavour);

function isSame(model: BlockModel, content: BlockContent): boolean {
  const lines = model.children.filter(isLine);
  const next = content.children.filter(({ delta }) => delta);
  return (
    model.flavour === content.flavour &&
    model.text?.toString() ===
      content.delta?.map(({ insert }) => insert).join('') &&
    lines.length === next.length &&
    lines.every((line, i) => isSame(line, next[i]))
  );
}

function updateChildren(parent: BlockModel, children: BlockContent[]) {
  const { store } = parent;
  const lines = parent.children.filter(isLine);
  const next = children.filter(({ delta }) => delta);

  // Leave the unchanged lines before and after the edit alone.
  let start = 0;
  while (
    start < Math.min(lines.length, next.length) &&
    isSame(lines[start], next[start])
  ) {
    start++;
  }
  let end = 0;
  while (
    end < Math.min(lines.length, next.length) - start &&
    isSame(lines[lines.length - 1 - end], next[next.length - 1 - end])
  ) {
    end++;
  }

  const changed = lines.slice(start, lines.length - end);
  let previous: string | undefined = lines[start - 1]?.id;
  next.slice(start, next.length - end).forEach((content, i) => {
    previous = changed[i]
      ? updateBlock(changed[i], content)
      : addBlockContent(
          parent,
          content,
          parent.children.findIndex(({ id }) => id === previous) + 1
        );
  });
  changed.slice(next.length - end - start).forEach(line => {
    keepHiddenBlocks(line, parent);
    store.deleteBlock(line);
  });

  children
    .filter(
      ({ flavour, delta }) =>
        !delta && !parent.children.some(child => child.flavour === flavour)
    )
    .forEach(content => addBlockContent(parent, content));
}

/**
 * Give a block the content of an edited Markdown version of it. The block stays
 * the same block where possible: its ID, plugin records, nested blocks that
 * Markdown cannot show, and settings such as a collapsed state survive.
 *
 * Returns the ID of the block that holds the content. It is a new one if the
 * type changed.
 */
export function updateBlock(model: BlockModel, content: BlockContent): string {
  const { store } = model;
  const { flavour, props, delta, children } = content;
  const { text } = model;
  if (model.flavour === flavour && text && delta) {
    store.transact(() => {
      if (JSON.stringify(text.toDelta()) !== JSON.stringify(delta)) {
        text.clear();
        text.applyDelta(delta);
      }
      // Markdown says nothing reliable about the other properties.
      const changed = ['type', 'checked', 'language'].filter(
        key =>
          props[key] !== undefined &&
          props[key] !== (model.props as Record<string, unknown>)[key]
      );
      if (changed.length) {
        store.updateBlock(
          model,
          Object.fromEntries(changed.map(key => [key, props[key]]))
        );
      }
    });
    updateChildren(model, children);
    return model.id;
  }

  const parent = store.getParent(model);
  if (!parent) return model.id;
  const id = store.addBlock(
    flavour,
    props,
    parent,
    parent.children.indexOf(model)
  );
  const next = store.getModelById(id);
  if (!next) return model.id;
  const accepted = model.children.every(child =>
    store.schema.isValid(child.flavour, flavour)
  );
  deleteReplacedBlocks(model, id, {
    bringChildrenTo: accepted ? next : parent,
  });
  if (accepted) {
    updateChildren(next, children);
  } else {
    children.forEach(child => addBlockContent(next, child));
  }
  return id;
}

/**
 * Replace selected blocks with new blocks that are already in the document.
 * Plugin records go to the new block at the same position, and hidden blocks
 * of absent plugins stay.
 */
export function deleteForReplacement(
  selected: BlockModel[],
  added: BlockModel[]
) {
  const last = added.at(-1);
  if (!last) return;
  selected.forEach((model, i) => {
    const target = added[i] ?? last;
    if (!model.store.hasBlock(model.id)) return;
    keepHiddenBlocks(model, target);
    deleteReplacedBlocks(model, target.id);
  });
}
