import * as Y from 'yjs';

type Blocks = Y.Map<Y.Map<unknown>>;

type Running = {
  /** All blocks that it has changed so far. */
  ids: Set<string>;
  /** What was read of it: the clock of each device, and its deletions. */
  clocks: Map<number, number>;
  deleted: Map<number, number>;
};

/** The clock of a device after all that it has written. */
function endOf(structs: (Y.GC | Y.Item)[]) {
  const last = structs[structs.length - 1];
  return last.id.clock + last.length;
}

const trees = new WeakMap<Blocks, BlockTree>();

/**
 * Which block holds which. BlockSuite stores only the children of a block, and
 * to search them all for each edit would be slow in a large note. The answers
 * include what a running transaction has written.
 *
 * Devices that write at the same time can leave a block in two places, in none,
 * or in a ring of blocks that hold each other. So a block with a parent need not
 * be on the page.
 */
export class BlockTree {
  static of(blocks: Blocks) {
    const tree = trees.get(blocks) ?? new BlockTree(blocks);
    trees.set(blocks, tree);
    return tree;
  }

  /** A write has failed. What it did is gone, and Yjs tells nobody. */
  static rolledBack(doc: Y.Doc) {
    const blocks = doc.getMap<Y.Map<unknown>>('blocks');
    trees.get(blocks)?.rewind();
  }

  private readonly lists = new Map<string, readonly string[]>();
  /** By child, how often each parent lists it. */
  private readonly parents = new Map<string, Map<string, number>>();
  private readonly pages = new Set<string>();
  // Those that have not told their listeners yet.
  private readonly running = new Map<Y.Transaction, Running>();

  private constructor(private readonly blocks: Blocks) {
    blocks.forEach((_, id) => this.read(id));
    const { doc } = blocks;
    const begin = (transaction: Y.Transaction) => {
      const clocks = new Map(transaction.beforeState);
      this.running.set(transaction, {
        ids: new Set(),
        clocks,
        deleted: new Map(),
      });
    };
    if (doc?._transaction) {
      // All that it has done is known, but can still be taken back.
      begin(doc._transaction);
    }
    doc?.on('beforeTransaction', begin);
    // Before any listener can ask. Others can have written since it ended.
    doc?.on('beforeObserverCalls', transaction => {
      this.update();
      this.running.delete(transaction);
    });
  }

  // The app may have written earlier in the same transaction, and nobody may
  // have asked since. So go back to where the failed write began, if it was read
  // at all, and never forward: only `update` can say that something is known.
  private rewind() {
    for (const [transaction, { ids, clocks, deleted }] of this.running) {
      const { doc, deleteSet } = transaction;
      for (const [client, clock] of clocks) {
        const structs = doc.store.clients.get(client);
        clocks.set(client, structs ? Math.min(clock, endOf(structs)) : 0);
      }
      for (const [client, count] of deleted) {
        const { length } = deleteSet.clients.get(client) ?? [];
        deleted.set(client, Math.min(count, length ?? 0));
      }
      ids.forEach(id => this.read(id));
    }
  }

  private count(child: string, parent: string, change: number) {
    const counts = this.parents.get(child) ?? new Map<string, number>();
    const next = (counts.get(parent) ?? 0) + change;
    if (next) {
      counts.set(parent, next);
      this.parents.set(child, counts);
    } else {
      counts.delete(parent);
      if (!counts.size) {
        this.parents.delete(child);
      }
    }
  }

