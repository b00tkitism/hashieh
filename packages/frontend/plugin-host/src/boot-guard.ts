import type { Options } from './plugin';

type Marker = {
  /** Such as `load`, `configure`, `activate` or `views:page`. */
  phase: string;
  /** The approved revision, so that an update starts without a record. */
  approval: string;
  at: number;
  /** Its code is running right now, so nothing else can be at fault. */
  onStack?: boolean;
  /** The phase ended a while ago. Only something it left behind still runs. */
  late?: boolean;
  /** When the page went away. Only browsers that announce no reloads. */
  left?: number;
  /** Code asked to load the app again. */
  reloaded?: boolean;
};
/** What one window is doing, by plugin. */
type Markers = Record<string, Marker>;
type Crash = {
  phase: string;
  approval: string;
  late: boolean;
  /** Unfinished starts that only this plugin can have caused, and the first. */
  count: number;
  /** All unfinished starts that it was part of. */
  tries: number;
  /** The windows of those starts. Several windows can find the same marker. */
  windows: string[];
};
type Destination = { url: string; sameDocument: boolean };
type Running = { id: string; marker: Marker; cleared?: boolean };

/** How the guard sees its page. Tests replace it. */
export type Page = {
  /** The name of this page load. */
  window: string;
  /** The page load that this one replaced in the same tab, if known. */
  previous?: string;
  /** When the browser began to load this page. */
  startedAt: number;
  /** Names of the windows whose starts are still going on. */
  others(): Promise<Set<string>>;
  /** Show other windows that this one is alive. Call the result to stop. */
  stay(name: string): Promise<() => void>;
  /** The browser tells the page before its own code loads it again. */
  seesReloads: boolean;
  /**
   * Until then, a failure is taken for one of the phase itself. WebKit reports
   * a reload this late, and other windows see a change of the storage.
   */
  lateMs: number;
  /** How long after a phase its plugin can be at fault for a failure. */
  settleMs: number;
};

/** After as many unfinished starts of one revision, it stays off. */
export const maxCrashes = 2;
/** It also stays off if it never could be told from others that long. */
const maxTries = 4;
/** The host gives up on a phase much earlier, unless the page is frozen. */
const frozenMs = 30_000;
/** A page that is still there by then was not loaded again after all. */
const reloadMs = 5_000;
const lockPrefix = 'affine:plugin-start:';
const markerPrefix = 'starting:';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The app waits for these phases before it shows anything. */
const isEarly = (phase: string) => phase === 'load' || phase === 'configure';

function previousWindow(window: string) {
  try {
    const key = 'affine:plugin-window';
    const previous = sessionStorage.getItem(key) ?? undefined;
    sessionStorage.setItem(key, window);
    return previous;
  } catch {
    return;
  }
}

