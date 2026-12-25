import type { PageCrashes } from '../types/preload';
import { Signal } from './lifetime';
import { type LastSeen, watchPage, type Witness } from './page-witness';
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
  /** How long ago it began when this was written. */
  ran?: number;
  /** It ran for longer than the last failure took. Others are more likely. */
  passed?: boolean;
};
/** What one window is doing, by plugin. */
type Markers = Record<string, Marker>;
type Crash = {
  phase: string;
  approval: string;
  late: boolean;
  /** The page was loaded again, and nobody knows whether by the user. */
  left?: boolean;
  /** The time from the beginning of its phase to the end of the page. */
  ran?: number;
  /**
   * Starts that broke in the page and that only this plugin can have caused,
   * and the first that broke.
   */
  count: number;
  /** All unfinished starts that it was part of. */
  tries: number;
  /** The windows of those starts. Several windows can find the same marker. */
  windows: string[];
};
/** Starts in a row that ended together with an app that was running well. */
type Interrupted = { count: number; windows: string[] };
/** What can be known about pages that are gone. */
type Facts = {
  seen: Map<string, LastSeen>;
  /** Undefined if nothing here tells when a page crashes. */
  crashes?: PageCrashes;
  others: Set<string>;
};
type Verdict = 'broke' | 'well' | 'over' | 'unclear';
type Ended = { name: string; markers: Markers; verdict: Verdict };
type Destination = { url: string; sameDocument: boolean };
type Navigation = Event & {
  destination: Destination;
  downloadRequest?: string | null;
  navigationType: string;
};
type Running = { id: string; marker: Marker; cleared?: boolean };
type Pause = { id: string; ms: number };

/** How the guard sees its page. Tests replace it. */
export type Page = {
  /** The name of this page load. */
  window: string;
  /** The page load that this one replaced in the same tab, if known. */
  previous?: string;
  /** The browser loaded this tab again, instead of opening it. */
  reloaded?: boolean;
  /** Call somebody who sees from outside whether this page still answers. */
  witness?(): Witness | undefined;
  /**
   * On desktop, the main process notes each crash of a page. It does so for
   * this one from now on, and tells of earlier ones.
   */
  crashes?(): Promise<PageCrashes>;
  /** Write the storage to the disk, if the browser takes its time with that. */
  save?(): void;
  /** When the browser began to load this page. */
  startedAt: number;
  /** Names of the windows whose starts are still going on. */
  others(): Promise<Set<string>>;
  /** Show other windows that this one is alive. Call the result to stop. */
  stay(name: string): Promise<() => void>;
  /** The browser tells the page before its own code loads it again. */
  seesReloads: boolean;
  /**
   * The system can freeze or end the app once the user has put it away. It
   * never does so on desktop, where the app also loads before it is shown.
   */
  endsHidden: boolean;
  /**
   * Until then, a failure is taken for one of the phase itself. WebKit reports
   * a reload this late, and other windows see a change of the storage.
   */
  lateMs: number;
  /** How long after a phase its plugin can be at fault for a failure. */
  settleMs: number;
  /**
   * How often a page with suspects notes that it still runs. Two failures count
   * as the same if they come this close to the same time after a phase began.
   */
  beatMs: number;
};

/** After as many broken starts of one revision, it stays off. */
export const maxCrashes = 2;
/**
 * After as many unfinished starts without knowing why or which plugin it was,
 * the app starts without the ones that can have done it, and the user decides.
 */
const maxTries = 4;
/**
 * The app can also be gone at once together with its main process. That is no
 * evidence, but if it never gets any further, the user has to get in somehow.
 */
export const maxInterrupted = 8;
/** The host gives up on a phase much earlier, unless the page is frozen. */
const frozenMs = 30_000;
/** A page that is still there by then was not loaded again after all. */
const reloadMs = 5_000;
const lockPrefix = 'affine:plugin-start:';
const markerPrefix = 'starting:';
const interruptedKey = 'interrupted-starts';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** The app waits for these phases before it shows anything. */
const isEarly = (phase: string) => phase === 'load' || phase === 'configure';
const sum = (pauses: Pause[]) => pauses.reduce((all, { ms }) => all + ms, 0);

