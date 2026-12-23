import { PluginError } from './errors';
import { copy, type Json } from './json';
import { abortable, type Lifetime } from './lifetime';
import { checkTimeout, type TaskControl, type TaskQueue } from './tasks';
import { checkName } from './timings';
import type { WorkspaceBinding } from './workspace';

const minuteMs = 60_000;
/** A lock granted within this time was free, not handed over. */
const handoverMs = 1000;
const longestMinutes = 366 * 24 * 60;

type Every = {
  minutes: number;
  runOnStart?: boolean;
  requiresOnline?: boolean;
  timeoutMs?: number;
};
/** `at` is the end of the last run, or when the schedule was first seen. */
type Saved = { at: number; failures: number; waitMs: number };

type Options = {
  id: string;
  account: () => string;
  binding: WorkspaceBinding;
  lifetime: Lifetime;
  /** Shared by every window of this account on this device. */
  storage: {
    get: (key: string) => Json | undefined;
    set: (key: string, value: Json) => void;
  };
  run: ReturnType<TaskQueue['context']>['run'];
};

const waiting = new Map<string, Promise<unknown>>();

/**
 * Do `work` while nothing else holds `name`: no other window of this browser
 * profile or app, or no other caller in this window without Web Locks, which
 * need HTTPS. The lock is held until the work settles, also after an abort.
 */
function withLock<T>(
  name: string,
  signal: AbortSignal,
  work: () => Promise<T>
): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (locks) {
    return locks.request(name, { signal }, work) as Promise<T>;
  }
  const result = (waiting.get(name) ?? Promise.resolve()).then(() => {
    signal.throwIfAborted();
    return work();
  });
  const done = result
    .catch(() => undefined)
    .then(() => {
      if (waiting.get(name) === done) {
        waiting.delete(name);
      }
    });
  waiting.set(name, done);
  return result;
}

/** Wait, but look again when the device wakes up or reconnects. */
function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const page = globalThis.document;
    const wake = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', wake);
      globalThis.removeEventListener?.('online', wake);
      page?.removeEventListener('visibilitychange', wake);
      resolve();
    };
    // Timers stand still while a computer sleeps. Compare clocks regularly.
    const timer = setTimeout(wake, Math.min(ms, minuteMs));
    signal.addEventListener('abort', wake);
    globalThis.addEventListener?.('online', wake);
    page?.addEventListener('visibilitychange', wake);
  });
}

function saved(value: Json | undefined): Saved | undefined {
  const { at, failures, waitMs } = (value ?? {}) as Partial<Saved>;
  return [at, failures, waitMs].every(Number.isFinite)
    ? (value as Saved)
    : undefined;
}

