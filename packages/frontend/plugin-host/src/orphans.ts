import type * as Y from 'yjs';

import { recordBlock, removeBlockData } from './records';
import { parseTextRoot } from './shared-text';

// Long enough for the person who deleted a block to undo that, and for a
// device that was briefly offline to send what it still has.
const delay = 30 * 60_000;

/**
 * Remove data whose block is gone. Returns whether some has to wait, because
 * Undo or Redo on this device can still bring its block back.
 */
export function removeOrphans(doc: Y.Doc) {
  const blocks = doc.getMap('blocks');
  if (!blocks.size || doc.store.pendingStructs || doc.store.pendingDs) {
    return true;
  }
  const orphans = new Set<string>();
  let waiting = false;
  const check = (id: string, hasData: () => boolean) => {
    // Yjs remembers deleted keys. Data under any other name is not a block's.
    const deleted = blocks.has(id) ? undefined : blocks._map.get(id);
    if (deleted && hasData()) {
      if (deleted.keep) {
        waiting = true;
      } else {
        orphans.add(id);
      }
    }
  };
  for (const name of doc.share.keys()) {
    const text = parseTextRoot(name);
    if (text) {
      check(text.block, () => doc.getText(name).length > 0);
    }
    if (!name.startsWith('ext:')) {
      continue;
    }
    const block = recordBlock(name);
    if (block === undefined) {
      for (const id of doc.getMap(name).keys()) {
        check(id, () => true);
      }
    } else {
      check(block, () => doc.getMap(name).size > 0);
    }
  }
  if (orphans.size) {
    doc.transact(() => {
      orphans.forEach(id => removeBlockData(doc, id));
    }, 'affine-ext:cleanup');
  }
  return waiting;
}

type Attempt = (signal: AbortSignal) => Promise<'done' | 'later'>;

/** Runs an attempt for each document some time after it was last scheduled. */
export class OrphanCleanup {
  private readonly timers = new Map<object, ReturnType<typeof setTimeout>>();
  private readonly abort = new AbortController();

  schedule(document: object, attempt: Attempt) {
    const { signal } = this.abort;
    if (signal.aborted) {
      return;
    }
    clearTimeout(this.timers.get(document));
    const timer: ReturnType<typeof setTimeout> & { unref?: () => void } =
      setTimeout(() => {
        this.timers.delete(document);
        void Promise.resolve()
          .then(() => (signal.aborted ? 'done' : attempt(signal)))
          .then(result => {
            if (result === 'later' && !this.timers.has(document)) {
              this.schedule(document, attempt);
            }
          })
          .catch(error => console.warn('Plugin data cleanup failed', error));
      }, delay);
    timer.unref?.();
    this.timers.set(document, timer);
  }

  dispose() {
    this.abort.abort();
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }
}
