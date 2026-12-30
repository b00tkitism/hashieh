/**
 * What a file tells about one page load: the phases that its plugins were in
 * when it last wrote something.
 */
export type Start = {
  plugins: Record<string, Phase>;
  /**
   * The user or the host ended it: the page was closed or replaced, or it was
   * put away, which lets the system end it at any time.
   */
  left?: 'closed' | 'hidden' | 'host';
  /** It has left this many questions in a row unanswered. */
  frozen?: number;
  /** The page load that this one replaced in the same tab, if known. */
  previous?: string;
  /** Earlier dead or frozen page loads already on disk when this page began. */
  after?: string[];
};
export type Phase = {
  /** Such as `load`, `configure`, `activate` or `views:page`. */
  phase: string;
  /** The approved revision, so that an update starts without a record. */
  approval: string;
  /** Its code is running right now, so nothing else can be at fault. */
  onStack?: boolean;
  /** The phase has returned. Only something it left behind still runs. */
  over?: boolean;
  /** Code asked to load the app again. */
  reloaded?: boolean;
};
/** Another page load, and whether it still is there. */
export type OtherStart = { start?: Start; open: boolean };
/** The new state, and the files that have been dealt with. */
type Changed = { state: object; done?: string[] };
type Change = (state: unknown, others: Map<string, OtherStart>) => Changed;

/** Writes down what a page does. It goes on while the page is frozen. */
export type Witness = {
  note(start: Start): void;
  /** Settles when all notes are written. */
  written(): Promise<void>;
  /**
   * Change the state that all windows share. One window at a time does so.
   */
  change(change: Change): Promise<void>;
};

const tickMs = 500;
/** A page that leaves so many questions in a row unanswered is frozen. */
export const frozenTicks = 8;
/** After so many, the app itself was not only busy. */
export const stuckTicks = 20;
/** Cold desktop starts can take longer than a second to reach the lock. */
const lockTimeoutMs = 2500;
/** Release the lock if the page itself freezes before answering a change. */
const answerTimeoutMs = frozenTicks * tickMs;

/*
 * Files, because they are the only storage that survives the sudden end of a
 * browser: Chromium keeps changes of the local storage in memory for seconds.
 * A write to a file is with the system at once, and the worker makes it even if
 * the page freezes right after its message. A page that is gone has released
 * the lock on its file.
 *
 * The worker asks the page by message, because the timers of a page rest while
 * it is hidden, and counts questions instead of time, because the computer can
 * sleep.
 */
const script = `
const stateFile = 'state.json';
let own, timer, start = { plugins: {} }, missed = 0, after = [];
const answers = new Map();
const put = (file, value) => {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  file.write(bytes, { at: 0 });
  file.truncate(bytes.length);
};
const save = () => {
  try {
    if (!own) return;
    const mergedAfter = after.length
      ? [...new Set([...(start.after ?? []), ...after])]
      : start.after;
    const record = {
      ...start,
      ...(mergedAfter?.length ? { after: mergedAfter } : {}),
      ...(missed >= ${frozenTicks} ? { frozen: missed } : {}),
    };
    put(own, record);
  } catch (error) {
    // Without space on the disk, the last note stays. It accuses nobody.
    console.warn(error);
  }
};
const watch = () => {
  const active = !start.left && Object.keys(start.plugins).length > 0;
  if (active && !timer) {
    timer = setInterval(() => {
      if (missed === ${frozenTicks} || missed === ${stuckTicks}) {
        save();
      }
      missed++;
      postMessage({ alive: true });
    }, ${tickMs});
  } else if (!active) {
    clearInterval(timer);
    timer = undefined;
  }
};
const opened = (async () => {
  const root = await navigator.storage.getDirectory();
  const directory = await root.getDirectoryHandle('plugin-starts', { create: true });
  for (let tries = 1; ; tries++) {
    try {
      const file = await directory.getFileHandle(name, { create: true });
      own = await file.createSyncAccessHandle();
      break;
    } catch (error) {
      // Another window looked at it just now.
      if (tries > 10) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const seen = [];
  for await (const [key, file] of directory.entries()) {
    if (key === name || key === stateFile) continue;
    let open = false;
    try {
      (await file.createSyncAccessHandle()).close();
    } catch {
      open = true;
    }
    try {
      const text = await file.getFile().then(f => f.text());
      const prior = JSON.parse(text);
      const hasPlugins =
        !!prior?.plugins &&
        typeof prior.plugins === 'object' &&
        Object.keys(prior.plugins).length > 0;
      if ((!open && hasPlugins) || (open && (prior?.frozen ?? 0) >= ${frozenTicks})) {
        seen.push(key);
      }
    } catch {}
  }
  after = seen;
  save();
  return directory;
})();
opened.catch(() => {});
const change = async id => {
  const directory = await opened;
  const signal = AbortSignal.timeout(${lockTimeoutMs});
  await navigator.locks.request('affine:plugin-starts', { signal }, async () => {
    const others = {};
    let saved;
    for await (const [key, file] of directory.entries()) {
      if (key === name) continue;
      let open = false;
      try {
        if (key !== stateFile) (await file.createSyncAccessHandle()).close();
      } catch {
        open = true;
      }
      const text = await file.getFile().then(file => file.text()).catch(() => '');
      if (key === stateFile) saved = text;
      else others[key] = { text, open };
    }
    const answer = new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        answers.delete(id);
        reject(new Error('Page did not answer'));
      }, ${answerTimeoutMs});
      answers.set(id, { resolve, reject, deadline });
    });
    postMessage({ id, saved, others });
    const { state, done = [] } = await answer;
    const file = await (
      await directory.getFileHandle(stateFile, { create: true })
    ).createSyncAccessHandle();
    try {
      put(file, state);
      file.flush();
    } finally {
      file.close();
    }
    for (const key of done) {
      // Not that of a page that is still there, which holds it.
      await directory.removeEntry(key).catch(() => {});
    }
  });
};
onmessage = ({ data }) => {
  if ('answer' in data || 'error' in data) {
    const pending = answers.get(data.id);
    answers.delete(data.id);
    if (pending) {
      clearTimeout(pending.deadline);
      if ('error' in data) pending.reject(new Error(data.error || 'Change failed'));
      else pending.resolve(data.answer);
    }
  } else if (data.change) {
    change(data.id).then(
      () => postMessage({ id: data.id, done: true }),
      error => postMessage({ id: data.id, error: String(error) })
    );
  } else if (data.id) {
    opened.then(
      () => postMessage({ id: data.id, done: true }),
      error => postMessage({ id: data.id, error: String(error) })
    );
  } else {
    const thawed = missed >= ${frozenTicks};
    missed = 0;
    if (data.start) start = data.start;
    if (data.start || thawed) save();
    watch();
  }
};
`;