export function schedules(options: Options) {
  const { id, account, binding, lifetime, storage, run } = options;
  const active = new Set<string>();
  const lockName = (kind: string, workspace: string | null, name: string) =>
    'affine:plugin:' + JSON.stringify([kind, account(), id, workspace, name]);

  function every(
    name: string,
    { minutes, runOnStart, requiresOnline, timeoutMs }: Every,
    fn: (signal: AbortSignal, task: TaskControl) => unknown
  ) {
    lifetime.assertActive();
    checkName(name);
    checkTimeout(timeoutMs);
    if (
      typeof minutes !== 'number' ||
      !(minutes >= 1 && minutes <= longestMinutes)
    ) {
      throw new PluginError('invalid', 'Expected at least one minute');
    }
    if (active.has(name)) {
      throw new PluginError('invalid', `Duplicate schedule ${name}`);
    }
    const intervalMs = minutes * minuteMs;

    /** Retry soon after one failure, then ever more slowly. */
    function backoff(failures: number, error?: unknown) {
      const first = Math.min(intervalMs, 5 * minuteMs);
      const longest = Math.max(intervalMs, 60 * minuteMs);
      const waitMs = Math.min(first * 2 ** (failures - 1), longest);
      // A plugin throws its own copy of PluginError, so look at the field.
      const asked = (error as { retryAfterMs?: unknown } | undefined)
        ?.retryAfterMs;
      return typeof asked === 'number' && Number.isFinite(asked)
        ? Math.max(asked, waitMs)
        : waitMs;
    }

    async function lead(workspace: string, signal: AbortSignal, now: boolean) {
      const key = `${workspace}:${name}`;
      let own: Saved | undefined;
      const save = (value: Saved) => {
        own = value;
        try {
          storage.set(key, copy(value));
        } catch (error) {
          console.warn(`[${id}] Could not save a schedule`, error);
        }
      };
      const read = () => {
        const last = saved(storage.get(key));
        // Without locks another window may have run it. If storage is full,
        // only this window knows about its own runs.
        return own && !(last && last.at > own.at) ? own : last;
      };
      const wait = () => {
        const last = read();
        if (!last) {
          save({ at: Date.now(), failures: 0, waitMs: 0 });
          return intervalMs;
        }
        // The clock can be set back, and an update can change the interval.
        const at = Math.min(last.at, Date.now());
        return at + (last.failures ? last.waitMs : intervalMs) - Date.now();
      };
      while (!signal.aborted) {
        const remaining = now ? 0 : wait();
        const offline =
          requiresOnline &&
          typeof navigator !== 'undefined' &&
          navigator.onLine === false;
        if (remaining > 0 || offline) {
          await pause(offline ? minuteMs : remaining, signal);
          continue;
        }
        now = false;
        const before = read();
        const failures = (before?.failures ?? 0) + 1;
        const failed = (error?: unknown) =>
          save({ at: Date.now(), failures, waitMs: backoff(failures, error) });
        // Until it succeeds, a run counts as failed. If it takes the window
        // down with it, the next window does not repeat it at once.
        failed();
        let finished: Promise<unknown> = Promise.resolve();
        try {
          await run(
            name,
            (signal, task) => {
              const work = (async () => fn(signal, task))();
              finished = work.catch(() => undefined);
              return work;
            },
            { signal, timeoutMs }
          );
          save({ at: Date.now(), failures: 0, waitMs: 0 });
        } catch (error) {
          if (signal.aborted) {
            // Closing the workspace says nothing about the work.
            save(before ?? { at: 0, failures: 0, waitMs: 0 });
            return;
          }
          console.error(`[${id}] Scheduled task ${name} failed`, error);
          failed(error);
        }
        // A run past its time limit may ignore its signal. Never overlap it.
        await abortable(signal, finished).catch(() => undefined);
      }
    }

    const controller = new AbortController();
    const follow = () => {
      const workspace = binding.current?.id;
      if (workspace === undefined) {
        return;
      }
      const signal = AbortSignal.any([binding.session, controller.signal]);
      const asked = Date.now();
      withLock(lockName('schedule', workspace, name), signal, () =>
        lead(workspace, signal, !!runOnStart && Date.now() - asked < handoverMs)
      ).catch(error => {
        if (!signal.aborted) {
          console.error(`[${id}] Schedule ${name} stopped`, error);
        }
      });
    };
    active.add(name);
    const off = binding.opened.subscribe(follow);
    const subscription = lifetime.add(() => {
      active.delete(name);
      off();
      controller.abort();
    }, 'schedule');
    follow();
    return subscription;
  }

  async function exclusive<T>(
    name: string,
    fn: (signal: AbortSignal) => T | Promise<T>,
    options: { signal?: AbortSignal; scope?: 'workspace' | 'account' } = {}
  ): Promise<T> {
    lifetime.assertActive();
    checkName(name);
    const { scope = 'workspace' } = options;
    const signals = [lifetime.signal];
    if (options.signal) {
      signals.push(options.signal);
    }
    let workspace: string | null = null;
    if (scope === 'workspace') {
      workspace = binding.require().id;
      signals.push(binding.session);
    } else if (scope !== 'account') {
      throw new PluginError('invalid', 'Expected workspace or account');
    }
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    return abortable(
      signal,
      withLock(lockName('exclusive', workspace, name), signal, async () =>
        fn(signal)
      )
    );
  }

  return { every, exclusive };
}
