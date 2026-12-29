import { PluginError } from './errors';
import { copy, type Json } from './json';
import { abortable, type Lifetime, Signal } from './lifetime';
import { requireWorkspaceData } from './read-permission';
import { runtimeCounters } from './runtime-diagnostics-counters';
import { checkTimeout, type TaskControl, type TaskQueue } from './tasks';
import { checkName } from './timings';
import type { WorkspaceBinding } from './workspace';

/** After so many runs that took the page down, it waits its turn again. */
const maxCrashes = 2;
const minuteMs = 60_000;
const longestMinutes = 366 * 24 * 60;
/** Safari on iOS ends requests this long before it says that the page goes. */
const suddenMs = 10_000;
/** A page that is still there by then stays. The new one can load slowly. */
const leavingMs = minuteMs;

type Every = {
  minutes: number;
  runOnStart?: boolean;
  requiresOnline?: boolean;
  timeoutMs?: number;
};
/** `at` is the end of the last run, or when the schedule was first seen. */
type Saved = {
  at: number;
  failures: number;
  /** Until a retry. 0 stands for the normal interval. */
  waitMs: number;
  /** A run has started. If it is not going on, its page is gone. */
  unfinished?: true;
  /** Runs in a row whose page ended or froze without any notice. */
  crashes?: number;
};

type Options = {
  id: string;
  account: () => string;
  binding: WorkspaceBinding;
  lifetime: Lifetime;
  /** Shared by every window of this account on this device. */
  storage: (account: string) => {
    get: (key: string) => Json | undefined;
    set: (key: string, value: Json) => void;
  };
  run: ReturnType<TaskQueue['context']>['runScheduled'];
};

const waiting = new Map<string, Promise<unknown>>();

// Web Locks need HTTPS.
const webLocks = () =>
  typeof navigator === 'undefined' ? undefined : navigator.locks;

