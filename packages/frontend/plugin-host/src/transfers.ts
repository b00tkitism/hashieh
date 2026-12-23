import type * as Y from 'yjs';

export type Transfer = {
  /** The block that `to` was made from. It may be gone, or in another note. */
  from?: string;
  to: string;
  reason: 'convert' | 'paste' | 'duplicate' | 'import';
  /** The note that `from` belongs to, if it is not this one. */
  fromDoc?: string;
};

const transfers = new WeakMap<Y.Transaction, Transfer[]>();

/** Tell plugins, with the current transaction, where a block came from. */
export function noteTransfer(doc: Y.Doc, transfer: Transfer) {
  doc.transact(transaction => {
    const noted = transfers.get(transaction);
    if (noted) {
      noted.push(transfer);
    } else {
      transfers.set(transaction, [transfer]);
    }
  });
}

/** Forget all but the first `count` notes, because the rest did not happen. */
export function dropTransfers(transaction: Y.Transaction, count: number) {
  transfers.get(transaction)?.splice(count);
}

export function transfersOf(transaction: Y.Transaction) {
  return transfers.get(transaction);
}
