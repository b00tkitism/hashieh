import { PluginError } from './errors';
import { assertSynchronous, type Disposable, invoke, Signal } from './lifetime';
import { allAcceptedWrites } from './local-database';
import type { JournalId, Prepared, Value } from './local-format';

export type LocalChange = { key: string; expected?: string | null } & (
  | { value: Value }
  | { delete: true }
);

/** Changes that are only in memory, because saving them failed. */
export type UnsavedChanges = {
  collection: string;
  error: unknown;
  /** Empty if the plugin could not even say what changed. */
  current(): Prepared[];
  retry(): Promise<unknown>;
  /** Give the changes up. */
  discard(): void;
};

type Options = {
  collection: string;
  capture: () => LocalChange[] | undefined;
  prepare: (changes: LocalChange[]) => Prepared[];
  /** `wasJournaled` tells if `journal` succeeded for this write by now. */
  save: (
    batch: Prepared[],
    id: JournalId,
    wasJournaled: () => boolean
  ) => Promise<(string | null)[]>;
  /** Store the batch in one step. Resolves to false if that was impossible. */
  journal: (batch: Prepared[], id: JournalId) => Promise<boolean>;
  /** Delete a journal that was stored too late for save() to see it. */
  forget: (id: JournalId) => Promise<unknown>;
  /** The writer has closed and saved what it could. */
  released: () => void;
  /** Resolves when every write accepted so far has finished. */
  accepted: () => Promise<unknown> | undefined;
  check: () => void;
  /** The writer closes when one of these aborts. */
  signals: AbortSignal[];
  /** Tell the user. Dispose the result once the changes are saved. */
  unsaved?: (changes: UnsavedChanges) => Disposable;
};

const flushLimitMs = 3000;
const writers = new Set<() => Promise<unknown>>();
/** Stores the batch of each unfinished write as a journal. */
const unfinished = new Set<() => void>();

/** Reports whether any writer is open. */
export const writersChanged = new Signal<boolean>();
export const hasWriters = () => writers.size > 0;

/**
 * Save what the plugins with open writers have not committed yet, and wait for
 * it, but not for long. The writers stay open, because the page may go on.
 */
export async function flushWriters() {
  const flushed = Promise.allSettled(Array.from(writers, flush => flush()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    flushed.then(allAcceptedWrites),
    new Promise(resolve => {
      timer = setTimeout(resolve, flushLimitMs);
    }),
  ]);
  clearTimeout(timer);
}

let watching = false;
let lastWrite = 0;

/**
 * Everything here must happen before this returns. The regular writes need
 * several steps, and browsers discard those of a page that closes or reloads.
 */
function flushPage() {
  invoke(flushWriters, 'Could not save open plugin data');
  for (const store of unfinished) {
    invoke(store, 'Could not store open plugin data');
  }
}

// No single event is enough. Chromium freezes pages in `pagehide`, WebKit
// discards writes from then, and phones stop hidden apps without any event.
function watchPage() {
  if (watching || typeof window === 'undefined') {
    return;
  }
  watching = true;
  window.addEventListener('pagehide', flushPage);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      flushPage();
    }
  });
  // Some browsers never cache a page that has this listener.
  writersChanged.subscribe(open => {
    if (open) {
      window.addEventListener('beforeunload', flushPage);
    } else {
      window.removeEventListener('beforeunload', flushPage);
    }
  });
}

export function createWriter({
  collection,
  capture,
  prepare,
  save,
  journal,
  forget,
  released,
  accepted,
  check,
  signals,
  unsaved: tell,
}: Options) {
  /** Which write was the last to include a key, while its result is open. */
  const latest = new Map<string, number>();
  const unsaved = new Map<string, Prepared>();
  let sequence = 0;
  let failure: unknown;
  let notice: Disposable | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  function failed(error: unknown) {
    failure = error;
    // Nobody can save for a plugin or workspace that the user removed.
    if (
      error instanceof PluginError &&
      (error.code === 'disposed' || error.code === 'closed')
    ) {
      discard();
      return;
    }
    console.error('Could not save local plugin data', error);
    if (closed && unsaved.size) {
      // Nobody else will. Try again whenever open writers are flushed.
      writers.add(retry);
      writersChanged.emit(true);
    }
    try {
      notice ??= tell?.({
        collection,
        error,
        current: () => [...unsaved.values()],
        retry,
        discard,
      });
    } catch (cause) {
      console.error('Could not report unsaved plugin data', cause);
    }
  }

  async function retry() {
    if (unsaved.size) {
      await write([...unsaved.values()], true);
    }
  }

  function discard() {
    unsaved.clear();
    settled();
  }

  function settled() {
    if (!unsaved.size) {
      notice?.dispose();
      notice = undefined;
      if (writers.delete(retry)) {
        writersChanged.emit(hasWriters());
      }
    }
  }

  /** `kept`: the plugin no longer has these changes if saving them fails. */
  async function write(batch: Prepared[], kept: boolean) {
    const id = ++sequence;
    lastWrite = Math.max(Date.now(), lastWrite + 0.001);
    const saving: JournalId = [lastWrite, crypto.randomUUID()];
    let journaled: Promise<boolean> | undefined;
    let isJournaled = false;
    const store = () => {
      journaled ??= journal(batch, saving).then(done => (isJournaled = done));
    };
    unfinished.add(store);
    for (const { key } of batch) {
      latest.set(key, id);
      unsaved.delete(key);
    }
    try {
      const revisions = await save(batch, saving, () => isJournaled);
      settled();
      return revisions;
    } catch (error) {
      // Newer changes to the same key make these obsolete.
      const lost = batch.filter(({ key }) => latest.get(key) === id);
      if (lost.length && (kept || closed)) {
        for (const change of lost) {
          unsaved.set(change.key, change);
        }
        failed(error);
      }
      throw error;
    } finally {
      unfinished.delete(store);
      // The page goes on. The batch is saved, or someone knows that it is not.
      journaled
        ?.then(done => (done ? forget(saving) : undefined))
        .catch(error => console.warn('Could not delete a journal', error));
      for (const { key } of batch) {
        if (latest.get(key) === id) {
          latest.delete(key);
        }
      }
    }
  }

  /** Runs the plugin's callback before it returns. */
  async function flush() {
    const batch = new Map(unsaved);
    try {
      const changes = capture();
      assertSynchronous(changes, 'Final snapshot');
      for (const change of changes?.length ? prepare(changes) : []) {
        batch.set(change.key, change);
      }
    } catch (error) {
      failed(error);
      throw error;
    }
    if (batch.size) {
      await write([...batch.values()], true);
    }
  }

  async function finish() {
    writers.delete(flush);
    writersChanged.emit(hasWriters());
    for (const signal of signals) {
      signal.removeEventListener('abort', dispose);
    }
    try {
      await flush();
    } finally {
      // A commit from before can still fail, with no plugin left to handle it.
      await accepted();
      released();
    }
    if (unsaved.size) {
      throw failure;
    }
  }

  async function close() {
    if (!closed) {
      closed = true;
      closing = finish();
    }
    // The callback that finish() runs could close the writer again.
    await closing;
  }

  function dispose() {
    // failed() has told the user.
    close().catch(() => {});
  }

  watchPage();
  writers.add(flush);
  writersChanged.emit(true);
  for (const signal of signals) {
    signal.addEventListener('abort', dispose);
  }
  return {
    async commit(changes: LocalChange[]) {
      if (closed) {
        throw new PluginError('closed', 'Local writer closed');
      }
      check();
      return write(prepare(changes), false);
    },
    close,
    dispose,
  };
}
