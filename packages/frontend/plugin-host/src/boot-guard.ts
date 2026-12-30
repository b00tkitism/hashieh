import type { PageCrashes } from '../types/preload';
import { Signal } from './lifetime';
import {
  type OtherStart,
  type Phase,
  type Start,
  stuckTicks,
  watchPage,
  type Witness,
} from './page-witness';
import type { Options } from './plugin';

/** A plugin that was starting when the page broke. */
type Suspect = {
  /** What it was doing. It is cleared once it gets past this. */
  phase: string;
  approval: string;
  /** Its own code was running, so it needs no turn of its own. */
  caught?: boolean;
  /** It was alone when the page froze a second time, but only for seconds. */
  alone?: boolean;
};
/** What all windows know about the starts before. */
type State = {
  /** Failed starts in a row that led to no plugin. */
  failed: number;
  /** Which deployed packages accumulated the inconclusive starts. */
  group?: string;
  suspects: Record<string, Suspect>;
  /** Revisions that broke two starts. They stay off. */
  accused: Record<string, string>;
  /** Manual IDs or exact [ID, approval] keys awaiting user recovery. */
  held: string[];
  /** The user has seen that plugins are kept off. */
  told?: boolean;
  /** Pages that have been counted, but whose file could not be deleted. */
  counted: string[];
};
type Ended = { name: string; start: Start; weight: number };
type Culprit = Suspect & { id: string };
type Destination = { url: string; sameDocument: boolean };
type Navigation = Event & {
  destination: Destination;
  downloadRequest?: string | null;
  navigationType: string;
  signal?: AbortSignal;
};
type Running = {
  id: string;
  phase: Phase;
  cleared?: boolean;
  reload?: ReturnType<typeof setTimeout>;
};

/** How the guard sees its page. Tests replace it. */
export type Page = {
  /** The name of this page load. */
  window: string;
  /** The page load that this one replaced in the same tab, if known. */
  previous?: string;
  /** The browser loaded this tab again, instead of opening it. */
  reloaded?: boolean;
  /** Writes down what this page does, and reads what others did. */
  witness?(): Witness | undefined;
  /**
   * On desktop, the main process notes each crash of a page. It does so for
   * this one from now on, and tells of earlier ones.
   */
  crashes?(): Promise<PageCrashes>;
  /** The browser tells the page before its own code loads it again. */
  seesReloads: boolean;
  /**
   * The system can freeze or end the app once the user has put it away. It
   * never does so on desktop, where the app also loads before it is shown.
   */
  endsHidden: boolean;
  /** How long after a phase its plugin can be at fault for a failure. */
  settleMs: number;
  /** How long a start waits for earlier records before moving on. */
  patienceMs?: number;
};

/** Why the guard keeps a plugin off. */
export type KeptOff = 'accused' | 'held';

/**
 * After so many failed starts in a row without a culprit, the app opens
 * without plugins. A start that visibly broke counts twice, because the user
 * or the system can also have ended the app.
 */
export const maxFailed = 8;
const brokenWeight = 2;
/** Start without the earlier records if they take longer than this. */
const patienceMs = 3_000;
const desktopPatienceMs = 4_000;
/** Notes are made much faster, but nothing may hold up a reload. */
const writeMs = 500;
/** A page that is still there by then was not loaded again after all. */
const reloadMs = 5_000;
const stateKey = 'starts';
const leftKey = 'left:';
const appLeaveEvent = 'affine:app-leave';

