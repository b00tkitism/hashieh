import type { Options } from './plugin';

type Marker = {
  /** Such as `load`, `configure`, `activate` or `views:page`. */
  phase: string;
  /** The approved revision, so that an update starts without a record. */
  approval: string;
  at: number;
  /** The page went away while the phase ran. */
  left?: boolean;
  /** The page asked to be loaded again while the plugin's code ran. */
  reloaded?: boolean;
};
type Crash = { phase: string; approval: string; count: number };
type Running = { id: string; marker: Marker; settled: boolean };

/** How the guard sees its page. Tests replace it. */
export type Page = {
  /** Names of the windows whose starts are still going on. */
  others(): Promise<Set<string>>;
  /** Show other windows that this one is alive. Call the result to stop. */
  stay(name: string): Promise<() => void>;
  /** Whether this page load is a repetition of the last one. */
  reloaded: boolean;
  /** The browser tells the page before its own code loads it again. */
  seesReloads: boolean;
  /** WebKit tells it this long after the code that asked for it returned. */
  lateMs: number;
};

/** After as many unfinished starts of one revision, it stays off. */
export const maxCrashes = 2;
/** The host gives up on a phase much earlier, unless the page is frozen. */
const frozenMs = 30_000;
/** A page that is still there by then was not loaded again after all. */
const reloadMs = 5_000;
const lockPrefix = 'affine:plugin-start:';

function browserPage(): Page {
  const locks = globalThis.navigator?.locks;
  const [entry] = performance.getEntriesByType(
    'navigation'
  ) as PerformanceNavigationTiming[];
  return {
    reloaded: entry?.type === 'reload',
    seesReloads: 'navigation' in globalThis,
    lateMs: 200,
    async others() {
      const { held = [] } = (await locks?.query()) ?? {};
      return new Set(
        held.flatMap(({ name }) =>
          name?.startsWith(lockPrefix) ? [name.slice(lockPrefix.length)] : []
        )
      );
    },
    stay(name) {
      return new Promise(resolve => {
        const hold = async () =>
          locks?.request(
            lockPrefix + name,
            () => new Promise<void>(release => resolve(() => release()))
          );
        // Without locks, a start in another window can look like a broken one.
        hold()
          .catch(console.warn)
          .finally(() => resolve(() => {}));
      });
    },
  };
}

function readJSON<T>(storage: Options['storage'], key: string) {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? 'null');
    if (value && typeof value === 'object') {
      return value as T;
    }
  } catch {
    // A damaged record says nothing.
  }
  return;
}

/**
 * Notices plugins that take the app down while they start. No exception
 * reaches the host if a plugin loops forever, uses up the memory or loads the
 * page again. So each phase first leaves a marker in this device's storage and
 * removes it at its end. A marker that is still there at the next start is an
 * unfinished one.
 */
export class BootGuard {
  private readonly window = Math.random().toString(36).slice(2);
  private readonly running = new Set<Running>();
  /** Phases that ended a moment ago and may have asked for a reload. */
  private readonly recent = new Set<Running>();
  private others = new Set<string>();
  private onStack?: Running;
  /** Phases that this page has already been through. */
  private readonly passed = new Set<string>();
  private users = 0;
  private staying?: Promise<() => void>;
  private leaving = false;
  private stopWatching?: () => void;

  constructor(
    private readonly storage: Options['storage'],
    private readonly page = browserPage()
  ) {}

  /** Call before reading crashes(). */
  async open() {
    this.others = await this.page.others().catch(() => new Set<string>());
  }

  /**
   * How often this revision did not finish its start, including the last one.
   * Plugins with a record start one at a time, which shows whose fault it was.
   */
  crashes(id: string, approval: string) {
    const markers = this.markers(id);
    let crash = this.crash(id);
    let counted = false;
    for (const [window, marker] of Object.entries(markers)) {
      // A page that is being replaced can still hold its lock for a moment.
      const alive =
        window === this.window ||
        (!marker.reloaded &&
          this.others.has(window) &&
          Date.now() - marker.at < frozenMs);
      if (alive) {
        continue;
      }
      delete markers[window];
      const { left, phase } = marker;
      const crashed = !left || (this.page.reloaded && !this.page.seesReloads);
      if (crashed && marker.approval === approval && !counted) {
        // Two windows that went down together are one unfinished start.
        counted = true;
        const count = crash?.approval === approval ? crash.count : 0;
        crash = { approval, phase, count: count + 1 };
        this.write(`crashes:${id}`, crash);
      }
      this.write(`boot:${id}`, markers);
    }
    if (crash && crash.approval !== approval) {
      this.forget(id);
      return 0;
    }
    return crash?.count ?? 0;
  }

  isSuspect(id: string) {
    return !!this.crash(id);
  }

  forget(id: string) {
    this.write(`crashes:${id}`);
  }

  /** The host loads the page again itself. No plugin is to blame. */
  leave() {
    this.leaving = true;
    this.hide();
  }

  /** Run one phase of a plugin's start. */
  async run<T>(
    id: string,
    approval: string,
    phase: string,
    run: () => Promise<T>
  ): Promise<T> {
    const release = await this.stay();
    const { lateMs } = this.page;
    const wasSuspect = this.isSuspect(id);
    const running = this.begin(id, approval, phase);
    try {
      return await this.call(running, run);
    } finally {
      if (!wasSuspect) {
        this.remember(running);
      } else if (lateMs) {
        // No other plugin may start before this one is cleared.
        await new Promise(resolve => setTimeout(resolve, lateMs));
      }
      this.end(running);
      release();
    }
  }

