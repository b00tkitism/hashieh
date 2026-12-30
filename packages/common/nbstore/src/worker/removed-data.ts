import type { OpClient } from '@toeverything/infra/op';
import {
  BehaviorSubject,
  distinctUntilChanged,
  filter,
  firstValueFrom,
} from 'rxjs';

import type { DocFrontend } from '../frontend';
import type {
  RemovedDataAnswer,
  RemovedDataState,
} from '../impls/idb/removed-data';
import type { WorkerManagerOps } from './ops';

export type { RemovedDataState };

const STORED_CHECK_MS = 200;
const KEEP_RETRIES = 3;

/** What happens after the browser has removed notes. See `RemovedDataState`. */
export class RemovedDataClient {
  /** A page has one worker. */
  static current?: RemovedDataClient;

  private readonly current$ = new BehaviorSubject<RemovedDataState>(null);
  /** `keep` lasts until everything that is open here is stored. */
  readonly state$ = this.current$.pipe(distinctUntilChanged());
  private keeping?: ReturnType<typeof setInterval>;

  constructor(
    private readonly client: OpClient<WorkerManagerOps>,
    private readonly docs: () => DocFrontend[]
  ) {
    RemovedDataClient.current = this;
  }

  /**
   * Call this if the page can ask. `storeFiles` puts the files of open notes
   * back when their notes are kept.
   */
  start(storeFiles = async () => {}) {
    let latest: RemovedDataState = null;
    this.client.ob$('removedData').subscribe({
      next: state => {
        if (this.current$.value === 'reload') return;
        if (state === 'reload') {
          clearInterval(this.keeping);
          this.current$.next(state);
          return;
        }
        if (state === 'keep') {
          this.docs().forEach(docs => docs.storeAgain());
          clearInterval(this.keeping);
          let retries = KEEP_RETRIES;
          let files: 'waiting' | 'storing' | 'done' = 'waiting';
          this.keeping = setInterval(() => {
            // The new databases are not open yet.
            if (latest) return;
            if (files === 'waiting') {
              files = 'storing';
              storeFiles()
                .catch(error => console.error('Failed to store files', error))
                .finally(() => (files = 'done'));
            }
            const updating = this.docs().filter(docs => docs.updating);
            if (updating.length) {
              if (retries-- > 0) updating.forEach(docs => docs.retryHeld());
              return;
            }
            if (files !== 'done') return;
            clearInterval(this.keeping);
            this.keeping = undefined;
            this.current$.next(null);
          }, STORED_CHECK_MS);
        } else {
          latest = state;
        }
        this.current$.next(
          latest === 'asking' || !this.keeping ? latest : 'keep'
        );
      },
      error: error => console.error('Failed to watch the database', error),
    });
  }

  answer(answer: RemovedDataAnswer) {
    return this.client.call('answerRemovedData', answer);
  }

  get state() {
    return this.current$.value;
  }

  /** Resolves when this device has the notes that are open here. */
  async settled() {
    await firstValueFrom(this.state$.pipe(filter(state => state === null)));
  }
}
