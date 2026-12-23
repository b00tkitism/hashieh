import { PluginError } from './errors';
import type { Timings } from './timings';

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

// Far above what a working plugin holds at once.
const manyRegistrations = 500;

/**
 * Everything a plugin holds until it stops. Name each registration after what
 * the author would release: `panel`, or `event:docs.active` for a listener.
 * Start the name with `host:` if the plugin cannot release it.
 */
export class Lifetime {
  private readonly controller = new AbortController();
  readonly subscriptions: Disposable[] = [];
  private readonly kinds = new WeakMap<Disposable, string>();
  private warnAt = manyRegistrations;

  constructor(
    private readonly timings?: Timings,
    readonly owner = 'plugin'
  ) {}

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

  /** Record how long the plugin's callback takes under the given name. */
  timed<Args extends unknown[], Result>(
    name: string,
    fn: (...args: Args) => Result
  ): (...args: Args) => Result {
    const { timings } = this;
    return timings ? (...args) => timings.run(name, () => fn(...args)) : fn;
  }

  /** How many registrations of each kind are held now. */
  resources() {
    const counts: Record<string, number> = {};
    for (const subscription of this.subscriptions) {
      const kind = this.kinds.get(subscription) ?? 'subscriptions';
      counts[kind] = (counts[kind] ?? 0) + 1;
    }
    return counts;
  }

  add = (cleanup: () => void, kind = 'other') => {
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
      this.kinds.set(subscription, kind);
      if (this.subscriptions.push(subscription) >= this.warnAt) {
        this.warnAt *= 2;
        console.warn(
          `[${this.owner}] holds ${this.subscriptions.length} registrations. Dispose those that are no longer needed.`,
          this.resources()
        );
      }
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
      (async () => run())(),
    ]);
    if (performance.now() - start >= ms) {
      throw error;
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