function previousWindow(window: string) {
  try {
    const key = 'affine:plugin-window';
    const previous = sessionStorage.getItem(key) ?? undefined;
    sessionStorage.setItem(key, window);
    const [navigation] = performance.getEntriesByType('navigation');
    const { type } = (navigation ?? {}) as { type?: string };
    return {
      // The user went back or forward to this page, so it is no reload.
      previous: type === 'back_forward' ? undefined : previous,
      reloaded: type === 'reload',
    };
  } catch {
    return {};
  }
}

function browserPage({
  platform,
  watchPage: watchCrashes,
  saveStorage,
}: Partial<Options>): Page {
  const locks = globalThis.navigator?.locks;
  const window = Math.random().toString(36).slice(2);
  return {
    window,
    ...previousWindow(window),
    witness: () => watchPage(window),
    crashes: watchCrashes && (() => watchCrashes(window)),
    save: saveStorage && (() => void saveStorage().catch(console.warn)),
    startedAt: performance.timeOrigin,
    seesReloads: 'navigation' in globalThis,
    endsHidden: platform !== 'desktop',
    lateMs: 300,
    settleMs: 10_000,
    beatMs: 500,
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

export function readJSON<T>(storage: Pick<Storage, 'getItem'>, key: string) {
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
 * That alone says nothing against a plugin: people and systems end apps at any
 * time. See `verdict` for what does.
 *
 * Each window writes only its own record. Browser processes see each other's
 * changes late, so a shared one would bring back markers that are gone.
 */
export class BootGuard {
  /** `isStarting` changed. */
  readonly changed = new Signal<void>();
  /** Phases of this page, and those that ended less than settleMs ago. */
  private readonly running = new Set<Running>();
  private readonly checks = new Set<() => void>();
  private onStack?: Running;
  /** Phases that this page has already been through. */
  private readonly passed = new Set<string>();
  /** Waits before suspects that start before the app is shown. */
  private readonly pauses = new Map<string, number>();
  /** The wait between the last plugin and the app. */
  private lastPause = 0;
  /** How long this start may still wait for them. */
  private spare: number;
  private beat?: ReturnType<typeof setInterval>;
  private users = 0;
  private staying?: Promise<() => void>;
  private leaving?: ReturnType<typeof setTimeout>;
  /** When the user closed the page or put the app away. */
  private away?: number;
  /**
   * The user has seen this page. A tab in the background or a desktop window
   * can load first, and must not hide that a plugin froze it meanwhile.
   */
  private shown = true;
  private stopWatching?: () => void;

  private readonly storage: Options['storage'];
  private readonly page: Page;
  private readonly managementOnly?: boolean;
  private witness?: Witness;

  constructor(options: Pick<Options, 'storage'> & Partial<Options>) {
    const { storage, managementOnly, page = browserPage(options) } = options;
    this.storage = storage;
    this.page = page;
    this.managementOnly = managementOnly;
    if (storage.keys?.().some(key => key.startsWith('enabled:'))) {
      // It is ready by the time the plugins are found.
      this.callWitness();
    }
    this.spare = page.settleMs;
    if (typeof document !== 'undefined') {
      this.shown = document.visibilityState !== 'hidden';
      if (!this.shown) {
        const show = () => {
          this.shown = true;
        };
        document.addEventListener('visibilitychange', show, { once: true });
      }
    }
  }

  /** Whether a plugin that starts here could be blamed if the page ended. */
  get isStarting() {
    return this.users > 0;
  }

  private callWitness() {
    if (!this.managementOnly) {
      this.witness ??= this.page.witness?.();
    }
    return this.witness;
  }

  /** Count the unfinished starts. Call before reading crashes(). */
  async open() {
    const { page } = this;
    const witness = this.callWitness();
    // The witness has to be there before a plugin can freeze this page.
    const [seen = new Map<string, LastSeen>(), crashes] = await Promise.all([
      witness?.earlier,
      page.crashes?.().catch(error => void console.warn(error)),
    ]);
    const facts = { seen, crashes };
    const first = await this.ended(facts);
    if (first.length) {
      // Look again, because some may only have ended their start just now.
      await wait(page.lateMs);
      const names = new Set(first.map(({ name }) => name));
      const ended = (await this.ended(facts)).filter(({ name }) =>
        names.has(name)
      );
      this.count(ended);
      for (const { name } of ended) {
        this.write(markerPrefix + name);
      }
    }
    witness?.tidy();
  }

  /** How often this revision broke its start. It stays off at maxCrashes. */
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

  /** It is kept off without knowing whether it was at fault. */
  isUnclear(id: string) {
    const crash = this.crash(id);
    return !!crash && crash.count < maxCrashes && crash.tries >= maxTries;
  }

  /** Suspects start one at a time, which shows whose fault it was. */
  isSuspect(id: string) {
    return !!this.crash(id);
  }

  forget(id: string) {
    this.write(`crashes:${id}`);
  }

  /**
   * The host loads the page again itself, or the desktop app closes it, which
   * raises no event here. No plugin is to blame. After `ms` the page stayed.
   */
  leave(ms = reloadMs) {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => {
      this.leaving = undefined;
      this.save();
    }, ms);
    this.save();
  }

  /** Wait until nothing that another plugin started can still fail. */
  async quiet(id: string) {
    await this.until(({ id: other }) => other === id);
    await wait(this.shift(this.crash(id)));
  }

  /**
   * Plan the start of plugins that the app waits for. Pauses keep the likeliest
   * suspects apart, so that a failure shows whose it was. In all, they take no
   * longer than `settleMs`. If that is too short for one pause per suspect,
   * several start together, and the next start tells those apart.
   *
   * Returns how long the pauses take.
   */
  plan(ids: string[]) {
    this.pauses.clear();
    this.lastPause = 0;
    const suspects = ids.flatMap(id => {
      const crash = this.crash(id);
      return crash ? [{ id, crash }] : [];
    });
    if (!suspects.length) {
      return 0;
    }
    const tries = Math.max(...suspects.map(({ crash }) => crash.tries));
    const main = suspects.filter(({ crash }) => crash.tries === tries);
    const times = main.map(({ crash }) => this.exposure(crash));
    const split = (size: number) =>
      main.flatMap(({ id }, index) =>
        index && index % size === 0
          ? [{ id, ms: Math.max(...times.slice(index - size, index)) }]
          : []
      );
    const early = main.filter(({ crash }) => isEarly(crash.phase));
    const shift = Math.max(0, ...early.map(({ crash }) => this.shift(crash)));
    let size = 1;
    let pauses = split(size);
    const spare = this.spare - shift * 2;
    while (sum(pauses) > spare && pauses.length) {
      pauses = split(++size);
    }
    // Keep the other plugins away from them too, if there is time left.
    const first = ids.indexOf(main[0].id);
    const next = ids[ids.indexOf(main[main.length - 1].id) + 1];
    const edges = [
      { id: first > 0 ? ids[first] : undefined, ms: times[0] },
      { id: next, ms: Math.max(...times.slice(-size)) },
    ];
    for (const { id, ms } of edges) {
      if (id && sum(pauses) + ms <= spare) {
        pauses.push({ id, ms });
      }
    }
    if (shift && spare >= 0) {
      // Users may count from the beginning or from the moment the app appears.
      pauses.push({ id: ids[0], ms: shift });
      this.lastPause = shift;
    }
    for (const { id, ms } of pauses) {
      this.pauses.set(id, ms);
    }
    return sum(pauses) + this.lastPause;
  }

  /** Wait as planned before this plugin starts. */
  async separate(id: string) {
    const ms = this.pauses.get(id);
    if (ms === undefined) {
      return;
    }
    this.pauses.delete(id);
    this.spare -= ms;
    await wait(ms);
    if (ms > this.page.lateMs) {
      for (const { marker } of this.running) {
        marker.passed = true;
      }
    }
  }

  /** Wait as planned before the app starts. */
  async finish() {
    const ms = this.lastPause;
    if (ms) {
      this.lastPause = 0;
      this.spare -= ms;
      await wait(ms);
    }
  }

  /** How long a suspect has to run alone until it is an unlikely cause. */
  private exposure({ phase, tries, left, ran }: Crash) {
    const { lateMs, settleMs, beatMs } = this.page;
    // The user may have loaded the page again. Do not delay the app for that.
    if (!isEarly(phase) || tries < (left ? 3 : 2)) {
      return lateMs;
    }
    return ran === undefined
      ? settleMs
      : Math.min(settleMs, ran * 1.25 + beatMs * 2);
  }

  /**
   * Start a plugin at another time than before. If the page is loaded again at
   * the same time after its start nevertheless, the plugin did that.
   */
  private shift(crash?: Crash) {
    return crash?.left ? (crash.tries - 1) * this.page.beatMs * 2 : 0;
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
    if (this.users++ === 0) {
      this.callWitness()?.watch(true);
      this.changed.emit();
    }
    this.staying ??= this.page.stay(this.page.window);
    const stop = await this.staying;
    let active = true;
    return () => {
      if (active) {
        active = false;
        if (--this.users === 0) {
          this.staying = undefined;
          stop();
          this.witness?.watch(false);
          this.changed.emit();
        }
      }
    };
  }

  /** The records of windows that are gone, or frozen. */
  private async ended({ seen, crashes }: Omit<Facts, 'others'>) {
    const asked = Date.now();
    const { page, storage } = this;
    const others = await page.others().catch(() => new Set<string>());
    const facts = { seen, crashes, others };
    const result: Ended[] = [];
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
            (others.has(name) &&
              // The computer may have slept meanwhile.
              (seen.get(name) === 'running' || asked - marker.at < frozenMs)))
      );
      if (!goesOn) {
        const verdict = this.verdict(name, markers, facts);
        result.push({ name, markers, verdict });
      }
    }
    return result;
  }

  /**
   * How a start ended.
   * - `broke`: in the page, which froze, crashed or was loaded again. Plugins
   *   can do that.
   * - `well`: the page ran until the whole app was gone. The user, an update
   *   or a power failure ended it.
   * - `over`: nothing was starting any more. Only the last change of the
   *   storage is missing, because the app was killed before it was written.
   * - `unclear`: nobody can tell. A browser does not say whether a tab crashed
   *   or was closed together with it.
   */
  private verdict(
    name: string,
    markers: Markers,
    { seen, crashes, others }: Facts
  ): Verdict {
    const all = Object.values(markers);
    if (all.some(({ reloaded, left }) => reloaded || left !== undefined)) {
      return 'broke';
    }
    const last = seen.get(name);
    const crash = crashes?.[name];
    const { previous, reloaded } = this.page;
    if (
      crash === 'crashed' ||
      last === 'frozen' ||
      // It holds its lock, but its start should have been over long ago.
      others.has(name) ||
      // A page that still runs says goodbye before it is loaded again.
      (reloaded && previous === name)
    ) {
      return 'broke';
    }
    if (last === 'running') {
      return crashes && !crash ? 'well' : 'unclear';
    }
    const isIdle = last === 'idle';
    // Without a witness, only code that did not return says something.
    if ((!last || isIdle) && all.some(({ onStack }) => onStack)) {
      return 'broke';
    }
    return isIdle ? 'over' : 'unclear';
  }

  /** This page followed that one at once, as after a reload. */
  private wasReplaced(name: string, { left }: Marker) {
    const { previous, startedAt } = this.page;
    return left !== undefined && name === previous && left > startedAt - 1000;
  }

  private count(starts: Ended[]) {
    const unfinished = starts.filter(({ verdict }) => verdict !== 'over');
    if (unfinished.length < starts.length) {
      this.write(interruptedKey);
    }
    const ended = unfinished.filter(({ verdict }) => verdict !== 'well');
    if (!ended.length) {
      if (unfinished.length) {
        this.interrupt(unfinished);
      }
      return;
    }
    const windows = ended.map(({ name }) => name);
    // Windows that went down together are one unfinished start.
    const blamed = new Map<
      string,
      { marker: Marker; certain: boolean; broke: boolean }
    >();
    for (const { name, markers, verdict } of ended) {
      const all = Object.entries(markers).filter(
        ([, marker]) =>
          marker.left === undefined || this.wasReplaced(name, marker)
      );
      const onStack = all.filter(([, marker]) => marker.onStack);
      const recent = all.filter(([, marker]) => !marker.passed);
      const likely = recent.length ? recent : all;
      const reloaded = likely.filter(([, marker]) => marker.reloaded);
      const suspects =
        [onStack, reloaded, likely].find(list => list.length) ?? [];
      const inTime = suspects.filter(([, marker]) => !marker.late);
      for (const [id, marker] of suspects) {
        const { late, left } = marker;
        // The user can have reloaded the page as well, after it was ready.
        const alone = suspects.length === 1 && !(late && left !== undefined);
        // A plugin that fails at once does so again. For others that had only
        // just started, it is a coincidence.
        const again =
          !late && inTime.length === 1 && this.crash(id)?.late === false;
        const other = blamed.get(id);
        const certain = alone || again || !!other?.certain;
        const broke = verdict === 'broke' || !!other?.broke;
        blamed.set(id, { marker, certain, broke });
      }
    }
    for (const [id, { marker, certain, broke }] of blamed) {
      const { phase, approval, late = false, ran } = marker;
      const left = marker.left !== undefined;
      const last = this.crash(id);
      const known = last?.approval === approval ? last : undefined;
      if (known?.windows.some(name => windows.includes(name))) {
        // Another window that started at the same time has counted it.
        continue;
      }
      // Users load the page again at any time. A plugin that does so repeats
      // it at the same time after its own start.
      const repeats =
        !left ||
        !known?.left ||
        ran === undefined ||
        known.ran === undefined ||
        Math.abs(ran - known.ran) <= this.page.beatMs;
      const crash: Crash = {
        phase,
        approval,
        late,
        left,
        ran,
        count: known
          ? known.count + Number(broke && certain && repeats)
          : Number(broke && !(left && late)),
        tries: repeats ? (known?.tries ?? 0) + 1 : 1,
        windows: [...(known?.windows ?? []), ...windows],
      };
      this.write(`crashes:${id}`, crash);
    }
  }

  /** Nothing went wrong in the page, as far as anybody saw. */
  private interrupt(ended: Ended[]) {
    const windows = ended.map(({ name }) => name);
    const last = readJSON<Interrupted>(this.storage, interruptedKey);
    if (last?.windows.some(name => windows.includes(name))) {
      return;
    }
    const count = (last?.count ?? 0) + 1;
    if (count < maxInterrupted) {
      this.write(interruptedKey, {
        count,
        windows: [...(last?.windows ?? []), ...windows],
      });
      return;
    }
    this.write(interruptedKey);
    for (const { markers } of ended) {
      for (const [id, { phase, approval, late = false }] of Object.entries(
        markers
      )) {
        this.write(`crashes:${id}`, {
          phase,
          approval,
          late,
          count: 0,
          tries: maxTries,
          windows,
        });
      }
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
    if (!this.beat && this.crash(id)) {
      // A frozen page cannot say when it stopped.
      this.beat = setInterval(() => {
        // If the record is gone, another window took this one for a frozen one.
        if (this.storage.getItem(markerPrefix + this.page.window)) {
          this.save();
        }
      }, this.page.beatMs);
    }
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
      clearInterval(this.beat);
      this.beat = undefined;
      this.write(interruptedKey);
    }
  }

  /** Write down what would be to blame if this page ended now. */
  private save() {
    const { away, leaving, onStack, page } = this;
    const markers: Markers = {};
    for (const running of this.running) {
      const { id } = running;
      const { at } = running.marker;
      const marker = { ...running.marker, ran: (away ?? Date.now()) - at };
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
      this.page.save?.();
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
    const { destination, downloadRequest, navigationType } =
      event as Navigation;
    const { onStack } = this;
    if (
      this.leaving ||
      typeof downloadRequest === 'string' ||
      !replacesPage(destination)
    ) {
      return;
    }
    // Of the browser's own buttons, only Back and Forward are reported here.
    // WebKit does not tell them from code, which cannot use them to load the
    // app over and over. After a click, code is more likely a button of the
    // app than a plugin.
    const byCode =
      navigationType !== 'traverse' &&
      !navigator.userActivation?.isActive &&
      isUnexpected(destination);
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
    const changed = () => {
      if (document.visibilityState !== 'hidden') {
        this.show();
      } else if (this.shown && this.page.endsHidden) {
        this.hide();
      }
    };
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
