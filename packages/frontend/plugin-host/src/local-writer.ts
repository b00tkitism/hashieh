import { PluginError } from './errors';
import { assertSynchronous, type Disposable, invoke, Signal } from './lifetime';
import { allAcceptedWrites } from './local-database';
import {
  type Journal,
  type JournalId,
  outdate,
  type Prepared,
  type Value,
} from './local-format';
import type { Place } from './local-scope';

export type LocalChange = { key: string; expected?: string | null } & (
  | { value: Value }
  | { delete: true }
);

/** A batch that is not in the collection yet. */
export type Unsaved = {
  id: JournalId;
  batch: Prepared[];
  /** Where it is stored as a journal, if it is. */
  journal?: Place;
};

/** A batch that could not be saved, and that the plugin does not have. */
export type Failed = Unsaved & {
  /** Set if newer data is in the way. Then only the user can decide. */
  conflict?: unknown;
};

/** One attempt to save a batch. */
export type Write = Unsaved & {
  /** Earlier batches of this writer that failed, the oldest first. */
  earlier(): Failed[];
  /** The user asked for it, so conflicts can be tried again. */
  isRetry: boolean;
  /** Receives a function that makes the write start again. */
  started(interrupt: () => void): void;
  /** What the collection had when the write failed. */
  found?: Map<string, string | null>;
};

export type Outcome = {
  revisions: (string | null)[];
  /** What became of the earlier batches. */
  earlier: Map<Failed, { conflict?: unknown }>;
};

/** Changes that are not in the collection, because saving them failed. */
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
  /** Save the batch, after the earlier ones that still count. */
  save: (write: Write) => Promise<Outcome>;
  /**
   * Store the batch in one step, after interrupting its regular write. Resolves
   * to undefined if that was impossible.
   */
  journal: (
    id: JournalId,
    journal: Omit<Journal, 'version'>,
    interrupt: () => void
  ) => Promise<Place | undefined>;
  /** Delete a journal whose batch must not be saved any more. */
  forget: (batch: Unsaved) => Promise<unknown>;
  /** Hear which keys anyone has saved, until the result is called. */
  watch: (fn: (keys: string[]) => void) => () => void;
  /** The writer has closed and nothing is left to save. */
  released: () => void;
  check: () => void;
  /** The writer closes when one of these aborts. */
  signals: AbortSignal[];
  /** Tell the user. Dispose the result once the changes are saved. */
  unsaved?: (changes: UnsavedChanges) => Disposable;
};

const flushLimitMs = 3000;
const writers = new Set<() => Promise<unknown>>();
/** Stores each batch that is only in memory as a journal. */
const unfinished = new Set<() => void>();
/** Writers of this page that still take care of their journals. */
const live = new Set<string>();
export const isLive = (writer: string) => live.has(writer);
/** Writers that are saving their final batch. */
const closings = new Set<Promise<unknown>>();

/** Reports whether any writer is open. */
export const writersChanged = new Signal<boolean>();
export const hasWriters = () => writers.size > 0;

/**
 * Save what the plugins with open writers have not committed yet, and wait for
 * it, but not for long. The writers stay open, because the page may go on.
 */