  private read(id: string) {
    const block = this.blocks.get(id);
    if (block?.get('sys:flavour') === 'affine:page') {
      this.pages.add(id);
    } else {
      this.pages.delete(id);
    }
    const list = block?.get('sys:children');
    const now: string[] = list instanceof Y.Array ? list.toArray() : [];
    const old = this.lists.get(id) ?? [];
    // Most edits change one place of a list that can be long.
    let start = 0;
    while (start < old.length && old[start] === now[start]) {
      start++;
    }
    let end = 0;
    while (
      end < Math.min(old.length, now.length) - start &&
      old.at(-1 - end) === now.at(-1 - end)
    ) {
      end++;
    }
    old
      .slice(start, old.length - end)
      .forEach(child => this.count(child, id, -1));
    now
      .slice(start, now.length - end)
      .forEach(child => this.count(child, id, 1));
    if (now.length) {
      this.lists.set(id, now);
    } else {
      this.lists.delete(id);
    }
  }

  /** The block whose place or children an item is about. */
  private ownerOf({ parent, parentSub }: Y.Item) {
    const { blocks } = this;
    if (parent === blocks) {
      return parentSub;
    }
    let holder = (parent as Y.AbstractType<unknown>)._item;
    if (holder?.parentSub === 'sys:children') {
      holder = (holder.parent as Y.AbstractType<unknown>)._item;
    } else if (parentSub !== 'sys:children') {
      return null;
    }
    return holder?.parent === blocks ? holder.parentSub : null;
  }

  // Yjs says what has changed only when a transaction ends. A plugin can add
  // thousands of blocks in one, so look only at what is new since the last time.
  private update() {
    for (const [transaction, { ids, clocks, deleted }] of this.running) {
      const { clients } = transaction.doc.store;
      const fresh = new Set<string>();
      const visit = (client: number, from: number, to: number) => {
        const structs = clients.get(client) ?? [];
        for (
          let at = Y.findIndexSS(structs, from);
          at < structs.length && structs[at].id.clock < to;
          at++
        ) {
          const item = structs[at];
          const id = item instanceof Y.Item ? this.ownerOf(item) : null;
          if (id !== null) {
            fresh.add(id);
          }
        }
      };
      for (const [client, structs] of clients) {
        const from = clocks.get(client) ?? 0;
        const to = endOf(structs);
        if (from < to) {
          visit(client, from, to);
          clocks.set(client, to);
        }
      }
      // Yjs puts them in another order when it ends, and then sets this.
      const isSorted = transaction.afterState.size > 0;
      for (const [client, items] of transaction.deleteSet.clients) {
        const from = isSorted ? 0 : (deleted.get(client) ?? 0);
        for (let at = from; at < items.length; at++) {
          const { clock, len } = items[at];
          visit(client, clock, clock + len);
        }
        deleted.set(client, items.length);
      }
      fresh.forEach(id => {
        ids.add(id);
        this.read(id);
      });
    }
  }

  /** The block that the app shows, if there is one. */
  get page() {
    this.update();
    const { blocks, pages } = this;
    return pages.size > 1
      ? [...blocks.keys()].findLast(id => pages.has(id))
      : [...pages][0];
  }

  /** Most blocks have one. */
  parentsOf(id: string) {
    this.update();
    return [...(this.parents.get(id)?.keys() ?? [])];
  }

  /** Whether a block is another one or somewhere in it. */
  isIn(
    id: string,
    other: string,
    accept: (id: string) => boolean = () => true
  ): boolean {
    this.update();
    const seen = new Set<string>();
    const next = [id];
    for (let at = next.pop(); at !== undefined; at = next.pop()) {
      if (seen.has(at) || !accept(at)) {
        continue;
      }
      if (at === other) {
        return true;
      }
      seen.add(at);
      next.push(...(this.parents.get(at)?.keys() ?? []));
    }
    return false;
  }

  /** Take a block out of all places but this one. */
  keepOnly(id: string, parent: string, index: number) {
    for (const holder of this.parentsOf(id)) {
      const list = this.blocks
        .get(holder)
        ?.get('sys:children') as Y.Array<string>;
      const ids = list.toArray();
      for (let at = ids.length - 1; at >= 0; at--) {
        if (ids[at] === id && !(holder === parent && at === index)) {
          list.delete(at);
        }
      }
    }
  }
}
