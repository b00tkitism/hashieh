import { groupBy } from 'lodash-es';
import { nanoid } from 'nanoid';
import {
  BehaviorSubject,
  combineLatest,
  filter,
  first,
  lastValueFrom,
  map,
  Observable,
  ReplaySubject,
  share,
  shareReplay,
  startWith,
  Subject,
  throttleTime,
} from 'rxjs';
import {
  applyUpdate,
  type Doc as YDoc,
  encodeStateAsUpdate,
  Map as YMap,
  type Transaction as YTransaction,
} from 'yjs';

import type {
  DocLifecycle,
  DocRecord,
  DocStorage,
  PeerWorkspaceState,
} from '../storage';
import {
  DOC_CREATE_UNAVAILABLE,
  type DocSync,
  type DocSyncState,
  type WaitForSyncedOptions,
} from '../sync/doc';
import { AsyncPriorityQueue } from '../utils/async-priority-queue';
import { isEmptyUpdate } from '../utils/is-empty-update';
import { takeUntilAbort } from '../utils/take-until-abort';
import { MANUALLY_STOP, throwIfAborted } from '../utils/throw-if-aborted';
import { mergeUpdates } from '../utils/yjs-codec';

const NBSTORE_ORIGIN = 'nbstore-frontend';

type Job =
  | {
      type: 'load';
      docId: string;
    }
  | {
      type: 'save';
      docId: string;
      update: Uint8Array;
    }
  | {
      type: 'apply';
      docId: string;
      update: Uint8Array;
    };

interface DocFrontendOptions {
  mergeUpdates?: (updates: Uint8Array[]) => Promise<Uint8Array> | Uint8Array;
}

/** A failure to load or save a document on this device. It is tried again. */
export type DocStorageError = { name: string; message: string };

type Held = {
  jobs: Job[];
  error: DocStorageError;
  delay: number;
  /** Changes were refused for seconds, not just once. */
  refused: boolean;
  /** Set while waiting, and undefined during the next attempt. */
  timer?: ReturnType<typeof setTimeout>;
};

const HOLD_MIN_MS = 1000;
const HOLD_MAX_MS = 30_000;
const REFUSED_MS = 4000;
const UNANSWERED_CHECK_MS = 1000;
/** Slow storage is not stuck: any answer starts the count again. */
const UNANSWERED_CHECKS = 15;
const nextHold = (delay: number) => Math.min(HOLD_MAX_MS, delay * 2);

const waitFor = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });

export type DocFrontendDocState = {
  /**
   * some data is available in yjs doc instance
   */
  ready: boolean;
  /**
   * data is loaded from local doc storage and applied to yjs doc instance
   */
  loaded: boolean;
  /**
   * some data is being applied to yjs doc instance, or some data is being saved to local doc storage
   */
  updating: boolean;
  /**
   * the doc is syncing with remote peers
   */
  syncing: boolean;
  /**
   * the doc is synced with remote peers
   */
  synced: boolean;
  /**
   * the doc is retrying to sync with remote peers
   */
  syncRetrying: boolean;
  /**
   * the error message when syncing with remote peers
   */
  syncErrorMessage: string | null;
  /**
   * the name of that error, such as DOC_ACTION_DENIED
   */
  syncErrorName: string | null;
  /**
   * the remote peers do not have this doc anymore, or no longer grant access to it.
   * `synced` is true then, because nothing is left to do
   */
  syncRemoved: boolean;
  /**
   * the doc could not be loaded or saved on this device. `updating` stays true until a retry succeeds
   */
  localError: DocStorageError | null;
};

export type DocFrontendState = {
  /**
   * total number of docs
   */
  total: number;
  /**
   * number of docs that have been loaded to yjs doc instance
   */
  loaded: number;
  /**
   * some data is being applied to yjs doc instance, or some data is being saved to local doc storage
   */
  updating: boolean;
  /**
   * number of docs that are syncing with remote peers
   */
  syncing: number;
  /**
   * whether all docs are synced with remote peers
   */
  synced: boolean;
  /**
   * whether the doc is retrying to sync with remote peers
   */
  syncRetrying: boolean;
  /**
   * the error message when syncing with remote peers
   */
  syncErrorMessage: string | null;
  syncError?: DocSyncState['error'];
};

