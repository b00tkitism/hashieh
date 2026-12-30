import * as Y from 'yjs';

import { errorText, PluginError } from './errors';
import { abortable, type Disposable, invoke } from './lifetime';
import { locate } from './observe';
import { recordNamespace } from './records';
import { parseTextRoot } from './shared-text';
import type { DocState, Workspace } from './workspace';

export type Delivery = {
  status: 'idle' | 'saving' | 'syncing' | 'offline' | 'failed';
  pending: number;
  savedLocally: number;
  completed: number;
  lastLocalMs: number | null;
  lastBatchMs: number | null;
  error: PluginError | null;
};
export type SyncedOptions = {
  stage?: 'local' | 'server';
  signal?: AbortSignal;
};
type Engine = Workspace['engine']['doc'];

const refusals = new Set([
  'DOC_ACTION_DENIED',
  'SPACE_ACCESS_DENIED',
  'ACCESS_DENIED',
]);

/** The server does not let this account send or read the document. */
export const isRefusal = (name: string | null | undefined) =>
  !!name && refusals.has(name);

// The store and its worker pass the name of an error on, not its class.
function deliveryError(name: string | null | undefined, message: string) {
  const code =
    name === 'QuotaExceededError'
      ? 'quota'
      : name === 'DOC_UPDATE_TOO_LARGE'
        ? 'limit'
        : name === 'DOC_REMOVED' || isRefusal(name)
          ? 'permission_denied'
          : 'unavailable';
  // What the browser says about a full disk is often no more than "Unknown error".
  return new PluginError(code, code === 'quota' ? '' : message);
}

function localProblem({ localError }: DocState) {
  return localError
    ? deliveryError(localError.name, localError.message)
    : undefined;
}

function serverProblem(state: DocState) {
  if (state.syncRemoved) {
    return new PluginError(
      'permission_denied',
      'The server no longer has this document, or access to it ended'
    );
  }
  const { syncErrorName, syncErrorMessage, syncRetrying } = state;
  if (!syncErrorMessage) {
    return syncRetrying
      ? new PluginError('offline', 'The server cannot be reached')
      : undefined;
  }
  const error = deliveryError(syncErrorName, syncErrorMessage);
  // The app connects again by itself, whatever broke the connection.
  return syncRetrying && error.code === 'unavailable'
    ? new PluginError('offline', syncErrorMessage)
    : error;
}

const barrierError = (reason: unknown) =>
  reason instanceof PluginError
    ? reason
    : deliveryError(
        reason instanceof Error ? reason.name : undefined,
        reason instanceof Error
          ? reason.message || 'Sync failed'
          : errorText(reason)
      );

/** The blocks that a transaction changed, and the roots of other changes. */
function touched({ changed, doc }: Y.Transaction) {
  const blocks = doc.share.get('blocks');
  const ids: string[] = [];
  const roots = new Set<object>();
  for (const [type, keys] of changed) {
    const { root, key } = locate(type as Y.AbstractType<unknown>);
    if (!Object.is(root, blocks)) {
      roots.add(root);
    } else if (key === null) {
      keys.forEach(id => id !== null && ids.push(id));
    } else {
      ids.push(key);
    }
  }
  return { ids, roots };
}

// For each origin in a document, the blocks that it has written.
const written = new WeakMap<Y.Doc, Map<string, Set<string>>>();

/**
 * Remember from now on which blocks each plugin writes in this document. Undo
 * can come much later, when somebody else has begun to watch.
 */
export function rememberWrites(doc: Y.Doc) {
  if (written.has(doc)) {
    return;
  }
  const origins = new Map<string, Set<string>>();
  written.set(doc, origins);
  doc.on('afterTransaction', (transaction: Y.Transaction) => {
    const { local, origin } = transaction;
    if (local && typeof origin === 'string') {
      const blocks = origins.get(origin) ?? new Set();
      touched(transaction).ids.forEach(id => blocks.add(id));
      origins.set(origin, blocks);
    }
  });
}

/**
 * Finds the local transactions that change data of this plugin: its own, and
 * others that touch its records. Undo names no plugin, so an Undo or Redo also
 * counts if it touches a block that this plugin has written.
 */
export function ownWrites(doc: Y.Doc, id: string) {
  const namespace = `ext:${id}`;
  const known = new WeakMap<object, boolean>();
  const isRecord = (root: object) => {
    if (!known.has(root)) {
      doc.share.forEach((value, key) =>
        known.set(
          value,
          recordNamespace(key) === namespace ||
            parseTextRoot(key)?.plugin === id
        )
      );
    }
    return !!known.get(root);
  };
  return (transaction: Y.Transaction) => {
    const { local, origin } = transaction;
    if (!local || origin === id) {
      return local;
    }
    const { ids, roots } = touched(transaction);
    const blocks = written.get(doc)?.get(id);
    return (
      [...roots].some(isRecord) ||
      (origin instanceof Y.UndoManager && ids.some(key => blocks?.has(key)))
    );
  };
}

// One wait at a time. Writes arriving during a wait form the next batch, so
// neither updates nor unbounded lists are kept while offline.
function batches(
  signal: AbortSignal,
  wait: () => Promise<void>,
  settled: (count: number, ms: number) => void,
  failed: (error: PluginError) => void
) {
  let first = 0;
  let queued = 0;
  let running = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1000;
  const drain = async () => {
    retry = undefined;
    while (!signal.aborted && queued) {
      const count = queued;
      const start = first;
      queued = 0;
      try {
        await wait();
      } catch (reason) {
        if (signal.aborted) {
          return;
        }
        first = start;
        queued += count;
        retry = setTimeout(() => void drain(), backoff);
        backoff = Math.min(30000, backoff * 2);
        failed(barrierError(reason));
        return;
      }
      if (signal.aborted) {
        return;
      }
      backoff = 1000;
      settled(count, performance.now() - start);
    }
    running = false;
  };
  return {
    add() {
      if (!queued) {
        first = performance.now();
      }
      queued++;
      if (!running) {
        running = true;
        // Start after all storage listeners have observed the transaction.
        queueMicrotask(() => void drain());
      }
    },
    /** Do not wait longer, because something changed. */
    hurry() {
      if (retry !== undefined) {
        clearTimeout(retry);
        backoff = 1000;
        retry = setTimeout(() => void drain());
      }
    },
    stop: () => clearTimeout(retry),
  };
}

