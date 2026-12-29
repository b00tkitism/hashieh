import { PluginError } from './errors';
import { type ErrorLog, logError, markStalled } from './plugin-errors';
import { runtimeCounters } from './runtime-diagnostics-counters';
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

export function invoke(
  callback: () => unknown,
  message: string,
  report = (error: unknown) => logError(message, error)
) {
  try {
    void Promise.resolve(callback()).catch(report);
  } catch (error) {
    report(error);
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
    readonly owner = 'plugin',
    private readonly errors?: ErrorLog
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

  /**
   * Log what the plugin's code threw, with its stack. Stopping it cancels its
   * work, so what fails for that reason afterwards is not an error.
   */
  report(phase: string, error: unknown) {
    if (
      (error instanceof Error && error.name === 'AbortError') ||
      (this.disposed &&
        error instanceof PluginError &&
        error.code === 'disposed')
    ) {
      return;
    }
    if (this.errors) {
      this.errors.report(phase, error);
    } else {
      logError(`[${this.owner}] ${phase} failed`, error);
    }
  }

  /** Tell the author once, in developer mode, how the plugin can do better. */
  advise(message: string) {
    this.errors?.advise(message);
  }

  /**
   * Record how long the plugin's callback takes under the given name, and what
   * it throws. The caller still gets the error.
   */
  timed<Args extends unknown[], Result>(
    name: string,
    fn: (...args: Args) => Result
  ): (...args: Args) => Result {
    const { timings } = this;
    const event = name.startsWith('event:');
    return (...args) => {
      const delivery = event ? runtimeCounters(this) : undefined;
      const report = (error: unknown) => {
        if (
          delivery &&
          !this.disposed &&
          !(error instanceof Error && error.name === 'AbortError')
        ) {
          delivery.dropped++;
        }
        this.report(name, error);
      };
      let result: Result;
      try {
        result = timings ? timings.run(name, () => fn(...args)) : fn(...args);
      } catch (error) {
        report(error);
        throw error;
      }
      if (result instanceof Promise) {
        result.catch(report);
      }
      return result;
    };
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
        invoke(cleanup, 'Plugin cleanup failed', this.failedCleanup);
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

  private readonly failedCleanup = (error: unknown) =>
    this.report('cleanup', error);

  dispose() {
    if (this.disposed) {
      return;
    }
    this.controller.abort();
    // Plugins can also push their own Disposable objects into subscriptions.
    for (const subscription of this.subscriptions.splice(0).reverse()) {
      invoke(
        () => subscription.dispose(),
        'Plugin cleanup failed',
        this.failedCleanup
      );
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

/**
 * Reading unloaded app tables installs worker subscriptions. Cancel them on
 * timeout as well as on disposal, even when the source never produces data.
 */
export async function awaitTables(
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<void>
) {
  const pending = new AbortController();
  const combined = AbortSignal.any([signal, pending.signal]);
  try {
    combined.throwIfAborted();
    await bounded(() => abortable(combined, load(combined)));
  } finally {
    pending.abort();
  }
}

export async function bounded<T>(
  run: () => Promise<T> | T,
  ms = 10000
): Promise<T> {
  const start = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const error = new PluginError('timeout', `Plugin timed out after ${ms}ms`);
  markStalled(error);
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