type Answer = {
  id: number;
  alive?: boolean;
  done?: boolean;
  error?: string;
  saved?: string;
  others?: Record<string, { text: string; open: boolean }>;
};
type Request = PromiseWithResolvers<void> & { change?: Change };

function parse(text = ''): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Cut off while it was written, which says nothing.
    return;
  }
}

function isStart(value: unknown): value is Start {
  const { plugins } = (value ?? {}) as Partial<Start>;
  return !!plugins && typeof plugins === 'object';
}

/** Watch this page from beside it, where a loop in the page stops nothing. */
export function watchPage(window: string): Witness | undefined {
  if (
    typeof Worker === 'undefined' ||
    !globalThis.navigator?.locks ||
    !navigator.storage?.getDirectory
  ) {
    return;
  }
  const requests = new Map<number, Request>();
  let last = 0;
  let failure: Error | undefined;
  let worker: Worker;
  try {
    const url = URL.createObjectURL(
      new Blob([script], { type: 'text/javascript' })
    );
    worker = new Worker(url, { name: window });
  } catch (error) {
    console.warn(error);
    return;
  }
  function ask(change?: Change) {
    if (failure) {
      return Promise.reject(failure);
    }
    const id = ++last;
    const request = { ...Promise.withResolvers<void>(), change };
    requests.set(id, request);
    worker.postMessage({ id, change: !!change });
    return request.promise;
  }
  worker.onerror = ({ message }) => {
    failure = new Error(message || 'The worker did not start');
    requests.forEach(({ reject }) => reject(failure));
    requests.clear();
  };
  worker.onmessage = ({ data }: MessageEvent<Answer>) => {
    const { id, alive, done, error, saved, others = {} } = data;
    const request = requests.get(id);
    if (alive) {
      worker.postMessage({});
    } else if (done || 'error' in data) {
      requests.delete(id);
      if ('error' in data) {
        request?.reject(new Error(error || 'Witness failed'));
      } else {
        request?.resolve();
      }
    } else if (request?.change) {
      const starts = Object.entries(others).map(([name, { text, open }]) => {
        const start = parse(text);
        return [
          name,
          { open, start: isStart(start) ? start : undefined },
        ] as const;
      });
      try {
        const answer = request.change(parse(saved), new Map(starts));
        worker.postMessage({ id, answer });
      } catch (error) {
        worker.postMessage({
          id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };
  return {
    note: start => worker.postMessage({ start }),
    written: () => ask(),
    change: ask,
  };
}