const serverBarrier = (engine: Engine, docId: string, signal: AbortSignal) => {
  if (!engine.waitForSynced) {
    throw new PluginError('unavailable', 'Document sync barrier unavailable');
  }
  return engine.waitForSynced(docId, signal, { delivered: true });
};

/** Follow the writes for which `counts` is true, from now on. */
export function watchDelivery(
  engine: Engine,
  docId: string,
  doc: Y.Doc,
  counts: (transaction: Y.Transaction) => boolean,
  callback: (state: Delivery) => void,
  scoped: (cleanup: () => void) => Disposable
) {
  if (!engine.waitForSynced) {
    throw new PluginError('unavailable', 'Document sync barrier unavailable');
  }
  const controller = new AbortController();
  const { signal } = controller;
  let written = 0;
  let saved = 0;
  let completed = 0;
  let lastLocalMs: number | null = null;
  let lastBatchMs: number | null = null;
  let engineState: DocState | undefined;
  let localFailure: PluginError | undefined;
  let serverFailure: PluginError | undefined;
  let last = '';

  // The barrier for the server includes saving on this device.
  const savedLocally = () => Math.max(saved, completed);
  const problem = () =>
    (savedLocally() < written
      ? ((engineState && localProblem(engineState)) ?? localFailure)
      : undefined) ??
    (engineState && serverProblem(engineState)) ??
    serverFailure ??
    null;
  const report = (changedOnly = false) => {
    if (signal.aborted) {
      return;
    }
    const pending = written - completed;
    const error = pending ? problem() : null;
    const status = !pending
      ? 'idle'
      : error
        ? error.code === 'offline'
          ? 'offline'
          : 'failed'
        : savedLocally() < written
          ? 'saving'
          : 'syncing';
    const problemKey = JSON.stringify([status, error?.code, error?.message]);
    if (changedOnly && problemKey === last) {
      return;
    }
    last = problemKey;
    const state: Delivery = {
      status,
      pending,
      savedLocally: savedLocally(),
      completed,
      lastLocalMs,
      lastBatchMs,
      error,
    };
    invoke(() => callback(state), 'Delivery listener failed');
  };

  const local =
    engine.waitForUpdated &&
    batches(
      signal,
      async () => engine.waitForUpdated?.(docId, signal),
      (count, ms) => {
        localFailure = undefined;
        saved += count;
        lastLocalMs = ms;
        report();
      },
      error => {
        localFailure = error;
        report();
      }
    );
  const server = batches(
    signal,
    () => serverBarrier(engine, docId, signal),
    (count, ms) => {
      serverFailure = undefined;
      completed += count;
      lastBatchMs = ms;
      report();
    },
    error => {
      serverFailure = error;
      report();
    }
  );
  const update = (
    _: Uint8Array,
    __: unknown,
    ___: Y.Doc,
    transaction: Y.Transaction
  ) => {
    if (signal.aborted || !counts(transaction)) {
      return;
    }
    written++;
    local?.add();
    server.add();
    report();
  };
  doc.on('update', update);
  const states = engine.docState$?.(docId).subscribe(state => {
    const wasRemoved = engineState?.syncRemoved;
    engineState = state;
    if (wasRemoved && !state.syncRemoved) {
      serverFailure = undefined;
      server.hurry();
    }
    if (written > completed) {
      report(true);
    }
  });
  const token = scoped(() => {
    doc.off('update', update);
    states?.unsubscribe();
    local?.stop();
    server.stop();
    controller.abort();
  });
  report();
  return token;
}

/** Wait for everything written so far, by anyone on this device. */
export async function whenSynced(
  engine: Engine,
  docId: string,
  { stage = 'server', signal }: SyncedOptions,
  scoped: (cleanup: () => void) => Disposable
) {
  if (stage !== 'local' && stage !== 'server') {
    throw new PluginError('invalid', `Unknown stage ${String(stage)}`);
  }
  signal?.throwIfAborted();
  const closed = new AbortController();
  const token = scoped(() => closed.abort());
  const signals = [closed.signal];
  if (signal) {
    signals.push(signal);
  }
  const stopped = AbortSignal.any(signals);
  const failed = Promise.withResolvers<never>();
  let states: { unsubscribe(): void } | undefined;
  try {
    // A transaction that is still open ends first.
    await Promise.resolve();
    stopped.throwIfAborted();
    const wait = async () => {
      if (stage === 'server') {
        return serverBarrier(engine, docId, stopped);
      }
      if (!engine.waitForUpdated) {
        throw new PluginError('unavailable', 'Local saving status unavailable');
      }
      return engine.waitForUpdated(docId, stopped);
    };
    const done = wait().catch(reason => {
      stopped.throwIfAborted();
      throw barrierError(reason);
    });
    states = engine.docState$?.(docId).subscribe(state => {
      const error =
        localProblem(state) ??
        (stage === 'server' ? serverProblem(state) : undefined);
      if (error && error.code !== 'offline') {
        failed.reject(error);
      }
    });
    await abortable(stopped, Promise.race([done, failed.promise]));
  } finally {
    states?.unsubscribe();
    token.dispose();
  }
}