export class DocFrontend {
  /**
   * Those with changes that the device has refused for seconds, or not answered
   * for long. They are lost if the page is left now.
   */
  static readonly unstored$ = new BehaviorSubject<ReadonlySet<DocFrontend>>(
    new Set()
  );

  private readonly uniqueId = `frontend:${nanoid()}`;

  private readonly prioritySettings = new Map<string, number>();

  private readonly status = {
    docs: new Map<string, YDoc>(),
    connectedDocs: new Set<string>(),
    readyDocs: new Set<string>(),
    jobDocQueue: new AsyncPriorityQueue(),
    jobMap: new Map<string, Job[]>(),
    currentJob: null as { docId: string; jobs: Job[] } | null,
    /** Jobs that failed on this device and wait for another attempt. */
    held: new Map<string, Held>(),
  };

  private readonly statusUpdatedSubject$ = new Subject<string>();

  private readonly abort = new AbortController();
  private answerCheck?: ReturnType<typeof setInterval>;
  private unanswered = 0;

  constructor(
    public readonly storage: DocStorage,
    private readonly sync: DocSync,
    readonly options: DocFrontendOptions = {}
  ) {}

  private readonly pendingCreates$ = new BehaviorSubject<string[]>([]);
  private readonly stopped$ = new BehaviorSubject(false);
  readonly workspaceState$ = combineLatest([
    this.sync.workspaceState$.pipe(startWith(null)),
    this.pendingCreates$,
    this.stopped$,
  ]).pipe(
    map(([state, pending, stopped]): PeerWorkspaceState | null => {
      if (stopped)
        return state ? { ...state, ready: false, docs: [], clocks: {} } : null;
      if (!state && pending.length === 0) return null;
      const current = state ?? {
        ready: false,
        cacheToken: 0,
        docs: [],
        clocks: {},
      };
      const ids = new Set(current.docs.map(doc => doc.docId));
      return {
        ...current,
        docs: [
          ...current.docs,
          ...pending
            .filter(id => !ids.has(id))
            .map(docId => ({
              docId,
              timestamp: Date.now(),
              lifecycle: null,
              lifecycleChangedAt: null,
              pendingCreate: true,
            })),
        ],
      };
    }),
    shareReplay({ bufferSize: 1, refCount: true })
  );

  /**
   * If this device cannot store that now, it is tried again. The doc would
   * otherwise vanish together with what the user is writing into it.
   */
  async createDoc(docId: string) {
    this.pendingCreates$.next([...this.pendingCreates$.value, docId]);
    try {
      for (let delay = HOLD_MIN_MS; ; delay = nextHold(delay)) {
        try {
          return await this.sync.createDoc(docId);
        } catch (error) {
          if (error instanceof Error && error.name === DOC_CREATE_UNAVAILABLE)
            throw error;
          throwIfAborted(this.abort.signal);
          console.error('Local doc storage failed, retrying', docId, error);
        }
        await waitFor(delay, this.abort.signal);
      }
    } finally {
      this.pendingCreates$.next(
        this.pendingCreates$.value.filter(id => id !== docId)
      );
    }
  }

  /** Created here, and not confirmed by the local storage yet. */
  isCreatingDoc(docId: string) {
    return this.pendingCreates$.value.includes(docId);
  }

  refreshWorkspaceState() {
    return this.sync.refreshWorkspaceState();
  }

  async applyDocLifecycle(docId: string, lifecycle: DocLifecycle) {
    if (!this.storage.applyDocLifecycle) {
      throw new Error('Document lifecycle is unavailable');
    }
    return this.storage.applyDocLifecycle(docId, lifecycle);
  }

  /** The part of `docState$` that this side knows without asking the storage. */
  localState(docId: string) {
    return {
      ready: this.status.readyDocs.has(docId),
      loaded: this.status.connectedDocs.has(docId),
      updating:
        (this.status.jobMap.get(docId)?.length ?? 0) > 0 ||
        this.status.currentJob?.docId === docId ||
        this.status.held.has(docId),
      localError: this.status.held.get(docId)?.error ?? null,
    };
  }

