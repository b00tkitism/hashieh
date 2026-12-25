/**
 * How a page looked to its witness before it was gone: it ran, it had not
 * answered for a moment, or it had not answered for long. `idle` means that no
 * plugin was starting any more.
 */
export type LastSeen = 'running' | 'quiet' | 'frozen' | 'idle';

export type Witness = {
  /** What was seen of pages that are gone, by the name of the page load. */
  earlier: Promise<Map<string, LastSeen>>;
  /** Watch this page, or stop, because nothing is starting any more. */
  watch(active: boolean): void;
  /** Forget the earlier pages. */
  tidy(): void;
};

const tickMs = 500;
/** So many questions in a row that the page did not answer. */
const quietTicks = 3;
const frozenTicks = 8;
/** Start without it if the browser needs longer than this. */
const patienceMs = 1500;

// Each page has a file with one letter: r(unning), q(uiet), f(rozen) or i(dle).
// It has to be a file. Its worker writes that by itself, while WebKit sends
// writes to a database through the page, which may be frozen. It asks the page
// by message, because timers of a page rest while it is hidden, and counts
// questions instead of time, because the computer can sleep.
const script = `
let own, state, missed = 0, timer, active = false, directory;
const earlier = {};
const write = next => {
  if (own && next !== state) {
    state = next;
    own.write(new TextEncoder().encode(next), { at: 0 });
    own.flush();
  }
};
const update = () => {
  clearInterval(timer);
  missed = 0;
  write(active ? 'r' : 'i');
  if (active) {
    timer = setInterval(() => {
      if (missed >= ${quietTicks}) {
        write(missed >= ${frozenTicks} ? 'f' : 'q');
      }
      missed++;
      postMessage(0);
    }, ${tickMs});
  }
};
onmessage = ({ data }) => {
  if (data === 'here') {
    missed = 0;
    if (active) write('r');
  } else if (data === 'tidy') {
    // The file of a page that is still there is locked and stays.
    for (const name in earlier) directory.removeEntry(name).catch(() => {});
  } else {
    active = data === 'watch';
    if (own) update();
  }
};
(async () => {
  const root = await navigator.storage.getDirectory();
  directory = await root.getDirectoryHandle('plugin-starts', { create: true });
  for await (const [name, file] of directory.entries()) {
    try {
      const seen = await (await file.getFile()).text();
      if (seen) earlier[name] = seen;
    } catch {}
  }
  const file = await directory.getFileHandle(name, { create: true });
  own = await file.createSyncAccessHandle();
  update();
  postMessage(earlier);
})().catch(() => postMessage({}));
`;

const meanings: Record<string, LastSeen> = {
  r: 'running',
  q: 'quiet',
  f: 'frozen',
  i: 'idle',
};

/** Watch this page from beside it, where a loop in the page stops nothing. */
export function watchPage(window: string): Witness | undefined {
  if (
    typeof Worker === 'undefined' ||
    !globalThis.navigator?.storage?.getDirectory
  ) {
    return;
  }
  const ready = Promise.withResolvers<Map<string, LastSeen>>();
  const giveUp = () => ready.resolve(new Map());
  try {
    const url = URL.createObjectURL(
      new Blob([script], { type: 'text/javascript' })
    );
    const worker = new Worker(url, { name: window });
    worker.onerror = giveUp;
    worker.onmessage = ({ data }: MessageEvent<Record<string, string> | 0>) => {
      if (data === 0) {
        worker.postMessage('here');
        return;
      }
      URL.revokeObjectURL(url);
      ready.resolve(
        new Map(
          Object.entries(data).map(([name, seen]) => [name, meanings[seen]])
        )
      );
    };
    setTimeout(giveUp, patienceMs);
    return {
      earlier: ready.promise,
      watch: active => worker.postMessage(active ? 'watch' : 'rest'),
      tidy: () => worker.postMessage('tidy'),
    };
  } catch (error) {
    console.warn(
      'Nothing sees whether the app freezes during its start',
      error
    );
    return;
  }
}
