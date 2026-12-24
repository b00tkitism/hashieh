import type { Doc, Transaction } from 'yjs';

/** What has been checked of the transactions that are waiting for listeners. */
type Watched = { waiting: Transaction[]; checked: number };

const watched = new WeakMap<Doc, Watched>();

function forget({ local, changed }: Transaction) {
  if (local) return;
  changed.forEach((_, type) => {
    if (type._searchMarker) type._searchMarker.length = 0;
  });
}

/**
 * Yjs remembers positions in each list and text to find the next one faster.
 * An update from another device makes them wrong, but Yjs forgets them only
 * right before it calls the listeners of that very list. A listener of anything
 * else in the same update can run earlier. What it then inserts, moves or
 * deletes would be some places off, on every device, or not possible at all.
 *
 * After a call with a document, Yjs forgets them for all lists before it calls
 * any listener, and before anything writes. Later calls cost next to nothing.
 * They are only needed right before a write that may be part of a transaction
 * that has applied an update itself.
 */
export function keepPositionsRight(doc: Doc) {
  const running = doc._transaction;
  if (running) {
    forget(running);
  }
  if (watched.has(doc)) return;

  const state: Watched = { waiting: [], checked: 0 };
  watched.set(doc, state);
  const check = () => {
    const { _transactionCleanups: waiting, _transaction } = doc;
    if (state.waiting !== waiting) {
      state.waiting = waiting;
      state.checked = 0;
    }
    // A running transaction is the last one.
    const end = waiting.length - (_transaction ? 1 : 0);
    while (state.checked < end) {
      forget(waiting[state.checked++]);
    }
  };
  doc.on('beforeObserverCalls', check);
  // Listeners can apply updates, too.
  doc.on('beforeTransaction', check);
  check();
}