  /** For setups that every editor repeats. Only the first one is recorded. */
  runOnce(id: string, approval: string, phase: string, run: () => void) {
    const key = `${id} ${phase}`;
    if (this.passed.has(key)) {
      run();
      return;
    }
    const running = this.begin(id, approval, phase);
    try {
      this.call(running, run);
    } finally {
      this.passed.add(key);
      this.end(running);
    }
  }

  /** Keep the sign of life over several phases. */
  async stay() {
    this.users++;
    this.staying ??= this.page.stay(this.window);
    const stop = await this.staying;
    let active = true;
    return () => {
      if (active) {
        active = false;
        if (--this.users === 0) {
          this.staying = undefined;
          stop();
        }
      }
    };
  }

  private call<T>(running: Running, run: () => T) {
    const outer = this.onStack;
    this.onStack = running;
    try {
      return run();
    } finally {
      this.onStack = outer;
    }
  }

  private begin(id: string, approval: string, phase: string) {
    const marker: Marker = { phase, approval, at: Date.now() };
    const running: Running = { id, marker, settled: false };
    if (!this.leaving) {
      this.running.add(running);
      this.mark(running);
      this.watch();
    }
    return running;
  }

  private remember(running: Running) {
    if (this.leaving || !this.page.lateMs) {
      return;
    }
    this.recent.add(running);
    setTimeout(() => {
      this.recent.delete(running);
      this.rest();
    }, this.page.lateMs);
  }

  private end(running: Running) {
    running.settled = true;
    if (running.marker.reloaded) {
      // The page can go on for a moment after its code asked for a reload.
      return;
    }
    this.running.delete(running);
    this.unmark(running);
    if (this.crash(running.id)?.phase === running.marker.phase) {
      this.forget(running.id);
    }
    this.rest();
  }

  private rest() {
    if (!this.running.size && !this.recent.size) {
      this.stopWatching?.();
      this.stopWatching = undefined;
    }
  }

  // The next phase must not hide that this one asked for a reload.
  private isReloading({ id, marker }: Running) {
    return [...this.running].some(
      other =>
        other.id === id && other.marker !== marker && other.marker.reloaded
    );
  }

  private mark(running: Running) {
    if (this.isReloading(running)) {
      return;
    }
    const { id, marker } = running;
    this.write(`boot:${id}`, { ...this.markers(id), [this.window]: marker });
  }

  private unmark(running: Running) {
    if (this.isReloading(running)) {
      return;
    }
    const { id } = running;
    const markers = this.markers(id);
    delete markers[this.window];
    this.write(`boot:${id}`, markers);
  }

  private markers(id: string) {
    return readJSON<Record<string, Marker>>(this.storage, `boot:${id}`) ?? {};
  }

  private crash(id: string) {
    return readJSON<Crash>(this.storage, `crashes:${id}`);
  }

  private write(key: string, value?: object) {
    try {
      if (value && Object.keys(value).length) {
        this.storage.setItem(key, JSON.stringify(value));
      } else {
        this.storage.removeItem(key);
      }
    } catch (error) {
      // Without storage a crash goes unnoticed, but plugins can start.
      console.warn(error);
    }
  }

  /** The user closed the page or put the app away, where it may be killed. */
  private readonly hide = () => {
    for (const running of this.running) {
      if (running.marker.reloaded) {
        continue;
      }
      if (this.page.seesReloads || this.leaving) {
        this.unmark(running);
      } else {
        this.mark({ ...running, marker: { ...running.marker, left: true } });
      }
    }
  };

  private readonly show = () => {
    for (const running of this.running) {
      this.mark(running);
    }
  };

  private readonly navigated = (event: Event) => {
    const { navigationType, destination, downloadRequest } = event as Event & {
      navigationType: string;
      destination: { sameDocument: boolean };
      downloadRequest?: string | null;
    };
    const { onStack } = this;
    if (
      this.leaving ||
      destination.sameDocument ||
      typeof downloadRequest === 'string'
    ) {
      return;
    }
    // Browsers do not report their own reload button here, only code. After
    // a click, that is more likely a button of the app than a plugin.
    const byCode =
      navigationType === 'reload' && !navigator.userActivation?.isActive;
    const suspects = onStack
      ? [onStack]
      : byCode
        ? [...this.recent, ...this.running].filter(
            running => !running.settled || this.recent.has(running)
          )
        : [];
    // Only the last phase of each plugin, which its next start repeats.
    const last = new Map(suspects.map(running => [running.id, running]));
    for (const running of last.values()) {
      this.running.add(running);
      running.marker.reloaded = true;
      this.mark(running);
      setTimeout(() => {
        // The user chose to stay, or the server answered with a download.
        running.marker.reloaded = undefined;
        if (running.settled) {
          this.end(running);
        }
      }, reloadMs);
    }
  };

  private watch() {
    if (this.stopWatching || typeof document === 'undefined') {
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const changed = () =>
      document.visibilityState === 'hidden' ? this.hide() : this.show();
    document.addEventListener('visibilitychange', changed, { signal });
    globalThis.addEventListener?.('pagehide', this.hide, { signal });
    globalThis.addEventListener?.('pageshow', this.show, { signal });
    const { navigation } = globalThis as { navigation?: EventTarget };
    navigation?.addEventListener('navigate', this.navigated, { signal });
    this.stopWatching = () => controller.abort();
  }
}
