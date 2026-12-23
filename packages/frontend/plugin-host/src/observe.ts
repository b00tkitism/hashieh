import * as Y from 'yjs';

import { onlyRenewed } from './blob-refs';
import { identifier } from './manifest';
import { recordBlock, removeBlockData } from './records';
import { parseTextRoot } from './shared-text';
import { type Transfer, transfersOf } from './transfers';

export type ChangeSource =
  | 'user'
  | 'undo'
  | 'redo'
  | 'plugin'
  | 'remote'
  | 'unknown';
export type ChangeKind =
  | 'content'
  | 'created'
  | 'trashed'
  | 'restored'
  | 'deleted'
  | 'replaced'
  | 'metadata'
  | 'access';
export type Cause = {
  source: ChangeSource;
  /** The plugin that wrote, if source is 'plugin'. */
  origin?: string;
};
export type Change = Cause & {
  docId: string;
  added: string[];
  changed: string[];
  removed: string[];
  kind: ChangeKind;
  transfers?: Transfer[];
};

/** Who started a transaction, as plugins may know it. */
export function causeOf({ local, origin }: Y.Transaction): Cause {
  if (!local) {
    return { source: 'remote' };
  }
  if (origin instanceof Y.UndoManager) {
    return { source: origin.redoing ? 'redo' : 'undo' };
  }
  // AFFiNE's own origins, and edits that the user confirmed, are no plugin's.
  return typeof origin === 'string' && identifier.safeParse(origin).success
    ? { source: 'plugin', origin }
    : { source: 'user' };
}

/** A copy for one listener, which may keep or change it. */
export function deliver(change: Change, id: string) {
  const { transfers } = change;
  return {
    ...change,
    added: [...change.added],
    changed: [...change.changed],
    removed: [...change.removed],
    ...(transfers && { transfers: transfers.map(item => ({ ...item })) }),
    self: change.source === 'plugin' && change.origin === id,
  };
}

// A changed type can be nested in a block. The key below the root names the
// block, and a root has no item of its own.
export function locate(type: Y.AbstractType<unknown>) {
  let root = type;
  let key: string | null = null;
  while (root._item) {
    key = root._item.parentSub;
    root = root._item.parent as Y.AbstractType<unknown>;
  }
  return { root, key };
}

export function observe(
  doc: Y.Doc,
  docId: string,
  notify: (change: Change) => void,
  orphaned: () => void
) {
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  // A note can have one root for each annotated block. Look only at those that
  // changed. A remote root gets another identity once somebody reads it.
  const names = new WeakMap<object, string>();
  const nameOf = (root: object) => {
    if (!names.has(root)) {
      doc.share.forEach((value, key) => names.set(value, key));
    }
    return names.get(root) ?? '';
  };
  const cleanup = (transaction: Y.Transaction) => {
    for (const type of transaction.changed.keys()) {
      if (!type._item) {
        nameOf(type);
      }
    }
    // Redo brings a block back, and its records with it, but not records that
    // were never part of Undo. The orphans of a lasting Undo are removed later.
    if (!transaction.local || transaction.origin instanceof Y.UndoManager) {
      return;
    }
    // Yjs types the transaction table with a generic event, while a Y.Map
    // subscribes to the narrower YMapEvent. The table is keyed by identity.
    const changed: ReadonlyMap<
      object,
      Set<string | null>
    > = transaction.changed;
    const removed = [...(changed.get(blocks) ?? [])].filter(
      id => id !== null && !blocks.has(id)
    ) as string[];
    if (!removed.length) {
      return;
    }
    doc.transact(() => {
      for (const id of removed) {
        // Yjs runs this in a transaction of its own, which Undo does not see.
        // If Undo removed the block, Redo must still find the files it needs.
        // References without a block do not count, see blob-refs.ts.
        removeBlockData(doc, id, true);
      }
    });
  };
  const onChange = (transaction: Y.Transaction) => {
    const added = new Set<string>();
    const removed = new Set<string>();
    const changed = new Set<string>();
    let orphans = false;
    for (const [type, keys] of transaction.changed) {
      const { root, key } = locate(type as Y.AbstractType<unknown>);
      if (Object.is(root, blocks)) {
        if (key !== null && blocks.has(key)) {
          changed.add(key);
        }
        continue;
      }
      const name = nameOf(root);
      const text = parseTextRoot(name);
      if (!text && !name.startsWith('ext:')) {
        continue;
      }
      if (onlyRenewed(name, root, transaction)) {
        continue;
      }
      const block = text ? text.block : recordBlock(name);
      const ids = block !== undefined ? [block] : key !== null ? [key] : keys;
      for (const id of ids) {
        if (id === null) {
          continue;
        }
        if (blocks.has(id)) {
          changed.add(id);
        } else {
          orphans = true;
        }
      }
    }
    for (const event of transaction.changedParentTypes.get(blocks as never) ??
      []) {
      if (!Object.is(event.target, blocks)) {
        continue;
      }
      for (const [id, { action }] of event.changes.keys) {
        if (action === 'delete') {
          removed.add(id);
          orphans = true;
        } else {
          (action === 'add' ? added : changed).add(id);
        }
      }
    }
    const transfers = transfersOf(transaction)?.filter(({ to }) =>
      blocks.has(to)
    );
    for (const { to } of transfers ?? []) {
      changed.add(to);
    }
    for (const id of [...added, ...removed]) {
      changed.delete(id);
    }
    if (orphans) {
      orphaned();
    }
    if (added.size + removed.size + changed.size) {
      notify({
        docId,
        added: [...added],
        changed: [...changed],
        removed: [...removed],
        kind: 'content',
        ...causeOf(transaction),
        ...(transfers?.length ? { transfers } : {}),
      });
    }
  };
  doc.on('beforeObserverCalls', cleanup);
  doc.on('afterTransaction', onChange);
  return () => {
    doc.off('beforeObserverCalls', cleanup);
    doc.off('afterTransaction', onChange);
  };
}