/** Settles with the job, or after this time without its result. */
async function within(ms: number, job?: Promise<unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise(resolve => (timer = setTimeout(resolve, ms)));
  await Promise.race([job, late]);
  clearTimeout(timer);
}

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
}: Partial<Options>): Page {
  const window = Math.random().toString(36).slice(2);
  return {
    window,
    ...previousWindow(window),
    witness: () => watchPage(window),
    crashes: watchCrashes && (() => watchCrashes(window)),
    seesReloads: 'navigation' in globalThis,
    endsHidden: platform !== 'desktop',
    settleMs: 10_000,
    patienceMs: platform === 'desktop' ? desktopPatienceMs : patienceMs,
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

/** The plugins that can have broken a start. */
function findCulprits({ plugins }: Start): Culprit[] {
  const all = Object.entries(plugins).map(([id, phase]) => ({ id, ...phase }));
  const loading = all.filter(({ phase, over }) => phase === 'load' && !over);
  const found =
    [
      all.filter(({ onStack }) => onStack),
      all.filter(({ reloaded }) => reloaded),
      // The code of one plugin after the other is loaded.
      loading.length === 1 ? loading : [],
    ].find(list => list.length) ?? all;
  return found.map(({ id, phase, approval, onStack }) => ({
    id,
    phase,
    approval,
    caught: onStack,
  }));
}

/** Whether `earlier` clearly ended or froze before `later` began. */
function precedes(earlier: Ended, later: Ended) {
  if (earlier.name === later.name) {
    return false;
  }
  return (
    later.start.previous === earlier.name ||
    !!later.start.after?.includes(earlier.name)
  );
}

/**
 * Group uncounted dead starts into sequential waves so concurrent windows stay
 * one failed start while sequential unconsumed starts advance step by step.
 */
function groupWaves(ended: Ended[]): Ended[][] {
  const remaining = new Set(ended);
  const waves: Ended[][] = [];
  while (remaining.size) {
    const wave = [...remaining].filter(
      item => ![...remaining].some(other => precedes(other, item))
    );
    if (!wave.length) {
      // Cyclic or clock-skewed records stay together rather than double-counting.
      waves.push([...remaining]);
      break;
    }
    wave.forEach(item => remaining.delete(item));
    waves.push(wave);
  }
  return waves;
}

/**
 * Notices plugins that take the app down while they start. No exception
 * reaches the host if a plugin loops forever, uses up the memory or loads the
 * page again. So a worker writes down which plugins are starting, and for some
 * time after that, because a phase can leave timers behind. The next start of
 * the app reads it.
 *
 * - A start that broke in the page makes suspects of the plugins that were
 *   starting. The next start gives each of them a turn of its own.
 * - A plugin that breaks two starts, the second one evidently alone, is
 *   accused and stays off. If the page froze only for seconds, it takes three.
 * - A start that ended while the page was running well accuses nobody, because
 *   people and systems end apps at any time.
 * - If starts keep failing without a culprit, all plugins are held until the
 *   user decides.
 */
export class BootGuard {
  /** `isStarting` changed. */
  readonly changed = new Signal<void>();
  /** Phases of this page, and those that ended less than settleMs ago. */
  private readonly running = new Set<Running>();
  private readonly checks = new Set<() => void>();
  private onStack?: Running;
  /** Phases that this page has already been through. */
  private readonly once = new Set<string>();
  /** Phases that went well in this page, by plugin. */
  private readonly passed = new Map<string, Set<string>>();
  /** Suspects whose turn in this page is still to come. */
  private readonly expected = new Set<string>();
  private left?: Start['left'];
  private leaving?: ReturnType<typeof setTimeout>;
  /**
   * The user has seen this page. A tab in the background or a desktop window
   * can load first, and must not hide that a plugin froze it meanwhile.
   */
  private shown = true;
  private stopWatching?: () => void;
  /** Nothing is written down here, so this start counts as failed for now. */
  private blind = false;
  /** Blind failure credit was refunded while leaving or hidden, and returns if the page stays. */
  private blindRefunded = false;

  private readonly storage: Options['storage'];
  private readonly page: Page;
  private readonly managementOnly?: boolean;
  private witness?: Witness;
  private state: State;
  private deployed: ReadonlyMap<string, string> = new Map();
  private group?: string;
  /** Settles when the last change of the state is on the disk. */
  private saved = Promise.resolve();

  constructor(options: Pick<Options, 'storage'> & Partial<Options>) {
    const { storage, managementOnly, page = browserPage(options) } = options;
    this.storage = storage;
    this.page = page;
    this.managementOnly = managementOnly;
    this.state = this.complete(undefined);
    try {
      if (
        !managementOnly &&
        storage.keys?.().some(key => key.startsWith('enabled:'))
      ) {
        // It is ready by the time the plugins are found.
        this.callWitness();
      }
    } catch {
      // Refused storage must not block startup.
    }
    if (typeof document !== 'undefined') {
      this.shown = document.visibilityState !== 'hidden';
      if (!this.shown) {
        const show = () => {
          if (document.visibilityState !== 'hidden') {
            this.shown = true;
            document.removeEventListener('visibilitychange', show);
          }
        };
        document.addEventListener('visibilitychange', show);
      }
    }
  }

  /** Whether a plugin that starts here could be blamed if the page ended. */
  get isStarting() {
    return this.running.size > 0;
  }

  private callWitness() {
    return (this.witness ??= this.page.witness?.());
  }

  /**
   * Judge the starts before this one. Call it before `keepsOff`, with the
   * plugins that are on.
   */
  async open(
    enabled: string[],
    deployed: ReadonlyMap<string, string> = new Map()
  ) {
    this.deployed = deployed;
    this.group = deployed.size
      ? JSON.stringify(
          [...deployed.keys()].sort().map(id => [id, deployed.get(id)])
        )
      : undefined;
    this.state = this.forStart(this.complete(undefined));
    // Safe mode starts nothing, and shows what the last start knew.
    const read = this.managementOnly
      ? this.change(state => state)
      : this.look(enabled);
    await within(this.page.patienceMs ?? patienceMs, read);
  }

  /** An unresolved series cannot hold a replacement package on its first
   * launch. Confirmed crashes and existing holds retain their own revisions. */
  private forStart(state: State): State {
    return state.group === this.group
      ? state
      : { ...state, group: this.group, failed: 0 };
  }

  private holdKey(id: string, approval = this.deployed.get(id)) {
    return this.deployed.has(id) ? JSON.stringify([id, approval]) : id;
  }

  private applies(id: string, approval: string) {
    return !this.deployed.has(id) || this.deployed.get(id) === approval;
  }

  private accused(state: State, id: string) {
    return id in state.accused && this.applies(id, state.accused[id]);
  }

  private async look(enabled: string[]) {
    this.blind = false;
    this.blindRefunded = false;
    const crashes = await this.page
      .crashes?.()
      .catch(error => void console.warn(error));
    const witness = this.callWitness();
    try {
      if (!witness) {
        throw new Error('This browser offers no place to write it down');
      }
      let priorLeft: string[] = [];
      try {
        priorLeft = (this.storage.keys?.() ?? []).filter(key =>
          key.startsWith(leftKey)
        );
      } catch (error) {
        console.warn(error);
      }
      let next = this.state;
      let closedDone: string[] = [];
      let allOthers = new Set<string>();
      await witness.change((saved, others) => {
        for (const [name, { start }] of others) {
          if (start) {
            start.left ??= this.goodbye(name);
          }
        }
        const done = [...others]
          .filter(([name, other]) => !this.goesOn(name, other))
          .map(([name]) => name);
        closedDone = done.filter(name => !others.get(name)?.open);
        allOthers = new Set(others.keys());
        const starts = new Map(
          done.map(name => [name, others.get(name)?.start] as const)
        );
        next = this.judge(
          this.forStart(this.complete(saved)),
          starts,
          allOthers,
          crashes ?? {},
          enabled
        );
        return { state: next, done };
      });
      this.state = next;
      try {
        closedDone.forEach(name => this.storage.removeItem(leftKey + name));
        for (const key of priorLeft) {
          const name = key.slice(leftKey.length);
          if (name !== this.page.window && !allOthers.has(name)) {
            this.storage.removeItem(key);
          }
        }
      } catch (error) {
        console.warn(error);
      }
    } catch (error) {
      console.warn('Starts of plugins are not watched', error);
      this.state = this.hold(this.state, enabled);
      const { held, failed } = this.state;
      this.blind = enabled.some(
        id => !this.accused(this.state, id) && !held.includes(this.holdKey(id))
      );
      if (this.blind) {
        this.state = { ...this.state, failed: failed + 1 };
        this.watch();
      }
    }
    this.copy();
  }

  /** Whether this revision has to stay off, and why. */
  keepsOff(id: string, approval: string): KeptOff | undefined {
    const { accused, held } = this.state;
    return accused[id] === approval
      ? 'accused'
      : held.includes(this.holdKey(id, approval))
        ? 'held'
        : undefined;
  }

  /** Suspects start one at a time, which shows whose fault it was. */
  isSuspect(id: string) {
    const suspect = this.state.suspects[id];
    return !!suspect && !suspect.caught && this.applies(id, suspect.approval);
  }

  /** The user has not seen yet that plugins are kept off. */
  get isNews() {
    return !this.state.told;
  }

  told() {
    return this.state.told
      ? Promise.resolve()
      : this.change(state => ({ ...state, told: true }));
  }

  /** The user decided about these. They start again as if they were new. */
  forget(...ids: string[]) {
    const { accused, held, suspects } = this.state;
    const keys = new Set(ids.map(id => this.holdKey(id)));
    if (
      !ids.some(
        id => id in accused || id in suspects || held.includes(this.holdKey(id))
      )
    ) {
      return Promise.resolve();
    }
    // Another window may have recorded the crash of a different revision
    // while this recovery offer was visible. Do not forgive that revision.
    const others = <T extends Suspect | string>(record: Record<string, T>) =>
      Object.fromEntries(
        Object.entries(record).filter(
          ([id, value]) =>
            !ids.includes(id) ||
            !this.applies(
              id,
              typeof value === 'string' ? value : value.approval
            )
        )
      );
    return this.change(state => ({
      ...state,
      accused: others(state.accused),
      suspects: others(state.suspects),
      held: state.held.filter(key => !keys.has(key)),
    }));
  }

  /**
   * The host loads the page again itself, or the desktop app closes it, which
   * raises no event here. No plugin is to blame. After `ms` the page stayed.
   */
  async leave(ms = reloadMs) {
    clearTimeout(this.leaving);
    this.leaving = setTimeout(() => {
      this.leaving = undefined;
      this.leaveAs(this.isHidden() ? 'hidden' : undefined);
    }, ms);
    this.leaveAs('host');
    const written = this.witness?.written().catch(console.warn);
    await within(writeMs, Promise.all([written, this.saved]));
  }

  /** This suspect gets its turn later in this page, or has had it. */
  expect(id: string, later = true) {
    if (later) {
      this.expected.add(id);
    } else {
      this.expected.delete(id);
    }
  }

  /** Suspects whose turn is still to come in this page. */
  get waiting() {
    return [...this.expected];
  }

  /** Wait until nothing that another plugin started can still fail. */
  quiet(id: string) {
    return new Promise<void>(resolve => {
      const check = () => {
        if ([...this.running].every(({ id: other }) => other === id)) {
          this.checks.delete(check);
          resolve();
        }
      };
      this.checks.add(check);
      check();
    });
  }

  /** Run one phase of a plugin's start. */
  async run<T>(
    id: string,
    approval: string,
    phase: string,
    run: () => Promise<T>
  ): Promise<T> {
    const running = this.begin(id, approval, phase);
    this.changed.emit();
    try {
      return await this.call(running, run);
    } finally {
      running.phase.over = true;
      this.save();
      setTimeout(() => this.finish(running), this.page.settleMs);
    }
  }

  /** For setups that every editor repeats. Only the first one is recorded. */
  runOnce(id: string, approval: string, phase: string, run: () => void) {
    const key = `${id} ${phase}`;
    if (this.once.has(key)) {
      run();
      return;
    }
    const running = this.begin(id, approval, phase);
    try {
      this.call(running, run);
    } finally {
      this.once.add(key);
      this.clear(running);
    }
  }

  /** What pages that are gone left, and how it adds up. */
  private judge(
    state: State,
    starts: Map<string, Start | undefined>,
    present: ReadonlySet<string>,
    crashes: PageCrashes,
    enabled: string[]
  ): State {
    const ended: Ended[] = [];
    for (const [name, start] of starts) {
      // Without a record there is no evidence.
      if (start && !state.counted.includes(name)) {
        ended.push({ name, start, weight: this.weigh(name, start, crashes) });
      }
    }
    const counted = [
      ...new Set([
        ...state.counted.filter(name => present.has(name)),
        ...starts.keys(),
      ]),
    ];
    let current: State = { ...state, counted };
    for (const wave of groupWaves(ended)) {
      current = this.judgeWave(current, wave, crashes, enabled);
    }
    return this.hold(current, enabled);
  }

  private judgeWave(
    state: State,
    wave: Ended[],
    crashes: PageCrashes,
    enabled: string[]
  ): State {
    const active = wave.filter(({ start, weight }) => {
      // A late witness can belong to a page replaced during an upgrade.
      if (
        this.deployed.size &&
        Object.entries(start.plugins).some(
          ([id, phase]) => this.deployed.get(id) !== phase.approval
        )
      )
        return false;
      if (weight < brokenWeight) {
        return true;
      }
      const culprits = findCulprits(start);
      return !culprits.some(
        ({ id, approval }) => state.accused[id] === approval
      );
    });
    // Windows that went down together are one failed start.
    const weight = Math.max(0, ...active.map(({ weight }) => weight));
    let suspects = { ...state.suspects };
    const accused = { ...state.accused };
    let { failed, told } = state;
    let found = false;
    for (const { name, start, weight } of active) {
      if (weight < brokenWeight || crashes[name] === 'killed') {
        continue;
      }
      const culprits = findCulprits(start);
      const [{ id, approval, caught }] = culprits;
      const suspect = state.suspects[id];
      const isAlone = culprits.length === 1 && suspect?.approval === approval;
      // The app itself can be busy for some seconds, but not each time.
      const isCertain =
        caught || !start.frozen || start.frozen >= stuckTicks || suspect?.alone;
      if (isAlone && isCertain) {
        accused[id] = approval;
        // This explains the start that made suspects of the others.
        suspects = {};
        found = true;
        told = false;
        continue;
      }
      if (isAlone) {
        suspects[id] = { ...suspect, alone: true };
        continue;
      }
      for (const { id, ...suspect } of culprits) {
        if (suspect.caught || suspects[id]?.approval !== suspect.approval) {
          suspects[id] = suspect;
        }
      }
    }
    failed = found ? 0 : failed + weight;
    return this.hold({ ...state, failed, suspects, accused, told }, enabled);
  }

  private goesOn(name: string, { start, open }: OtherStart) {
    const { previous, reloaded } = this.page;
    // A page that is being replaced can hold its file for a moment.
    const isReplaced =
      name === previous &&
      (reloaded ||
        start?.left === 'closed' ||
        Object.values(start?.plugins ?? {}).some(({ reloaded }) => reloaded));
    return open && !isReplaced && (start?.frozen ?? 0) < stuckTicks;
  }

  /** How much the end of this start says against plugins. */
  private weigh(name: string, start: Start, crashes: PageCrashes) {
    const { previous, reloaded, seesReloads } = this.page;
    const replaced = name === previous;
    const phases = Object.values(start.plugins);
    if (!phases.length) {
      return 0;
    }
    if (phases.some(({ reloaded }) => reloaded)) {
      return brokenWeight;
    }
    if (start.left) {
      // Nobody knows whether the user or a plugin loaded the page again.
      return start.left === 'closed' && replaced && !seesReloads ? 1 : 0;
    }
    return start.frozen ||
      crashes[name] ||
      // A page that still runs says goodbye before it is loaded again.
      (replaced && reloaded)
      ? brokenWeight
      : 1;
  }

  /** If starts keep failing, the app opens without plugins. */
  private hold(state: State, enabled: string[]): State {
    const held = enabled
      .filter(id => !this.accused(state, id))
      .map(id => this.holdKey(id));
    return state.failed < maxFailed || !held.length
      ? state
      : {
          ...state,
          failed: 0,
          suspects: {},
          held: [...new Set([...state.held, ...held])],
          told: false,
        };
  }

  /**
   * Nothing is starting any more, and the app still runs. While other suspects
   * wait for their turn, only those that had it are cleared, so that a short
   * visit is not in vain.
   */
  private settle() {
    const isDone = !this.expected.size;
    const isCleared = ([id, { phase, approval }]: [string, Suspect]) =>
      this.applies(id, approval) && !!this.passed.get(id)?.has(phase);
    const { failed, suspects } = this.state;
    if (isDone) {
      this.blind = false;
      this.blindRefunded = false;
      if (!this.running.size) {
        this.stopWatching?.();
        this.stopWatching = undefined;
      }
    }
    if ((isDone && failed) || Object.entries(suspects).some(isCleared)) {
      this.change(state => ({
        ...state,
        failed: isDone && state.group === this.group ? 0 : state.failed,
        suspects: Object.fromEntries(
          Object.entries(state.suspects).filter(entry => !isCleared(entry))
        ),
      })).catch(console.warn);
    }
  }

  /** Change what all windows know. It is on the disk when this settles. */
  private change(update: (state: State) => State) {
    this.state = update(this.state);
    this.copy();
    const written = this.callWitness()
      ?.change(saved => {
        this.state = update(this.complete(saved));
        this.copy();
        return { state: this.state };
      })
      .catch(console.warn);
    this.saved = Promise.all([written, this.saved]).then(() => {});
    return this.saved;
  }

  /** A damaged or missing state is replaced by the copy in the storage. */
  private complete(saved: unknown): State {
    const known =
      saved && typeof saved === 'object'
        ? saved
        : readJSON<Partial<State>>(this.storage, stateKey);
    return {
      failed: 0,
      suspects: {},
      accused: {},
      held: [],
      counted: [],
      ...known,
    };
  }

  /**
   * For starts at which the worker is late, and for browsers without a place
   * for its files, such as private windows. This can be some seconds old.
   */
  private copy() {
    const { failed, suspects, accused, held } = this.state;
    const isEmpty =
      !failed &&
      !held.length &&
      ![suspects, accused].some(record => Object.keys(record).length);
    try {
      if (isEmpty) {
        this.storage.removeItem(stateKey);
      } else {
        this.storage.setItem(
          stateKey,
          JSON.stringify({ ...this.state, counted: [] })
        );
      }
    } catch (error) {
      // The files of the worker need no room there.
      console.warn(error);
    }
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
    const running: Running = { id, phase: { phase, approval } };
    this.running.add(running);
    this.watch();
    return running;
  }

  private finish(running: Running) {
    this.clear(running);
    if (!this.running.size) {
      this.settle();
    }
    this.changed.emit();
  }

  /** Nothing went wrong during the phase, nor for some time after it. */
  private clear(running: Running) {
    running.cleared = true;
    if (running.phase.reloaded) {
      // The page can go on for a moment after its code asked for a reload.
      return;
    }
    this.running.delete(running);
    const { id, phase } = running;
    this.passed.set(id, (this.passed.get(id) ?? new Set()).add(phase.phase));
    this.save();
    if (!this.running.size && !this.blind && !this.blindRefunded) {
      this.stopWatching?.();
      this.stopWatching = undefined;
    }
  }

  /** Write down what would be to blame if this page ended now. */
  private save() {
    const plugins: Start['plugins'] = {};
    for (const running of this.running) {
      const { id, phase } = running;
      // The last phase counts, unless an earlier one asked for a reload.
      if (!plugins[id]?.reloaded || phase.reloaded) {
        plugins[id] = { ...phase, onStack: running === this.onStack };
      }
    }
    this.witness?.note({
      plugins,
      left: this.left,
      ...(this.page.previous ? { previous: this.page.previous } : {}),
    });
    for (const check of this.checks) {
      check();
    }
  }

  /**
   * A busy computer can end the worker with its page before it reads the last
   * note. So the page also leaves a mark itself, which the next start removes.
   * Not for a page that is only hidden: it goes on, and the browser can bring a
   * removed mark back if it crashes.
   */
  private writeGoodbye() {
    const key = leftKey + this.page.window;
    const { left } = this;
    try {
      if (!left || left === 'hidden') {
        this.storage.removeItem(key);
      } else if (this.witness && !this.blind) {
        this.storage.setItem(key, left);
      }
    } catch (error) {
      console.warn(error);
    }
  }

  private goodbye(name: string): Start['left'] {
    try {
      const left = this.storage.getItem(leftKey + name);
      return left === 'closed' || left === 'host' ? left : undefined;
    } catch {
      return undefined;
    }
  }

  private isHidden() {
    return (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden' &&
      this.shown &&
      this.page.endsHidden
    );
  }

  private restoreBlind() {
    if (!this.blindRefunded) {
      return;
    }
    this.blindRefunded = false;
    this.blind = true;
    this.state = { ...this.state, failed: this.state.failed + 1 };
    this.copy();
  }

  private leaveAs(left: Start['left']) {
    if (this.left === left || (this.leaving && left !== 'host')) {
      return;
    }
    this.left = left;
    this.writeGoodbye();
    this.save();
    const mayLoop =
      [...this.running].some(({ phase }) => phase.reloaded) ||
      (left === 'closed' && !this.page.seesReloads);
    if (left && this.blind && !mayLoop) {
      this.blind = false;
      this.blindRefunded = true;
      const failed = Math.max(0, this.state.failed - 1);
      this.state = { ...this.state, failed };
      this.copy();
    } else if ((!left || mayLoop) && this.blindRefunded) {
      this.restoreBlind();
    }
  }

  private readonly navigated = (event: Event) => {
    const { destination, downloadRequest, navigationType, signal } =
      event as Navigation;
    const { onStack } = this;
    if (
      this.leaving ||
      event.defaultPrevented ||
      signal?.aborted ||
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
    if (this.blindRefunded && last.size) {
      this.restoreBlind();
    }
    for (const running of last.values()) {
      // A slow response can keep the old page alive throughout startup.
      // Abort promptly on cancellation. Some downloads send no abort event.
      const release = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', release);
        if (running.reload !== timer) return;
        running.reload = undefined;
        running.phase.reloaded = undefined;
        if (running.cleared) {
          this.finish(running);
        } else {
          this.save();
        }
      };
      const timer = setTimeout(release, Math.max(reloadMs, this.page.settleMs));
      running.reload = timer;
      running.phase.reloaded = true;
      signal?.addEventListener('abort', release, { once: true });
    }
    this.save();
  };

  private watch() {
    if (this.stopWatching || typeof document === 'undefined') {
      return;
    }
    if (this.left === 'closed' && !this.leaving) {
      this.leaveAs(undefined);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const changed = () => {
      if (document.visibilityState !== 'hidden') {
        this.leaveAs(undefined);
      } else if (this.isHidden() && !this.left) {
        // The system can end an app that was put away, and freeze it first.
        this.leaveAs('hidden');
      }
    };
    const close = () => this.leaveAs('closed');
    const show = () => this.leaveAs(this.isHidden() ? 'hidden' : undefined);
    const appLeave = (event: Event) => {
      const done = this.leave();
      (
        event as CustomEvent<{
          waitUntil?: (promise: Promise<unknown>) => void;
        }>
      )?.detail?.waitUntil?.(done);
    };
    document.addEventListener('visibilitychange', changed, { signal });
    globalThis.addEventListener?.('pagehide', close, { signal });
    globalThis.addEventListener?.('pageshow', show, { signal });
    globalThis.addEventListener?.(appLeaveEvent, appLeave, { signal });
    const { navigation } = globalThis as { navigation?: EventTarget };
    navigation?.addEventListener('navigate', this.navigated, { signal });
    this.stopWatching = () => controller.abort();
    // A phase can also begin in the background.
    changed();
  }
}