export async function flushWriters() {
  const flushed = Promise.allSettled([
    ...closings,
    ...Array.from(writers, flush => flush()),
  ]);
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

const isConflict = (error: unknown) =>
  error instanceof PluginError && error.code === 'conflict';

export function createWriter({
  collection,
  capture,
  prepare,
  save,
  journal,
  forget,
  watch,
  released,
  check,
  signals,
  unsaved: tell,
}: Options) {
  /** Which write was the last to include a key, while its result is open. */
  const latest = new Map<string, number>();
  /** In the order of their ids. The next write also saves these. */
  let failed: Failed[] = [];
  /** Stop storing a failed batch when its page ends. */
  const stops = new Map<Failed, () => void>();
  const writing = new Set<Promise<unknown>>();
  const writer = crypto.randomUUID();
  let sequence = 0;
  let failure: unknown;
  let notice: { hasChanges: boolean; shown?: Disposable } | undefined;
  let unwatch: (() => void) | undefined;
  let closed = false;
  let hasFinished = false;
  let closing: Promise<void> | undefined;
  live.add(writer);

  function report(error: unknown) {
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
    if (closed && failed.length) {
      // Nobody else will. Try again whenever open writers are flushed.
      writers.add(flushFailed);
      writersChanged.emit(true);
    }
    const hasChanges = failed.length > 0;
    if (notice && (notice.hasChanges || !hasChanges)) {
      return;
    }
    // A message without choices does not do for changes that came later.
    notice?.shown?.dispose();
    notice = { hasChanges };
    try {
      notice.shown = tell?.({
        collection,
        error,
        current() {
          const changes = failed.flatMap(({ batch }) => batch);
          return [...new Map(changes.map(item => [item.key, item])).values()];
        },
        retry,
        discard() {
          if (!writing.size) {
            discard();
            return;
          }
          // They are being saved. If that fails, report() asks again.
          dismiss();
        },
      });
    } catch (cause) {
      console.error('Could not report unsaved plugin data', cause);
    }
  }

  function keep(item: Failed) {
    failed.push(item);
    failed.sort((a, b) => a.id[0] - b.id[0]);
    unwatch ??= watch(keys => {
      for (const change of failed.flatMap(({ batch }) => batch)) {
        if (keys.includes(change.key)) {
          outdate(change);
        }
      }
    });
    if (!item.journal) {
      stops.set(item, storeAtEnd(item).stop);
    }
  }

  function remove(items: Iterable<Failed>) {
    const removed = new Set(items);
    failed = failed.filter(item => !removed.has(item));
    for (const item of removed) {
      stops.get(item)?.();
      stops.delete(item);
    }
    if (failed.length) {
      return;
    }
    failure = undefined;
    dismiss();
    unwatch?.();
    unwatch = undefined;
    release();
    if (writers.delete(flushFailed)) {
      writersChanged.emit(hasWriters());
    }
  }

  function dismiss() {
    notice?.shown?.dispose();
    notice = undefined;
  }

  /** Failed batches still need the connection, in case the page ends. */
  function release() {
    if (hasFinished && !writing.size && !failed.length) {
      live.delete(writer);
      released();
    }
  }

  const isWaiting = () => failed.some(({ conflict }) => !conflict);

  async function flushFailed() {
    if (isWaiting()) {
      await write([], true);
    }
  }

  async function retry() {
    if (failed.length) {
      await write([], true, true);
    }
    const [left] = failed;
    if (left) {
      throw left.conflict ?? failure;
    }
  }

  function discard() {
    failed.forEach(drop);
    remove(failed);
  }

  function drop(item: Unsaved) {
    forget(item).catch(error =>
      console.warn('Could not delete a journal', error)
    );
  }

  /** Store a batch as a journal if the page ends before `stop` runs. */
  function storeAtEnd(item: Failed, interrupt: () => void = () => {}) {
    let stored: Promise<unknown> | undefined;
    const store = () => {
      const { id, batch, conflict } = item;
      stored ??= journal(id, { batch, offered: !!conflict }, interrupt).then(
        place => {
          item.journal = place;
          stored = place && stored;
        },
        error => console.warn('Could not store open plugin data', error)
      );
    };
    unfinished.add(store);
    return {
      stop: () => void unfinished.delete(store),
      /** Settles when a journal that was begun is stored. */
      stored: () => stored,
    };
  }

  function write(batch: Prepared[], owned: boolean, isRetry = false) {
    const done = attempt(batch, owned, isRetry);
    const clear = () => {
      writing.delete(done);
      release();
    };
    writing.add(done);
    done.then(clear, clear);
    return done;
  }

  /** `owned`: the plugin no longer has these changes if saving them fails. */
  async function attempt(batch: Prepared[], owned: boolean, isRetry: boolean) {
    const turn = ++sequence;
    const at = Math.max(Date.now(), lastWrite + 0.001);
    lastWrite = at;
    let interrupt: (() => void) | undefined;
    const current: Write = {
      id: [at, writer],
      batch,
      isRetry,
      earlier: () => failed.filter(({ id }) => id[0] < at),
      started: stop => (interrupt = stop),
    };
    const end = storeAtEnd(current, () => interrupt?.());
    if (!batch.length) {
      end.stop();
    }
    for (const { key } of batch) {
      latest.set(key, turn);
    }
    try {
      const { revisions, earlier } = await save(current);
      settle(batch, earlier);
      return revisions;
    } catch (error) {
      end.stop();
      await end.stored();
      // Newer changes to the same key make these obsolete.
      const lost = batch.filter(({ key }) => latest.get(key) === turn);
      if (lost.length && (owned || closed)) {
        for (const change of lost) {
          change.base ??= current.found?.get(change.key);
        }
        const conflict = isConflict(error) ? error : undefined;
        const { id, journal } = current;
        keep({ id, batch: lost, journal, conflict });
      } else if (current.journal) {
        // A commit that rejects must not be saved later.
        drop(current);
      }
      if (failed.length && (owned || closed || !notice)) {
        report(error);
      }
      throw error;
    } finally {
      end.stop();
      for (const { key } of batch) {
        if (latest.get(key) === turn) {
          latest.delete(key);
        }
      }
    }
  }

  /** A write has succeeded. */
  function settle(batch: Prepared[], earlier: Outcome['earlier']) {
    const keys = new Set(batch.map(({ key }) => key));
    const done: Failed[] = [];
    const conflicts: unknown[] = [];
    for (const [item, { conflict }] of earlier) {
      // The plugin has replaced these itself.
      item.batch = item.batch.filter(({ key }) => !keys.has(key));
      if (!conflict || !item.batch.length) {
        done.push(item);
        if (conflict && item.journal) {
          drop(item);
        }
      } else if (!item.conflict) {
        item.conflict = conflict;
        conflicts.push(conflict);
      }
    }
    remove(done);
    if (conflicts.length) {
      report(conflicts[0]);
    }
  }

  /** Runs the plugin's callback before it returns. */
  async function flush() {
    let batch: Prepared[] = [];
    try {
      const changes = capture();
      assertSynchronous(changes, 'Final snapshot');
      batch = changes?.length ? prepare(changes) : [];
    } catch (error) {
      report(error);
      throw error;
    }
    if (batch.length || isWaiting()) {
      await write(batch, true);
    }
  }

  async function finish() {
    writers.delete(flush);
    writersChanged.emit(hasWriters());
    for (const signal of signals) {
      signal.removeEventListener('abort', dispose);
    }
    // The final batch includes what failed before.
    failure = undefined;
    try {
      await flush();
    } finally {
      // A commit from before can still fail, with no plugin left to handle it.
      await Promise.allSettled(writing);
      hasFinished = true;
      release();
    }
    failure ??= failed[0]?.conflict;
    if (failure !== undefined) {
      throw failure;
    }
  }

  async function close() {
    if (!closed) {
      closed = true;
      closing = finish();
      const done = closing;
      const clear = () => closings.delete(done);
      closings.add(done);
      done.then(clear, clear);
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