  private _docState$(docId: string): Observable<DocFrontendDocState> {
    const frontendState$ = new Observable<{
      ready: boolean;
      loaded: boolean;
      updating: boolean;
      localError: DocStorageError | null;
    }>(subscribe => {
      const next = () => {
        subscribe.next(this.localState(docId));
      };
      next();
      return this.statusUpdatedSubject$.subscribe(updatedId => {
        if (updatedId === docId) next();
      });
    });
    const syncState$ = this.sync.docState$(docId);
    return combineLatest([frontendState$, syncState$]).pipe(
      map(([frontend, sync]) => ({
        ...frontend,
        synced: sync.synced,
        syncing: sync.syncing,
        syncRetrying: sync.retrying,
        syncErrorMessage: sync.errorMessage,
        syncErrorName: sync.errorName ?? null,
        syncRemoved: sync.removed ?? false,
      }))
    );
  }

  docState$(docId: string): Observable<DocFrontendDocState> {
    return this._docState$(docId).pipe(
      throttleTime(1000, undefined, {
        trailing: true,
        leading: true,
      })
    );
  }

  private readonly _state$ = combineLatest([
    new Observable<{ total: number; loaded: number; updating: boolean }>(
      subscriber => {
        const next = () => {
          subscriber.next({
            total: this.status.docs.size,
            loaded: this.status.connectedDocs.size,
            updating: this.updating,
          });
        };
        next();
        return this.statusUpdatedSubject$.subscribe(() => {
          next();
        });
      }
    ),
    this.sync.state$,
  ]).pipe(
    map(([frontend, sync]) => ({
      total: sync.total ?? frontend.total,
      loaded: frontend.loaded,
      updating: frontend.updating,
      syncing: sync.syncing,
      synced: sync.synced,
      syncRetrying: sync.retrying,
      syncErrorMessage: sync.errorMessage,
      syncError: sync.error,
    })),
    share({
      connector: () => new ReplaySubject(1),
    })
  ) satisfies Observable<DocFrontendState>;

  state$ = this._state$.pipe(
    throttleTime(1000, undefined, {
      leading: true,
      trailing: true,
    })
  );

  start() {
    if (this.abort.signal.aborted) {
      throw new Error('doc frontend can only start once');
    }
    this.mainLoop(this.abort.signal).catch(error => {
      console.error(error);
    });
  }

  /** Whether something is not stored on this device yet. */
  get updating() {
    return (
      this.status.jobMap.size > 0 ||
      this.status.currentJob !== null ||
      this.status.held.size > 0
    );
  }

  private updateUnstored() {
    const unstored =
      !this.stopped$.value &&
      (this.unanswered >= UNANSWERED_CHECKS ||
        [...this.status.held.values()].some(({ refused }) => refused));
    const all = new Set(DocFrontend.unstored$.value);
    if (unstored === all.has(this)) return;
    if (unstored) all.add(this);
    else all.delete(this);
    DocFrontend.unstored$.next(all);
  }

  /** A stuck database gives neither a result nor an error. */
  private awaitAnswer() {
    // Counted, because the time also passes while the computer sleeps.
    this.answerCheck ??= setInterval(() => {
      const { currentJob, jobMap } = this.status;
      const waits = [currentJob?.jobs ?? [], ...jobMap.values()].some(jobs =>
        jobs.some(job => job.type === 'save')
      );
      if (waits) this.unanswered++;
      else this.stopAwaiting();
      this.updateUnstored();
    }, UNANSWERED_CHECK_MS);
  }

  private stopAwaiting() {
    clearInterval(this.answerCheck);
    this.answerCheck = undefined;
    this.unanswered = 0;
  }

  /**
   * The storage has lost what it had. Give it all that is loaded here, before
   * later changes, which could not be read alone.
   */
  storeAgain() {
    this.unanswered = 0;
    for (const held of this.status.held.values()) held.refused = false;
    this.updateUnstored();
    this.retryHeld();
    for (const docId of this.status.connectedDocs) {
      const doc = this.status.docs.get(docId);
      if (!doc) continue;
      this.schedule({ type: 'save', docId, update: encodeStateAsUpdate(doc) });
    }
  }

  /** A paused local save, distinct from a failed load or a retry in flight. */
  canRetryHeldDoc(docId: string) {
    return (
      !this.abort.signal.aborted &&
      this.status.connectedDocs.has(docId) &&
      this.status.held.get(docId)?.timer !== undefined
    );
  }

