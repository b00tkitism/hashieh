import { PluginError } from './errors';

export type Disposable = { dispose: () => void };

// Synchronous extension points must close their registration window before
// the next microtask. Consume late rejections so they stay local to the plugin.
export function assertSynchronous(result: unknown, operation: string) {
  if (
    result !== null &&
    (typeof result === 'object' || typeof result === 'function') &&
    'then' in result &&
    typeof result.then === 'function'
  ) {
    void Promise.resolve(result).catch(console.error);
    throw new PluginError('invalid', `${operation} must be synchronous`);
  }
}

export function invoke(callback: () => unknown, message: string) {
  try {
    void Promise.resolve(callback()).catch(error =>
      console.error(message, error)
    );
  } catch (error) {
    console.error(message, error);
  }
}

export class Lifetime {
  private readonly controller = new AbortController();
  readonly subscriptions: Disposable[] = [];

  get signal() {
    return this.controller.signal;
  }

  get disposed() {
    return this.signal.aborted;
  }

  assertActive() {
    if (this.disposed) {
      throw new PluginError('disposed', 'Plugin disposed');
    }
  }

  add = (cleanup: () => void) => {
    let active = true;
    const subscription = {
      dispose: () => {
        if (!active) {
          return;
        }
        active = false;
        const index = this.subscriptions.indexOf(subscription);
        if (index >= 0) {
          this.subscriptions.splice(index, 1);
        }
        invoke(cleanup, 'Plugin cleanup failed');
      },
    };
    if (this.disposed) {
      subscription.dispose();
    } else {
      this.subscriptions.push(subscription);
    }
    return subscription;
  };

  dispose() {
    if (this.disposed) {
      return;
    }
    this.controller.abort();
    // Plugins can also push their own Disposable objects into subscriptions.
    for (const subscription of this.subscriptions.splice(0).reverse()) {
      invoke(() => subscription.dispose(), 'Plugin cleanup failed');
    }
  }
}

export class Signal<T> {
  private readonly callbacks = new Set<(value: T) => void>();

  subscribe = (callback: (value: T) => void) => {
    this.callbacks.add(callback);
    return () => {
      this.callbacks.delete(callback);
    };
  };

  emit = (value: T) => {
    // A listener registered during delivery starts with the next event.
    const snapshot = Array.from(this.callbacks);
    for (const callback of snapshot) {
      if (this.callbacks.has(callback)) {
        invoke(() => callback(value), 'Plugin event failed');
      }
    }
  };
}

// Settles with the work, or rejects as soon as the signal aborts. The work
// itself may go on, so it must not have effects after an abort.
export async function abortable<T>(
  signal: AbortSignal,
  work: Promise<T>
): Promise<T> {
  let abort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    if (abort) {
      signal.removeEventListener('abort', abort);
    }
  }
}

export async function bounded<T>(
  run: () => Promise<T> | T,
  ms = 10000
): Promise<T> {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const error = new PluginError('timeout', `Plugin timed out after ${ms}ms`);
  try {
    const result = await Promise.race([
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(error), ms);
      }),
      Promise.resolve().then(run),
    ]);
    if (performance.now() - start >= ms) {
      throw error;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
