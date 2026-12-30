import { errorText, PluginError, type PluginErrorCode } from './errors';
import { abortAfter, checkTimeout } from './tasks';

// packages/api/worker.js in the SDK is the other side of this protocol. A
// worker can also use its own messages, so mark the ones that are ours.
// `ready` says that it can receive calls, `failed` that it may never get there.
const mark = 'affineExt';
const maxPending = 64;
const defaultTimeoutMs = 60_000;

type CallOptions = {
  signal?: AbortSignal;
  transfer?: Transferable[];
  timeoutMs?: number;
  onProgress?: (value: unknown) => void;
};
type Failure = {
  name: string;
  message: string;
  stack?: string;
  code?: string;
  retryAfterMs?: number;
};
type Outgoing = {
  message: { affineExt: 'call'; id: number; method: string; args: unknown[] };
  transfer: Transferable[];
};
type Reply = { id: number } & (
  | { affineExt: 'result'; value: unknown }
  | { affineExt: 'progress'; value: unknown }
  | { affineExt: 'error'; error: Failure }
  | { affineExt: 'ready' }
  | { affineExt: 'failed'; error: Failure }
);
type Call = {
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  onProgress?: (value: unknown) => void;
};

function revive({ name, message, stack, code, retryAfterMs }: Failure) {
  const error =
    name === 'PluginError' && code
      ? new PluginError(code as PluginErrorCode, message, { retryAfterMs })
      : Object.assign(new Error(message), { name }, code && { code });
  error.stack = stack ?? error.stack;
  return error;
}

export function workerCalls(worker: Worker) {
  const calls = new Map<number, Call>();
  // A worker can load something, such as WebAssembly, before it listens. The
  // browser drops messages that arrive earlier.
  const held = new Map<number, Outgoing>();
  let last = 0;
  let ready = false;
  let failure: PluginError | undefined;
  let closed: { reason: unknown } | undefined;

  const rejectAll = (reason: unknown) => {
    held.clear();
    for (const { reject } of calls.values()) {
      reject(reason);
    }
    calls.clear();
  };
  const failed = (message: string, cause?: unknown) => {
    const error = new PluginError('unavailable', message, { cause });
    if (!ready) {
      // Probably its script ended here. If it was something else, the worker
      // still becomes ready.
      failure ??= error;
    }
    rejectAll(error);
  };
  const send = ({ message, transfer }: Outgoing) => {
    if (!calls.has(message.id)) return;
    try {
      if (ready) {
        worker.postMessage(message, transfer);
      } else {
        // Take the arguments now, as postMessage does. The copy of `transfer`
        // lists the moved objects for the second step.
        const copy = structuredClone({ message, transfer }, { transfer });
        // A getter can cancel the call or terminate the worker during cloning.
        if (!calls.has(message.id)) return;
        if (ready) send(copy);
        else held.set(message.id, copy);
      }
    } catch (error) {
      calls.get(message.id)?.reject(
        new PluginError('invalid', `Could not send: ${errorText(error)}`, {
          cause: error,
        })
      );
    }
  };
  // Added before the plugin can add its own listeners, which therefore never
  // see these messages.
  worker.addEventListener('message', event => {
    const reply = event.data as Reply | null;
    if (!reply || typeof reply !== 'object' || !(mark in reply)) {
      return;
    }
    event.stopImmediatePropagation();
    if (reply.affineExt === 'ready') {
      ready = true;
      failure = undefined;
      const waiting = [...held.values()];
      held.clear();
      waiting.forEach(send);
      return;
    }
    if (reply.affineExt === 'failed') {
      const cause = revive(reply.error);
      failed(`Worker failed: ${errorText(cause)}`, cause);
      return;
    }
    const call = calls.get(reply.id);
    if (reply.affineExt === 'progress') {
      try {
        call?.onProgress?.(reply.value);
      } catch (error) {
        call?.reject(error);
        worker.postMessage({ [mark]: 'cancel', id: reply.id });
      }
    } else if (reply.affineExt === 'error') {
      call?.reject(revive(reply.error));
    } else {
      call?.resolve(reply.value);
    }
  });
  worker.addEventListener('error', event =>
    failed(`Worker failed: ${event.message || 'could not load'}`, event.error)
  );
  worker.addEventListener('messageerror', () => {
    // Before it is ready, this cannot be the answer to a call.
    if (ready) {
      failed('Worker sent an unreadable message');
    }
  });

  async function call<T = unknown>(
    method: string,
    args: unknown[] = [],
    options: CallOptions = {}
  ): Promise<T> {
    const { transfer = [], timeoutMs = defaultTimeoutMs, onProgress } = options;
    checkTimeout(timeoutMs);
    if (closed) {
      throw closed.reason;
    }
    if (failure) {
      throw failure;
    }
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    signal.throwIfAborted();
    // Bound both the startup queue and unanswered messages. Refuse before
    // structuredClone or postMessage can detach the caller's buffers.
    if (calls.size >= maxPending) {
      throw new PluginError('limit', 'A worker can have 64 calls in progress');
    }
    const id = ++last;
    const abort = () => {
      const pending = calls.get(id);
      if (!pending) return;
      calls.delete(id);
      pending.reject(signal.reason);
      if (!held.delete(id) && ready) {
        worker.postMessage({ [mark]: 'cancel', id });
      }
    };
    const stopTimer = abortAfter(controller, timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<T>((resolve, reject) => {
        calls.set(id, {
          resolve: value => resolve(value as T),
          reject,
          onProgress,
        });
        send({ message: { [mark]: 'call', id, method, args }, transfer });
      });
    } finally {
      calls.delete(id);
      held.delete(id);
      stopTimer();
      signal.removeEventListener('abort', abort);
    }
  }

  return {
    call,
    close(reason: unknown) {
      closed = { reason };
      rejectAll(reason);
    },
  };
}
