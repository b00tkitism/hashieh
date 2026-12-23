import { errorText, PluginError, type PluginErrorCode } from './errors';
import { abortAfter, checkTimeout } from './tasks';

// packages/api/worker.js in the SDK is the other side of this protocol. A
// worker can also use its own messages, so mark the ones that are ours.
const mark = 'affineExt';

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
type Reply = { id: number } & (
  | { affineExt: 'result'; value: unknown }
  | { affineExt: 'progress'; value: unknown }
  | { affineExt: 'error'; error: Failure }
  | { affineExt: 'ready' }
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
  let last = 0;
  let ready = false;
  let closed: { reason: unknown } | undefined;

  const rejectAll = (reason: unknown) => {
    for (const { reject } of calls.values()) {
      reject(reason);
    }
  };
  const failed = (message: string, cause?: unknown) => {
    const error = new PluginError('unavailable', message, { cause });
    if (!ready) {
      // Its script did not load, so nothing will ever answer.
      closed ??= { reason: error };
    }
    rejectAll(error);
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
  worker.addEventListener('messageerror', () =>
    failed('Worker sent an unreadable message')
  );

  async function call<T = unknown>(
    method: string,
    args: unknown[] = [],
    options: CallOptions = {}
  ): Promise<T> {
    const { transfer = [], timeoutMs, onProgress } = options;
    checkTimeout(timeoutMs);
    if (closed) {
      throw closed.reason;
    }
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    signal.throwIfAborted();
    const id = ++last;
    const abort = () => {
      calls.get(id)?.reject(signal.reason);
      worker.postMessage({ [mark]: 'cancel', id });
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
        try {
          worker.postMessage({ [mark]: 'call', id, method, args }, transfer);
        } catch (error) {
          reject(
            new PluginError('invalid', `Could not send: ${errorText(error)}`, {
              cause: error,
            })
          );
        }
      });
    } finally {
      calls.delete(id);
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