/** Do `work` after everything this window started earlier under `name`. */
function inTurn<T>(
  name: string,
  signal: AbortSignal,
  work: () => Promise<T>
): Promise<T> {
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

/**
 * Do `work` while nothing else holds `name`: no other window of this browser
 * profile or app, or no other caller in this window without Web Locks. The
 * lock is held until the work settles, also after an abort.
 */
function withLock<T>(
  name: string,
  signal: AbortSignal,
  work: () => Promise<T>
): Promise<T> {
  const locks = webLocks();
  return locks
    ? (locks.request(name, { signal }, work) as Promise<T>)
    : inTurn(name, signal, work);
}

/**
 * The same, and tell `work` whether it got the lock from another window. What
 * this window held before, such as for a closed workspace, does not count.
 */
function takeOver(
  name: string,
  signal: AbortSignal,
  work: (fromOther: boolean) => Promise<void>
) {
  return inTurn(name, signal, async () => {
    const locks = webLocks();
    if (!locks) {
      return work(false);
    }
    const free = await locks.request(
      name,
      { ifAvailable: true },
      async lock => {
        if (lock) {
          await work(false);
        }
        return !!lock;
      }
    );
    if (!free) {
      await locks.request(name, { signal }, () => work(true));
    }
  });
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

/**
 * Whether this page is about to go. It then ends its requests with an error,
 * while its code still runs. Chromium does so after `pagehide`, WebKit between
 * `beforeunload` and `pagehide`, and Safari on iOS has no `beforeunload`.
 */
function watchPage() {
  const controller = new AbortController();
  const { signal } = controller;
  const page = globalThis.document;
  const changed = new Signal<void>();
  let announced = false;
  let gone = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const set = (next: { announced: boolean; gone: boolean }) => {
    clearTimeout(timer);
    ({ announced, gone } = next);
    changed.emit();
  };
  const stays = () => set({ announced: false, gone: false });
  const listen = (type: string, listener: () => void) =>
    globalThis.addEventListener?.(type, listener, { signal });
  listen('beforeunload', () => {
    set({ announced: true, gone });
    // The user can decide to stay, or it was a download.
    timer = setTimeout(stays, leavingMs);
  });
  listen('pagehide', () => set({ announced, gone: true }));
  listen('pageshow', stays);
  page?.addEventListener('visibilitychange', () => changed.emit(), { signal });

  /** Wait for a change, but not longer than `ms`. */
  const next = (ms: number, stop: AbortSignal) =>
    new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        stop.removeEventListener('abort', done);
        off();
        resolve();
      };
      const timer = setTimeout(done, ms);
      const off = changed.subscribe(done);
      stop.addEventListener('abort', done);
    });

  return {
    changed,
    /** If it ends now, that is not the fault of what it was doing. */
    mayEnd: () => announced || gone || page?.visibilityState === 'hidden',
    /**
     * Call at once after an error. False if the page was going at that time.
     * If it really goes, this never resolves, because its code stops.
     */
    async stayed(stop: AbortSignal) {
      if (announced || gone) {
        while ((announced || gone) && !stop.aborted) {
          await next(leavingMs, stop);
        }
        return !announced && !gone;
      }
      const end = Date.now() + suddenMs;
      // Whatever failed before the announcement did so for another reason.
      while (!announced && Date.now() < end && !stop.aborted) {
        await next(end - Date.now(), stop);
      }
      return true;
    },
    stop() {
      clearTimeout(timer);
      controller.abort();
    },
  };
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
  const lockName = (
    kind: string,
    account: string,
    workspace: string | null,
    name: string
  ) => 'affine:plugin:' + JSON.stringify([kind, account, id, workspace, name]);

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

    /** How long the error asks to wait. */
    function askedMs(error: unknown) {
      // A plugin throws its own copy of PluginError, so look at the field.
      const ms = (error as { retryAfterMs?: unknown } | null | undefined)
        ?.retryAfterMs;
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : undefined;
    }

    const first = Math.min(intervalMs, 5 * minuteMs);

    /** Retry soon after one failure, then ever more slowly. */
    function failed(failures: number, error: unknown): Saved {
      const longest = Math.max(intervalMs, 60 * minuteMs);
      const waitMs = Math.max(
        Math.min(first * 2 ** (failures - 1), longest),
        askedMs(error) ?? 0
      );
      return { at: Date.now(), failures, waitMs };
    }

    async function lead(
      workspace: string,
      { get, set }: ReturnType<Options['storage']>,
      signal: AbortSignal,
      now: boolean
    ) {
      const key = `${workspace}:${name}`;
      let own: Saved | undefined;
      let stored: Saved | undefined;
      const store = (value: Saved) => {
        stored = value;
        try {
          set(key, copy(value));
        } catch (error) {
          console.warn(`[${id}] Could not save a schedule`, error);
        }
      };
      const save = (value: Saved) => {
        own = value;
        store(value);
      };
      /** After an abort, the plugin's data can have been deleted. */
      const isOurs = () => JSON.stringify(get(key)) === JSON.stringify(stored);
      const read = () => {
        const last = saved(get(key));
        // Without locks another window may have run it. If storage is full,
        // only this window knows about its own runs.
        const newer = own && last && last.at > own.at && last.at <= Date.now();
        return own && !newer ? own : last;
      };
      const wait = () => {
        const time = Date.now();
        let last = read();
        if (!last || last.at > time) {
          // First seen, or the clock was set back. Save the new start, or the
          // schedule would wait until the clock passes the old one.
          last = { failures: 0, waitMs: 0, ...last, at: time };
          save(last);
        }
        // An update can change the interval, so it is not saved.
        return last.at + (last.waitMs || intervalMs) - time;
      };
      while (!signal.aborted) {
        const last = read();
        const crashes = last?.crashes ?? 0;
        // Starting again is no reason to repeat a failure sooner. A run that
        // was cut off, for example by reloading the page, did not fail. But
        // one that takes the page down must leave time to switch it off.
        const refused =
          !!last?.waitMs && (!last.unfinished || crashes >= maxCrashes);
        const remaining = now && !refused ? 0 : wait();
        const offline =
          requiresOnline &&
          typeof navigator !== 'undefined' &&
          navigator.onLine === false;
        if (remaining > 0 || offline) {
          const counts = refused ? runtimeCounters(lifetime) : undefined;
          if (counts) counts.waiting++;
          try {
            await pause(offline ? minuteMs : remaining, signal);
          } finally {
            if (counts) counts.waiting--;
          }
          continue;
        }
        now = false;
        const page = watchPage();
        try {
          const result = await attempt(
            page,
            last?.failures ?? 0,
            crashes,
            refused
          );
          if (!result || (signal.aborted && !isOurs())) {
            return;
          }
          save(result);
        } finally {
          page.stop();
        }
      }

      /** Run once. Without a result, what is stored stays as it is. */
      async function attempt(
        page: ReturnType<typeof watchPage>,
        failures: number,
        crashes: number,
        retry: boolean
      ): Promise<Saved | undefined> {
        const started = Date.now();
        // What the next window finds if this one ends during the run. It does
        // not repeat it at once, unless the plugin asks for that.
        const unfinished = (): Saved => ({
          at: started,
          failures,
          waitMs: first,
          unfinished: true,
          crashes: crashes + (page.mayEnd() ? 0 : 1),
        });
        save(unfinished());
        page.changed.subscribe(() => {
          if (stored?.unfinished && isOurs()) {
            store(unfinished());
          }
        });
        let work: Promise<unknown> | undefined;
        let failure: unknown;
        let interrupted = false;
        // Only a time limit or an answer cannot come from a page that goes.
        const isCertain = (error: unknown) =>
          askedMs(error) !== undefined ||
          (error instanceof PluginError && error.code === 'timeout');
        try {
          await run(
            name,
            (signal, task) => {
              const counts = retry ? runtimeCounters(lifetime) : undefined;
              if (counts) counts.retries++;
              return (work = (async () => fn(signal, task))());
            },
            { signal, timeoutMs }
          );
        } catch (error) {
          failure = error;
          interrupted = signal.aborted;
          if (!interrupted) {
            lifetime.report(`schedule:${name}`, error);
            const result = failed(failures + 1, error);
            if (!isCertain(error)) {
              own = result;
              return (await page.stayed(signal)) ? result : undefined;
            }
            // The work may go on past its time limit, until the window closes.
            save(result);
          }
        }
        // The work may go on after its time limit or an abort. Keep the lock
        // until it stops, so that no run overlaps it or repeats what it did.
        try {
          await (work ?? Promise.reject(failure));
          if (failure && !interrupted) {
            throw failure;
          }
          return { at: Date.now(), failures: 0, waitMs: 0 };
        } catch (error) {
          // Closing the workspace says nothing about the work: it is due.
          return interrupted && askedMs(error) === undefined
            ? { at: 0, failures, waitMs: 0 }
            : failed(failures + 1, error);
        }
      }
    }

    const controller = new AbortController();
    const follow = () => {
      const workspace = binding.current?.id;
      if (
        workspace === undefined ||
        binding.workspace?.openOptions?.isSharedMode
      ) {
        return;
      }
      const signal = AbortSignal.any([binding.session, controller.signal]);
      // The next workspace can belong to another account. A run that is still
      // going on then keeps its lock and its state with this one.
      const owner = account();
      takeOver(
        lockName('schedule', owner, workspace, name),
        signal,
        fromOther =>
          lead(workspace, storage(owner), signal, !!runOnStart && !fromOther)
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
      workspace = requireWorkspaceData(binding).id;
      signals.push(binding.session);
    } else if (scope !== 'account') {
      throw new PluginError('invalid', 'Expected workspace or account');
    }
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    return abortable(
      signal,
      withLock(
        lockName('exclusive', account(), workspace, name),
        signal,
        async () => fn(signal)
      )
    );
  }

  return { every, exclusive };
}