  /** Retry only the reviewed save. A later failure has its own identity.
   * Keep the ordinary queue, including new edits made while it was waiting. */
  retryHeldDoc(docId: string, expected: DocStorageError) {
    const held = this.status.held.get(docId);
    if (!held || held.error !== expected || !this.canRetryHeldDoc(docId))
      return false;
    this.retry(docId, held);
    this.statusUpdatedSubject$.next(docId);
    return true;
  }

  /** Try now what would be tried later. */
  retryHeld() {
    for (const [docId, held] of this.status.held) {
      if (held.timer) this.retry(docId, held);
    }
  }

  stop() {
    this.stopped$.next(true);
    this.abort.abort(MANUALLY_STOP);
    for (const { timer } of this.status.held.values()) clearTimeout(timer);
    this.stopAwaiting();
    this.updateUnstored();
  }

  private async mainLoop(signal?: AbortSignal) {
    await this.storage.connection.waitForConnected(signal);
    const dispose = this.storage.subscribeDocUpdate((record, origin) => {
      this.event.onStorageUpdate(record, origin);
    });
    const disposeDelete = this.storage.subscribeDocDelete?.(docId => {
      const doc = this.status.docs.get(docId);
      if (doc) this.disconnectDoc(doc);
    });
    try {
      // wait for storage to connect
      await Promise.race([
        this.storage.connection.waitForConnected(signal),
        new Promise((_, reject) => {
          signal?.addEventListener('abort', reason => {
            reject(reason);
          });
        }),
      ]);

      while (true) {
        throwIfAborted(signal);

        const docId = await this.status.jobDocQueue.asyncPop(undefined, signal);
        const jobs = this.status.jobMap.get(docId);
        this.status.jobMap.delete(docId);

        if (!jobs) {
          this.statusUpdatedSubject$.next(docId);
          continue;
        }

        this.status.currentJob = { docId, jobs };
        this.statusUpdatedSubject$.next(docId);

        await this.process(docId, jobs, signal);

        this.status.currentJob = null;
        this.unanswered = 0;
        this.updateUnstored();
        this.statusUpdatedSubject$.next(docId);
      }
    } finally {
      dispose();
      disposeDelete?.();
    }
  }

  private async process(docId: string, incoming: Job[], signal?: AbortSignal) {
    const held = this.status.held.get(docId);
    const retrying = held && held.timer === undefined;
    let jobs = incoming;
    if (held && !retrying) {
      // Before the content is loaded, nothing can be applied or saved. After
      // that, only saving waits for the next attempt.
      const waits = held.jobs.some(job => job.type === 'load')
        ? () => true
        : (job: Job) => job.type === 'save';
      held.jobs.push(...jobs.filter(waits));
      jobs = jobs.filter(job => !waits(job));
    }
    const { apply, load, save } = groupBy(jobs, job => job.type) as {
      [key in Job['type']]?: Job[];
    };

    try {
      if (load?.length) {
        await this.jobs.load(load[0] as any, signal);
      }
    } catch (error) {
      this.hold(docId, jobs, error, signal);
      return;
    }

    for (const applyJob of apply ?? []) {
      await this.jobs.apply(applyJob as any, signal);
    }

    try {
      if (save?.length) {
        await this.jobs.save(docId, save as any, signal);
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'DOC_DELETED') {
        const doc = this.status.docs.get(docId);
        if (doc) this.disconnectDoc(doc);
      } else {
        this.hold(docId, save ?? [], error, signal);
      }
      return;
    }

    if (retrying) {
      this.release(docId);
    }
  }

  /**
   * Keep jobs that this device could not store, for example because its disk is full,
   * and try them again later. Other docs go on meanwhile.
   */
  private hold(
    docId: string,
    jobs: Job[],
    reason: unknown,
    signal?: AbortSignal
  ) {
    throwIfAborted(signal);
    if (!this.status.docs.has(docId)) {
      return;
    }
    const previous = this.status.held.get(docId);
    if (!previous) {
      console.error('Local doc storage failed, retrying', docId, reason);
    }
    const delay = previous ? nextHold(previous.delay) : HOLD_MIN_MS;
    const held: Held = {
      jobs,
      error:
        reason instanceof Error
          ? { name: reason.name, message: reason.message }
          : { name: 'Error', message: String(reason) },
      delay,
      refused: delay >= REFUSED_MS && jobs.some(job => job.type === 'save'),
    };
    held.timer = setTimeout(() => this.retry(docId, held), delay);
    this.status.held.set(docId, held);
    this.updateUnstored();
  }

