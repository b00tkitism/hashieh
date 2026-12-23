import { PluginError } from './errors';
import type { Lifetime } from './lifetime';
import { checkName, type Timings } from './timings';

const maxRunning = { background: 2, user: 3 };
const maxQueued = 64;
const maxStalled = 8;
/** Long enough to get work done, short enough to keep typing smooth. */
const sliceMs = 8;
const longestTimeout = 2 ** 31 - 1;

type Priority = keyof typeof maxRunning;
export type TaskOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  priority?: Priority;
};
type State = 'queued' | 'running' | 'stalled';
type Job = {
  name: string;
  priority: Priority;
  state: State;
  /** A scheduled run needs no slot. It can wait for tasks that do. */
  scheduled: boolean;
  done?: number;
  total?: number;
  start: () => void;
};

/** Cancelled jobs that are still running, over every plugin in this window. */
export type StalledJobs = { total: number };

function idle(run: () => void) {
  if (typeof requestIdleCallback === 'function') {
    const token = requestIdleCallback(run, { timeout: 500 });
    return () => cancelIdleCallback(token);
  }
  return soon(run);
}

function soon(run: () => void) {
  const token = setTimeout(run, 0);
  return () => clearTimeout(token);
}

// Browsers delay repeated timers, by a second or more in a hidden tab.
// Messages are not delayed, and input that is waiting still goes first.
function nextTask() {
  return new Promise<void>(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(undefined);
  });
}

function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function checkTimeout(timeoutMs?: number) {
  if (
    timeoutMs !== undefined &&
    (!amount(timeoutMs) || timeoutMs === 0 || timeoutMs > longestTimeout)
  ) {
    throw new PluginError('invalid', 'Invalid timeoutMs');
  }
}

/** Abort with the documented error. Call the result once the work is over. */
export function abortAfter(controller: AbortController, timeoutMs?: number) {
  if (timeoutMs === undefined) {
    return () => {};
  }
  const timer = setTimeout(
    () =>
      controller.abort(
        new PluginError('timeout', `Stopped after ${timeoutMs}ms`)
      ),
    timeoutMs
  );
  return () => clearTimeout(timer);
}

export class TaskQueue {
  // Includes jobs of earlier activations that ignored the end of their plugin.
  private readonly jobs = new Set<Job>();

  constructor(
    private readonly timings: Timings,
    private readonly stalled: StalledJobs
  ) {}

  stats() {
    const counts = { running: 0, queued: 0, stalled: 0 };
    const tasks = [...this.jobs].map(({ name, state, done, total }) => {
      counts[state]++;
      return { name, state, done, total };
    });
    return { ...counts, tasks };
  }

  /** Each activation has its own slots, so stuck jobs cannot outlive it. */
  context(lifetime: Lifetime) {
    const jobs = new Set<Job>();
    let pending: { priority: Priority; cancel: () => void } | undefined;
    let warned = false;

    const tasks = (state: State) =>
      [...jobs].filter(job => job.state === state && !job.scheduled);
    const next = () => {
      const held = tasks('running').length + tasks('stalled').length;
      const ready = [...jobs].filter(
        job =>
          job.state === 'queued' &&
          (job.scheduled || held < maxRunning[job.priority])
      );
      return ready.find(job => job.priority === 'user') ?? ready[0];
    };
    const schedule = () => {
      const priority = next()?.priority;
      if (!priority || pending?.priority === priority) {
        return;
      }
      pending?.cancel();
      const run = () => {
        pending = undefined;
        next()?.start();
        schedule();
      };
      pending = {
        priority,
        cancel: priority === 'user' ? soon(run) : idle(run),
      };
    };
    const warnIfStuck = () => {
      const stuck = tasks('stalled');
      if (!warned && stuck.length >= maxRunning.background) {
        warned = true;
        console.warn(
          `[${lifetime.owner}] tasks are waiting for cancelled jobs that have not stopped: ${stuck.map(job => job.name).join(', ')}`
        );
      }
    };

    const add = async <T>(
      name: string,
      fn: (signal: AbortSignal, task: TaskControl) => T | Promise<T>,
      options: TaskOptions = {},
      scheduled = false
    ) => {
      lifetime.assertActive();
      checkName(name);
      checkTimeout(options.timeoutMs);
      const { priority = 'background', timeoutMs } = options;
      if (!Object.hasOwn(maxRunning, priority)) {
        throw new PluginError('invalid', 'Expected user or background');
      }
      const controller = new AbortController();
      const signals = [lifetime.signal, controller.signal];
      if (options.signal) {
        signals.push(options.signal);
      }
      const signal = AbortSignal.any(signals);
      signal.throwIfAborted();
      if (!scheduled && tasks('queued').length >= maxQueued) {
        throw new PluginError('busy', 'Plugin task queue is full');
      }
      if (
        this.stalled.total >= maxStalled &&
        [...this.jobs].some(job => !jobs.has(job))
      ) {
        throw new PluginError(
          'busy',
          'Jobs from before this plugin was restarted never stopped. Reload the app.'
        );
      }
      return new Promise<T>((resolve, reject) => {
        const abort = () => {
          if (job.state === 'queued') {
            remove();
          } else {
            job.state = 'stalled';
            this.stalled.total++;
          }
          reject(signal.reason);
        };
        const remove = () => {
          signal.removeEventListener('abort', abort);
          if (job.state === 'stalled') {
            this.stalled.total--;
          }
          jobs.delete(job);
          this.jobs.delete(job);
          schedule();
        };
        const start = () => {
          job.state = 'running';
          const stopTimer = abortAfter(controller, timeoutMs);
          const task = taskControl(signal, (done, total) =>
            Object.assign(job, { done, total })
          );
          // A cancelled, uncooperative job still occupies its slot until it
          // settles. Never start an unbounded number of overlapping jobs.
          void this.timings
            .run(`task:${name}`, async () => fn(signal, task), 'plugin')
            .then(resolve, error => {
              if (!signal.aborted) {
                lifetime.report(`task:${name}`, error);
              }
              reject(error);
            })
            .finally(() => {
              stopTimer();
              remove();
            });
        };
        const job: Job = { name, priority, state: 'queued', scheduled, start };
        signal.addEventListener('abort', abort, { once: true });
        jobs.add(job);
        this.jobs.add(job);
        schedule();
        warnIfStuck();
      });
    };
    return {
      run: <T>(
        name: string,
        fn: (signal: AbortSignal, task: TaskControl) => T | Promise<T>,
        options?: TaskOptions
      ) => add(name, fn, options),
      runScheduled: <T>(
        name: string,
        fn: (signal: AbortSignal, task: TaskControl) => T | Promise<T>,
        options: TaskOptions
      ) => add(name, fn, options, true),
    };
  }
}

export type TaskControl = ReturnType<typeof taskControl>;

function taskControl(
  signal: AbortSignal,
  report: (done: number, total?: number) => void
) {
  let resumed = performance.now();
  return {
    shouldYield: () => signal.aborted || performance.now() - resumed >= sliceMs,
    async yield() {
      signal.throwIfAborted();
      await nextTask();
      signal.throwIfAborted();
      resumed = performance.now();
    },
    progress(done: number, total?: number) {
      if (!amount(done) || (total !== undefined && !amount(total))) {
        throw new PluginError('invalid', 'Expected progress as numbers');
      }
      report(done, total);
    },
  };
}
