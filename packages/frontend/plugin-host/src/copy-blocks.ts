import * as Y from 'yjs';

import {
  anchorNamespace,
  restoreAnchors,
  saveAnchors,
} from './anchors-transfer';
import { blockRefs } from './blob-refs';
import { recordBlock } from './records';
import { isTextRoot, parseTextRoot } from './shared-text';
import { scopeData } from './transactions';
import { noteTransfer } from './transfers';

type Block = Y.Map<unknown>;
const blocksOf = (doc: Y.Doc) => doc.getMap<Block>('blocks');
const childrenOf = (block: Block | undefined) => {
  const list = block?.get('sys:children');
  return list instanceof Y.Array ? (list as Y.Array<string>) : undefined;
};

/** A block and everything below it, each once. */
function* below(
  blocks: Y.Map<Block>,
  id: string,
  seen = new Set<string>()
): Generator<string> {
  if (!seen.has(id) && blocks.has(id)) {
    seen.add(id);
    yield id;
    for (const child of childrenOf(blocks.get(id)) ?? []) {
      yield* below(blocks, child, seen);
    }
  }
}

const clone = (value: unknown) =>
  value instanceof Y.AbstractType ? value.clone() : value;

/** The data that plugins keep for blocks lies in other roots of the note. */
function prepareData(from: Y.Doc, ids: ReadonlySet<string>) {
  const write: ((to: Y.Doc) => void)[] = [];
  for (const [name, root] of from.share) {
    if (isTextRoot(name)) {
      if (ids.has(parseTextRoot(name)?.block ?? '')) {
        const delta = from.getText(name).toDelta();
        write.push(to => to.getText(name).applyDelta(delta));
      }
      continue;
    }
    const owner = anchorNamespace(name);
    if (owner) {
      const block = recordBlock(name);
      if (block && ids.has(block)) {
        const anchors = saveAnchors(from, owner, block);
        if (anchors)
          write.push(to => restoreAnchors(to, owner, block, anchors));
      }
      continue;
    }
    if (!name.startsWith('ext:') || !(root instanceof Y.Map)) {
      continue;
    }
    const block = name.startsWith(blockRefs + ':')
      ? name.slice(blockRefs.length + 1)
      : recordBlock(name);
    // Without a block in its name, a root has one entry for each block.
    for (const [key, value] of root as Y.Map<unknown>) {
      if (ids.has(block ?? key)) {
        const data = clone(value);
        write.push(to => to.getMap(name).set(key, data));
      }
    }
  }
  return (to: Y.Doc) => {
    for (const apply of write) apply(to);
    scopeData(to);
  };
}

// Clone once before publishing a new note. A conversion or plugin data
// failure here must not leave the workspace with an empty copy.
function prepareTrees(
  from: Y.Doc,
  roots: string[],
  origins: ReadonlyMap<string, string>
) {
  const source = blocksOf(from);
  const copies = new Map<string, Block>();
  const seen = new Set<string>();
  for (const root of roots) {
    for (const id of below(source, root, seen)) {
      copies.set(id, (source.get(id) as Block).clone());
    }
  }
  const data = prepareData(from, seen);
  return (to: Y.Doc) => {
    const target = blocksOf(to);
    for (const [id, block] of copies) target.set(id, block);
    data(to);
    for (const id of seen) {
      const origin = origins.get(id);
      if (origin !== undefined) {
        noteTransfer(to, { from: origin, to: id, reason: 'import' });
      }
    }
  };
}

/**
 * What was read from a file, in a note of its own that nobody sees. Its blocks
 * have IDs that no other note has.
 */
export type Content = {
  doc: Y.Doc;
  /** The blocks of all its notes, in order. */
  blocks: string[];
  /** It also describes notes and a canvas, as an exported note does. */
  isWhole: boolean;
  /** The IDs that blocks had where they came from. */
  origins: ReadonlyMap<string, string>;
  /** What blocks showed of a canvas, by their IDs here. */
  references: ReadonlyMap<string, string>;
};

const elementsOf = (surface: Block) => {
  const elements = surface.get('prop:elements');
  const value = elements instanceof Y.Map ? elements.get('value') : undefined;
  return value instanceof Y.Map ? (value as Y.Map<unknown>) : undefined;
};
const surfaces = (doc: Y.Doc) =>
  [...blocksOf(doc).values()].filter(
    block => block.get('sys:flavour') === 'affine:surface'
  );
/** How many things lie on the canvas, without the notes. */
export const canvasSize = (doc: Y.Doc) =>
  surfaces(doc).reduce(
    (sum, surface) =>
      sum +
      (elementsOf(surface)?.size ?? 0) +
      (childrenOf(surface)?.length ?? 0),
    0
  );

/**
 * Let blocks that show a part of a canvas find it in `holder`, the note they
 * will be in. Without it there they name the original again, which AFFiNE also
 * finds in other notes. Returns those that `holder` does not have.
 */
export function linkCanvas({ doc, references }: Content, holder = doc) {
  const isThere = (id: string) =>
    blocksOf(holder).has(id) ||
    surfaces(holder).some(surface => elementsOf(surface)?.has(id));
  const missing = new Set<string>();
  for (const [id, original] of references) {
    const block = blocksOf(doc).get(id);
    if (!block || isThere(String(block.get('prop:reference')))) {
      continue;
    }
    block.set('prop:reference', original);
    if (!isThere(original)) {
      missing.add(original);
    }
  }
  return [...missing];
}

/** Put the blocks into another note. Call it in a transaction of that note. */
export function insertContent(
  { doc, blocks, origins }: Content,
  to: Y.Doc,
  parent: string,
  index: number
) {
  prepareTrees(doc, blocks, origins)(to);
  childrenOf(blocksOf(to).get(parent))?.insert(index, blocks);
}

const rootOf = (doc: Y.Doc) =>
  [...blocksOf(doc).values()].find(
    block => block.get('sys:flavour') === 'affine:page'
  );

/** Replace all there is in a new note, except for its title. */
export function prepareReplacement({ doc, origins }: Content) {
  const next = childrenOf(rootOf(doc))?.toArray();
  if (!next) throw new Error('Missing source page');
  const apply = prepareTrees(doc, next, origins);
  return (to: Y.Doc) => {
    const blocks = blocksOf(to);
    const list = childrenOf(rootOf(to));
    if (!list) throw new Error('Missing target page');
    for (const id of list.toArray()) {
      [...below(blocks, id)].forEach(key => blocks.delete(key));
    }
    apply(to);
    list.delete(0, list.length);
    list.push(next);
  };
}