  private retry(docId: string, held: Held) {
    clearTimeout(held.timer);
    held.timer = undefined;
    const later = this.status.jobMap.get(docId) ?? [];
    this.status.jobMap.set(docId, [...held.jobs.splice(0), ...later]);
    this.status.jobDocQueue.push(docId, this.prioritySettings.get(docId));
    this.awaitAnswer();
  }

  private release(docId: string) {
    clearTimeout(this.status.held.get(docId)?.timer);
    this.status.held.delete(docId);
    this.updateUnstored();
  }

  /**
   * Connect a doc to the frontend, the doc will sync with the doc storage.
   * @param doc - The doc to connect
   */
  connectDoc(doc: YDoc) {
    this._connectDoc(doc);
  }

  readonly jobs = {
    load: async (job: Job & { type: 'load' }, signal?: AbortSignal) => {
      const doc = this.status.docs.get(job.docId);
      if (!doc) {
        return;
      }
      const existingData = encodeStateAsUpdate(doc);

      if (!isEmptyUpdate(existingData)) {
        this.schedule({
          type: 'save',
          docId: doc.guid,
          update: existingData,
        });
      }

      // mark doc as loaded
      doc.emit('sync', [true, doc]);

      const docRecord = await this.storage.getDoc(job.docId);
      throwIfAborted(signal);
      if (this.status.docs.get(job.docId) !== doc) return;

      if (docRecord && !isEmptyUpdate(docRecord.bin)) {
        this.applyUpdate(job.docId, docRecord.bin);

        this.status.readyDocs.add(job.docId);
      }

      this.status.connectedDocs.add(job.docId);
      this.statusUpdatedSubject$.next(job.docId);
    },
    save: async (
      docId: string,
      jobs: (Job & { type: 'save' })[],
      signal?: AbortSignal
    ) => {
      const doc = this.status.docs.get(docId);
      if (!doc) {
        return;
      }
      if (this.status.connectedDocs.has(docId)) {
        // After a failure the storage may also have lost what it had before.
        // A change alone could not be read without that.
        const merged = this.status.held.has(docId)
          ? encodeStateAsUpdate(doc)
          : await this.mergeUpdates(
              jobs.map(j => j.update).filter(update => !isEmptyUpdate(update))
            );
        throwIfAborted(signal);
        await this.storage.pushDocUpdate(
          {
            docId,
            bin: merged,
          },
          this.uniqueId
        );
      }
    },
    apply: async (job: Job & { type: 'apply' }, signal?: AbortSignal) => {
      throwIfAborted(signal);
      if (!this.status.docs.has(job.docId)) {
        return;
      }
      if (this.status.connectedDocs.has(job.docId)) {
        this.applyUpdate(job.docId, job.update);
      }
      if (!isEmptyUpdate(job.update)) {
        this.status.readyDocs.add(job.docId);
        this.statusUpdatedSubject$.next(job.docId);
      }
    },
  };

  event = {
    onStorageUpdate: (update: DocRecord, origin?: string) => {
      if (origin !== this.uniqueId) {
        this.schedule({
          type: 'apply',
          docId: update.docId,
          update: update.bin,
        });
      }
    },
  };

  /**
   * Disconnect a doc from the frontend, the doc will stop syncing with the doc storage.
   * It's not recommended to use this method directly, better to use `doc.destroy()`.
   *
   * @param doc - The doc to disconnect
   */
  disconnectDoc(doc: YDoc) {
    this.status.docs.delete(doc.guid);
    this.status.connectedDocs.delete(doc.guid);
    this.status.readyDocs.delete(doc.guid);
    this.status.jobDocQueue.remove(doc.guid);
    this.status.jobMap.delete(doc.guid);
    this.release(doc.guid);
    this.statusUpdatedSubject$.next(doc.guid);
    doc.off('update', this.handleDocUpdate);
  }

