import { PluginError } from './errors';
import type { Lifetime } from './lifetime';

const maxSeries = 64;
const maxSamples = 128;
type Series = { count: number; errors: number; times: number[] };

// Retain timings, never arguments, document content, errors or stack traces.
export class Timings {
  private readonly series = new Map<string, Series>();

  async measure<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    if (!/^[\w.:-]{1,160}$/.test(name)) {
      throw new PluginError('invalid', 'Invalid measurement name');
    }
    if (this.series.size >= maxSeries && !this.series.has(name)) {
      name = 'other';
    }
    const sample: Series = this.series.get(name) ?? {
      count: 0,
      errors: 0,
      times: [],
    };
    this.series.set(name, sample);
    const start = performance.now();
    try {
      return await fn();
    } catch (error) {
      sample.errors++;
      throw error;
    } finally {
      sample.times[sample.count++ % maxSamples] = performance.now() - start;
    }
  }

  snapshot() {
    return [...this.series].map(([name, { count, errors, times }]) => {
      const sorted = [...times].sort((a, b) => a - b);
      const percentile = (q: number) =>
        sorted[Math.ceil(sorted.length * q) - 1] ?? 0;
      return {
        name,
        count,
        errors,
        medianMs: percentile(0.5),
        p95Ms: percentile(0.95),
      };
    });
  }
}

function idle(run: () => void) {
  if (typeof requestIdleCallback === 'function') {
    const token = requestIdleCallback(run, { timeout: 500 });
    return () => cancelIdleCallback(token);
  }
  const token = setTimeout(run, 0);
  return () => clearTimeout(token);
}

export class TaskQueue {
  private running = 0;
  private readonly queue = new Set<() => void>();
  private cancelIdle?: () => void;

  constructor(private readonly timings: Timings) {}

  stats() {
    return { running: this.running, queued: this.queue.size };
  }

  private schedule() {
    if (this.running >= 2 || !this.queue.size || this.cancelIdle) {
      return;
    }
    this.cancelIdle = idle(() => {
      this.cancelIdle = undefined;
      const start = this.queue.values().next().value;
      start?.();
      this.schedule();
    });
  }

  context(lifetime: Lifetime) {
    const run = async <T>(
      name: string,
      fn: (signal: AbortSignal) => T | Promise<T>,
      options?: { signal?: AbortSignal }
    ) => {
      lifetime.assertActive();
      const signal = options?.signal
        ? AbortSignal.any([lifetime.signal, options.signal])
        : lifetime.signal;
      signal.throwIfAborted();
      if (this.queue.size >= 64) {
        throw new PluginError('busy', 'Plugin task queue is full');
      }
      return new Promise<T>((resolve, reject) => {
        const abort = () => {
          this.queue.delete(start);
          if (!this.queue.size) {
            this.cancelIdle?.();
            this.cancelIdle = undefined;
          }
          reject(signal.reason);
        };
        const start = () => {
          this.queue.delete(start);
          this.running++;
          // A cancelled, uncooperative job still occupies its slot until it
          // settles. Never start an unbounded number of overlapping jobs.
          void this.timings
            .measure(`task:${name}`, () => fn(signal))
            .then(resolve, reject)
            .finally(() => {
              signal.removeEventListener('abort', abort);
              this.running--;
              this.schedule();
            });
        };
        signal.addEventListener('abort', abort, { once: true });
        this.queue.add(start);
        this.schedule();
      });
    };
    return { run };
  }
}
