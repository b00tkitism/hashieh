import type * as Y from 'yjs';

import { type Disposable, invoke } from './lifetime';

export type Delivery = {
  pending: number;
  completed: number;
  lastBatchMs: number | null;
  error: string | null;
};

// Count plugin-origin updates, never empty transactions or remote changes.
// One barrier at a time; writes arriving during a wait form the next batch.
// No update payloads or unbounded arrays are kept while offline.
export function watchDelivery(
  doc: Y.Doc,
  origin: string,
  wait: (signal: AbortSignal) => Promise<void>,
  callback: (state: Delivery) => void,
  scoped: (cleanup: () => void) => Disposable
) {
  const controller = new AbortController();
  const { signal } = controller;
  const state: Delivery = {
    pending: 0,
    completed: 0,
    lastBatchMs: null,
    error: null,
  };
  let first = 0;
  let queued = 0;
  let running = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  const report = () => {
    if (!signal.aborted) {
      invoke(() => callback({ ...state }), 'Delivery listener failed');
    }
  };
  async function drain() {
    retry = undefined;
    while (!signal.aborted && queued) {
      const n = queued;
      const start = first;
      queued = 0;
      try {
        await wait(signal);
        if (signal.aborted) {
          return;
        }
        state.completed += n;
        state.pending -= n;
        state.lastBatchMs = performance.now() - start;
        state.error = null;
        backoff = 1000;
        report();
      } catch (reason) {
        if (signal.aborted) {
          return;
        }
        first = start;
        queued += n;
        state.error =
          (reason instanceof Error && reason.message) || 'Sync failed';
        retry = setTimeout(() => void drain(), backoff);
        backoff = Math.min(30000, backoff * 2);
        report();
        return;
      }
    }
    running = false;
  }
  const update = (
    _: Uint8Array,
    from: unknown,
    __: Y.Doc,
    tx: Y.Transaction
  ) => {
    if (signal.aborted || !tx.local || from !== origin) {
      return;
    }
    if (!queued) {
      first = performance.now();
    }
    queued++;
    state.pending++;
    if (!running) {
      running = true;
      // Start after all storage listeners have observed the Yjs transaction.
      queueMicrotask(() => void drain());
    }
    report();
  };
  doc.on('update', update);
  const token = scoped(() => {
    doc.off('update', update);
    clearTimeout(retry);
    controller.abort();
  });
  report();
  return token;
}