  addPriority(id: string, priority: number) {
    const undoSyncPriority = this.sync?.addPriority(id, priority);
    const oldPriority = this.prioritySettings.get(id) ?? 0;
    const newPriority = oldPriority + priority;

    this.prioritySettings.set(id, newPriority);
    this.status.jobDocQueue.setPriority(id, newPriority);

    return () => {
      const currentPriority = this.prioritySettings.get(id) ?? 0;
      const restoredPriority = currentPriority - priority;
      this.prioritySettings.set(id, restoredPriority);
      this.status.jobDocQueue.setPriority(id, restoredPriority);

      undoSyncPriority?.();
    };
  }

  private _connectDoc(doc: YDoc) {
    if (this.status.docs.has(doc.guid)) {
      throw new Error('doc already connected');
    }
    this.schedule({
      type: 'load',
      docId: doc.guid,
    });

    this.status.docs.set(doc.guid, doc);
    this.statusUpdatedSubject$.next(doc.guid);

    doc.on('update', this.handleDocUpdate);

    doc.on('destroy', () => {
      this.disconnectDoc(doc);
    });
  }

  private schedule(job: Job) {
    const priority = this.prioritySettings.get(job.docId) ?? 0;
    this.status.jobDocQueue.push(job.docId, priority);

    const existingJobs = this.status.jobMap.get(job.docId) ?? [];
    existingJobs.push(job);
    this.status.jobMap.set(job.docId, existingJobs);
    if (job.type === 'save') this.awaitAnswer();
    this.statusUpdatedSubject$.next(job.docId);
  }

  private isApplyingUpdate = false;

  applyUpdate(docId: string, update: Uint8Array) {
    const doc = this.status.docs.get(docId);
    if (doc && !isEmptyUpdate(update)) {
      try {
        this.isApplyingUpdate = true;
        applyUpdate(doc, update, NBSTORE_ORIGIN);
      } catch (err) {
        console.error('failed to apply update yjs doc', err);
      } finally {
        this.isApplyingUpdate = false;
      }
    }
  }

  private readonly handleDocUpdate = (
    update: Uint8Array,
    origin: any,
    doc: YDoc,
    transaction: YTransaction
  ) => {
    if (origin === NBSTORE_ORIGIN) {
      return;
    }
    if (this.isApplyingUpdate && BUILD_CONFIG.debug) {
      let changedList = '';
      for (const [changed, keys] of transaction.changed) {
        for (const key of keys) {
          if (changed instanceof YMap && key) {
            changedList += `${key} => ${changed.get(key)}\n`;
          }
        }
      }
      console.warn(`⚠️ When nbstore applies a remote update, some code triggers a local change to the doc.
This will causes the document's 'edited by' to become the current user, even if the user has not actually modified the document.
This is usually caused by a coding error and needs to be fixed by the developer.
Changed:
${changedList}
`);
    }
    if (!this.status.docs.has(doc.guid)) {
      return;
    }

    this.schedule({
      type: 'save',
      docId: doc.guid,
      update,
    });
  };

  protected mergeUpdates(updates: Uint8Array[]) {
    return mergeUpdates(
      updates.filter(bin => !isEmptyUpdate(bin)),
      this.options?.mergeUpdates
    );
  }

  async waitForUpdated(docId?: string, abort?: AbortSignal) {
    const source$: Observable<DocFrontendDocState | DocFrontendState> = docId
      ? this._docState$(docId)
      : this._state$;
    await lastValueFrom(
      source$.pipe(
        filter(status => !status.updating),
        takeUntilAbort(abort),
        first()
      )
    );
    return;
  }

  async waitForDocLoaded(docId: string, abort?: AbortSignal) {
    await lastValueFrom(
      this._docState$(docId).pipe(
        filter(state => state.loaded),
        takeUntilAbort(abort),
        first()
      )
    );
  }

  /** See `DocSync.waitForSynced` for the options. */
  async waitForSynced(
    docId?: string,
    abort?: AbortSignal,
    options?: WaitForSyncedOptions
  ) {
    await this.waitForUpdated(docId, abort);
    await this.sync.waitForSynced(docId, abort, options);
  }

  async waitForDocReady(docId: string, abort?: AbortSignal) {
    await lastValueFrom(
      this._docState$(docId).pipe(
        filter(state => state.ready),
        takeUntilAbort(abort),
        first()
      )
    );
  }

  async resetSync() {
    await this.sync.resetSync();
  }
}
