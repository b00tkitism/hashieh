import { BehaviorSubject, distinctUntilChanged, merge, Subject } from 'rxjs';

import { throwIfAborted } from '../../utils/throw-if-aborted';

export type RemovedDataAnswer = 'keep' | 'reload';

/**
 * - `checking`: the browser closed a database with notes. Nobody knows yet
 *   whether they are still in it.
 * - `asking`: they are gone. Nothing is stored or sent until the answer.
 * - `keep`: the pages shall store what they have open, whole.
 * - `reload`: the pages shall load again. They cannot store anything any more.
 */
export type RemovedDataState = 'checking' | 'asking' | RemovedDataAnswer | null;

/**
 * Only a person can know whether notes that vanished from the browser were
 * removed on purpose. All databases of a worker, and so all of its tabs, share
 * one question and one answer.
 */
class RemovedData {
  /** Without a page that can ask, databases are used as they are found. */
  canAsk = false;
  /** How often notes were kept. A loss from before an answer is part of it. */
  kept = 0;

  private readonly checking = new Set<object>();
  private readonly waiting = new Map<object, () => void>();
  private readonly current$ = new BehaviorSubject<RemovedDataState>(null);
  private readonly answer$ = new Subject<RemovedDataState>();
  private leaving = false;

  readonly state$ = merge(
    this.current$.pipe(distinctUntilChanged()),
    this.answer$
  );

  private update() {
    // Pages that will load again must not hear that all is well before that.
    if (this.leaving) return;
    this.current$.next(
      this.waiting.size ? 'asking' : this.checking.size ? 'checking' : null
    );
  }

  check(database: object) {
    this.checking.add(database);
    this.update();
  }

  /** The database is open again with its notes, or nobody needs it any more. */
  settle(database: object) {
    this.checking.delete(database);
    this.waiting.delete(database);
    this.update();
  }

  /** Resolves when notes shall be stored in a new database. */
  async ask(database: object, signal?: AbortSignal) {
    throwIfAborted(signal);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const stop = () => reject(signal?.reason);
    signal?.addEventListener('abort', stop, { once: true });
    this.checking.add(database);
    this.waiting.set(database, resolve);
    this.update();
    try {
      await promise;
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }

  keep() {
    const waiting = [...this.waiting.values()];
    if (!waiting.length) return;
    this.kept++;
    this.waiting.clear();
    waiting.forEach(resolve => resolve());
    this.answer$.next('keep');
    this.update();
  }

  /** `close` ends all stores, so that no open page can store its notes. */
  async reload(close: () => Promise<unknown>) {
    if (!this.waiting.size || this.leaving) return;
    this.leaving = true;
    try {
      await close();
    } finally {
      this.answer$.next('reload');
      this.leaving = false;
      this.update();
    }
  }
}

export const removedData = new RemovedData();
