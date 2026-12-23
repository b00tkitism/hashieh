import { PluginError } from './errors';

// The host's own series come first, so a plugin that measures under many
// names cannot hide how long its commands or listeners take.
const maxSeries = { plugin: 60, host: 64 };
const maxSamples = 128;

class Series {
  count = 0;
  errors = 0;
  totalMs = 0;
  maxMs = 0;
  lastMs = 0;
  blockedMs = 0;
  maxBlockedMs = 0;
  private readonly times: number[] = [];

  add(ms: number, failed: boolean) {
    this.times[this.count++ % maxSamples] = ms;
    this.lastMs = ms;
    this.totalMs += ms;
    this.maxMs = Math.max(this.maxMs, ms);
    if (failed) {
      this.errors++;
    }
  }

  block(ms: number) {
    this.blockedMs += ms;
    this.maxBlockedMs = Math.max(this.maxBlockedMs, ms);
  }

  snapshot(name: string) {
    const { count, errors, totalMs, maxMs, lastMs, blockedMs, maxBlockedMs } =
      this;
    const sorted = [...this.times].sort((a, b) => a - b);
    const percentile = (q: number) =>
      sorted[Math.ceil(sorted.length * q) - 1] ?? 0;
    return {
      name,
      count,
      errors,
      medianMs: percentile(0.5),
      p95Ms: percentile(0.95),
      maxMs,
      lastMs,
      totalMs,
      blockedMs,
      maxBlockedMs,
    };
  }
}

/** Check a name chosen by a plugin before doing anything with it. */
export function checkName(name: unknown) {
  if (typeof name !== 'string' || !/^[\w.:-]{1,160}$/.test(name)) {
    throw new PluginError(
      'invalid',
      'Invalid task or measurement name. Use 1 to 160 letters, digits, "_", ".", ":" or "-".'
    );
  }
  return name;
}

// Retain timings, never arguments, document content, errors or stack traces.
export class Timings {
  private readonly series = new Map<string, Series>();
  private readonly counts = { plugin: 0, host: 0 };

  private get(name: string, owner: 'plugin' | 'host') {
    let series = this.series.get(name);
    if (!series) {
      if (this.counts[owner] >= maxSeries[owner]) {
        return this.overflow();
      }
      this.counts[owner]++;
      series = new Series();
      this.series.set(name, series);
    }
    return series;
  }

  private overflow() {
    const series = this.series.get('other') ?? new Series();
    this.series.set('other', series);
    return series;
  }

  /**
   * Call `fn` and pass on exactly what it returns or throws. A promise is
   * timed until it settles; the time before it was returned also counts as
   * blocking the page.
   */
  run<T>(name: string, fn: () => T, owner: 'plugin' | 'host' = 'host'): T {
    const series = this.get(name, owner);
    const start = performance.now();
    const finish = (failed: boolean) =>
      series.add(performance.now() - start, failed);
    let result: T;
    try {
      result = fn();
    } catch (error) {
      finish(true);
      throw error;
    } finally {
      series.block(performance.now() - start);
    }
    if (result instanceof Promise) {
      result.then(
        () => finish(false),
        () => finish(true)
      );
    } else {
      finish(false);
    }
    return result;
  }

  async measure<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    return this.run(name, fn);
  }

  start(name: string) {
    const series = this.get(name, 'plugin');
    const start = performance.now();
    let running = true;
    return () => {
      if (running) {
        running = false;
        series.add(performance.now() - start, false);
      }
    };
  }

  snapshot() {
    return [...this.series].map(([name, series]) => series.snapshot(name));
  }
}