function browserPage(): Page {
  const locks = globalThis.navigator?.locks;
  const window = Math.random().toString(36).slice(2);
  return {
    window,
    previous: previousWindow(window),
    startedAt: performance.timeOrigin,
    seesReloads: 'navigation' in globalThis,
    lateMs: 300,
    settleMs: 10_000,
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

/** Whether a navigation loads a page here, instead of only calling an app. */
function replacesPage({ url, sameDocument }: Destination) {
  const { protocol } = new URL(url);
  return (
    !sameDocument &&
    (protocol === location.protocol || /^https?:$/.test(protocol))
  );
}

/**
 * The app itself goes to other pages without a click only while signing in.
 * It never does so from a workspace, nor opens the same page again.
 */
function isUnexpected({ url }: Destination) {
  const { origin, pathname } = new URL(url);
  return (
    location.pathname.startsWith('/workspace/') ||
    (origin === location.origin && pathname === location.pathname)
  );
}

/**
 * Notices plugins that take the app down while they start. No exception
 * reaches the host if a plugin loops forever, uses up the memory or loads the
 * page again. So the plugin has a marker in this device's storage during each
 * phase and for some time after it, because a phase can leave timers behind.
 * A marker of a window that is gone belongs to an unfinished start.
 *
 * Each window writes only its own record. Browser processes see each other's
 * changes late, so a shared one would bring back markers that are gone.
 */
export class BootGuard {
  /** Phases of this page, and those that ended less than settleMs ago. */
  private readonly running = new Set<Running>();
  private readonly checks = new Set<() => void>();
  private onStack?: Running;
  /** Phases that this page has already been through. */
  private readonly passed = new Set<string>();
  private users = 0;
  private staying?: Promise<() => void>;
  private leaving = false;
  /** When the user closed the page or put the app away. */
  private away?: number;
  private stopWatching?: () => void;

  constructor(
    private readonly storage: Options['storage'],
    private readonly page = browserPage()
  ) {}

  /** Count the unfinished starts. Call before reading crashes(). */
  async open() {
    const first = await this.ended();
    if (!first.size) {
      return;
    }
    // Look again, because some may only have ended their start just now.
    await wait(this.page.lateMs);
    const ended = [...(await this.ended())].filter(([name]) => first.has(name));
    this.count(ended);
    for (const [name] of ended) {
      this.write(markerPrefix + name);
    }
  }

  /** How often this revision did not finish its start. */
  crashes(id: string, approval: string) {
    const crash = this.crash(id);
    if (!crash) {
      return 0;
    }
    if (crash.approval !== approval) {
      this.forget(id);
      return 0;
    }
    return crash.tries >= maxTries ? maxCrashes : crash.count;
  }

  /** Suspects start one at a time, which shows whose fault it was. */
  isSuspect(id: string) {
    return !!this.crash(id);
  }

  forget(id: string) {
    this.write(`crashes:${id}`);
  }

  /** The host loads the page again itself. No plugin is to blame. */
  leave() {
    this.leaving = true;
    this.save();
    setTimeout(() => {
      this.leaving = false;
      this.save();
    }, reloadMs);
  }

  /** Wait until nothing that another plugin started can still fail. */
  quiet(id: string) {
    return this.until(({ id: other }) => other === id);
  }

  /**
   * Keep suspects apart before the app is shown, where each wait delays it.
   * The full time is only needed for one that fails long after its phase.
   */
  async separate(id: string) {
    const crash = this.crash(id);
    if (!crash) {
      return;
    }
    if (isEarly(crash.phase) && crash.tries > 1) {
      await this.quiet(id);
    } else {
      await this.until(
        ({ id: other, marker }) => other === id || !!marker.late
      );
    }
  }

  /** Run one phase of a plugin's start. */
  async run<T>(
    id: string,
    approval: string,
    phase: string,
    run: () => Promise<T>
  ): Promise<T> {
    const release = await this.stay();
    const running = this.begin(id, approval, phase);
    try {
      return await this.call(running, run);
    } finally {
      setTimeout(() => {
        running.marker.late = true;
        this.save();
      }, this.page.lateMs);
      setTimeout(() => {
        this.clear(running);
        release();
      }, this.page.settleMs);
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
      this.clear(running);
    }
  }

  /** Keep the sign of life over several phases. */
  async stay() {
    this.users++;
    this.staying ??= this.page.stay(this.page.window);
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

  /** The records of windows that are gone, or frozen. */
  private async ended() {
    const asked = Date.now();
    const { page, storage } = this;
    const others = await page.others().catch(() => new Set<string>());
    const result = new Map<string, Markers>();
    for (const key of storage.keys?.() ?? []) {
      const name = key.startsWith(markerPrefix)
        ? key.slice(markerPrefix.length)
        : page.window;
      const markers = readJSON<Markers>(storage, key);
      if (name === page.window || !markers) {
        continue;
      }
      const goesOn = Object.values(markers).every(
        marker =>
          // A page that is being replaced can hold its lock for a moment.
          !marker.reloaded &&
          !this.wasReplaced(name, marker) &&
          (marker.at >= asked ||
            (others.has(name) && asked - marker.at < frozenMs))
      );
      if (!goesOn) {
        result.set(name, markers);
      }
    }
    return result;
  }

  /** This page followed that one at once, as after a reload. */
  private wasReplaced(name: string, { left }: Marker) {
    const { previous, startedAt } = this.page;
    return left !== undefined && name === previous && left > startedAt - 1000;
  }

  private count(ended: [string, Markers][]) {
    const windows = ended.map(([name]) => name);
    // Windows that went down together are one unfinished start.
    const blamed = new Map<string, { marker: Marker; certain: boolean }>();
    for (const [name, markers] of ended) {
      const all = Object.entries(markers).filter(
        ([, marker]) =>
          marker.left === undefined || this.wasReplaced(name, marker)
      );
      const onStack = all.filter(([, marker]) => marker.onStack);
      const reloaded = all.filter(([, marker]) => marker.reloaded);
      const suspects = [onStack, reloaded, all].find(list => list.length) ?? [];
      const inTime = suspects.filter(([, marker]) => !marker.late);
      for (const [id, marker] of suspects) {
        const { late, left } = marker;
        // The user can have reloaded the page as well, after it was ready.
        const alone = suspects.length === 1 && !(late && left !== undefined);
        // A plugin that fails at once does so again. For others that had only
        // just started, it is a coincidence.
        const again =
          !late && inTime.length === 1 && this.crash(id)?.late === false;
        const certain = alone || again || !!blamed.get(id)?.certain;
        blamed.set(id, { marker, certain });
      }
    }
    for (const [id, { marker, certain }] of blamed) {
      const { phase, approval, late = false } = marker;
      const last = this.crash(id);
      const known = last?.approval === approval ? last : undefined;
      if (known?.windows.some(name => windows.includes(name))) {
        // Another window that started at the same time has counted it.
        continue;
      }
      const crash: Crash = {
        phase,
        approval,
        late,
        count: known ? known.count + Number(certain) : 1,
        tries: (known?.tries ?? 0) + 1,
        windows: [...(known?.windows ?? []), ...windows],
      };
      this.write(`crashes:${id}`, crash);
    }
  }

  private until(isHarmless: (running: Running) => boolean) {
    return new Promise<void>(resolve => {
      const check = () => {
        if ([...this.running].every(isHarmless)) {
          this.checks.delete(check);
          resolve();
        }
      };
      this.checks.add(check);
      check();
    });
  }

  private call<T>(running: Running, run: () => T) {
    const outer = this.onStack;
    this.onStack = running;
    this.save();
    try {
      return run();
    } finally {
      this.onStack = outer;
      this.save();
    }
  }

  private begin(id: string, approval: string, phase: string) {
    const running: Running = {
      id,
      marker: { phase, approval, at: Date.now() },
    };
    this.running.add(running);
    this.watch();
    return running;
  }

  /** Nothing went wrong during the phase, nor for some time after it. */
  private clear(running: Running) {
    const { id, marker } = running;
    running.cleared = true;
    if (marker.reloaded) {
      // The page can go on for a moment after its code asked for a reload.
      return;
    }
    this.running.delete(running);
    if (this.crash(id)?.phase === marker.phase) {
      this.forget(id);
    }
    this.save();
    if (!this.running.size) {
      this.stopWatching?.();
      this.stopWatching = undefined;
    }
  }

  /** Write down what would be to blame if this page ended now. */
  private save() {
    const { away, leaving, onStack, page } = this;
    const markers: Markers = {};
    for (const running of this.running) {
      const { id } = running;
      const marker = { ...running.marker };
      if (!marker.reloaded && (away || leaving)) {
        if (page.seesReloads || leaving) {
          continue;
        }
        marker.left = away;
      }
      if (running === onStack) {
        marker.onStack = true;
      }
      // The last phase counts, unless an earlier one asked for a reload.
      if (!markers[id]?.reloaded || marker.reloaded) {
        markers[id] = marker;
      }
    }
    this.write(markerPrefix + page.window, markers);
    for (const check of this.checks) {
      check();
    }
  }

  private crash(id: string) {
    const crash = readJSON<Crash>(this.storage, `crashes:${id}`);
    return crash && Array.isArray(crash.windows) ? crash : undefined;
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

  // The system can end an app that was put away, and freeze it before that.
  private readonly hide = () => {
    this.away = Date.now();
    this.save();
  };

  private readonly show = () => {
    this.away = undefined;
    this.save();
  };

  private readonly navigated = (event: Event) => {
    const { destination, downloadRequest } = event as Event & {
      destination: Destination;
      downloadRequest?: string | null;
    };
    const { onStack } = this;
    if (
      this.leaving ||
      typeof downloadRequest === 'string' ||
      !replacesPage(destination)
    ) {
      return;
    }
    // Browsers do not report their own reload button here, only code. After
    // a click, that is more likely a button of the app than a plugin.
    const byCode =
      !navigator.userActivation?.isActive && isUnexpected(destination);
    const suspects = onStack ? [onStack] : byCode ? [...this.running] : [];
    // Only the last phase of each plugin, which its next start repeats.
    const last = new Map(suspects.map(running => [running.id, running]));
    for (const running of last.values()) {
      running.marker.reloaded = true;
      setTimeout(() => {
        // The user chose to stay, or the server answered with a download.
        running.marker.reloaded = undefined;
        if (running.cleared) {
          this.clear(running);
        } else {
          this.save();
        }
      }, reloadMs);
    }
    this.save();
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
    // A phase can also begin in the background.
    changed();
  }
}
