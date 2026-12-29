import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import * as Y from 'yjs';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const minute = 60_000;
const code = expected => error => {
  assert.equal(error.name, 'PluginError');
  assert.equal(error.code, expected);
  return true;
};

/** Web Locks for several windows. A window that is gone drops its locks. */
function browser() {
  const queues = new Map();
  const grant = name => {
    const [next] = queues.get(name) ?? [];
    if (!next || next.held) {
      return;
    }
    next.held = true;
    next.run();
  };
  const remove = (name, request) => {
    queues.set(
      name,
      queues.get(name).filter(item => item !== request)
    );
    grant(name);
  };
  return function window(options = {}) {
    const mine = new Set();
    const locks = {
      request(name, options, callback = options) {
        const { signal, ifAvailable } = options;
        return new Promise((resolve, reject) => {
          signal?.throwIfAborted();
          assert(!(signal && ifAvailable), 'Browsers refuse both together');
          if (ifAvailable && queues.get(name)?.length) {
            resolve(callback(null));
            return;
          }
          const request = {
            held: false,
            run() {
              signal?.removeEventListener('abort', abort);
              const work = Promise.resolve().then(() => callback({ name }));
              work
                .catch(() => {})
                .then(() => {
                  drop();
                  work.then(resolve, reject);
                });
            },
          };
          const drop = () => {
            mine.delete(drop);
            remove(name, request);
          };
          const abort = () => {
            drop();
            reject(signal.reason);
          };
          signal?.addEventListener('abort', abort, { once: true });
          mine.add(drop);
          queues.set(name, [...(queues.get(name) ?? []), request]);
          grant(name);
        });
      },
    };
    const target = new EventTarget();
    target.navigator = { onLine: true, ...(!options.insecure && { locks }) };
    const tell = (...types) =>
      types.forEach(type => target.dispatchEvent(new Event(type)));
    const view = {
      target,
      gone: false,
      tell,
      /** The page ends without any notice, or was frozen until then. */
      crash() {
        view.gone = true;
        [...mine].forEach(drop => drop());
      },
      /** Closing or reloading it. */
      close() {
        tell('beforeunload', 'pagehide');
        view.crash();
      },
    };
    return view;
  };
}

const workspace = name => ({
  id: name,
  rootYDoc: new Y.Doc(),
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
  engine: {},
});

/** A schedule that still waits keeps its whole app in the memory. */
const opened = [];
afterEach(() => {
  opened.splice(0).forEach(({ binding }) => binding.set(undefined));
});

async function open(window, storage, name = 'notes', options) {
  const { Host } = await loadModule('../src/host.ts', {
    globalThis: window.target,
    navigator: window.target.navigator,
    document: window.target.document,
  });
  const runtime = new Host({
    // A page that is gone writes nothing, but here its code goes on. Without
    // keys, the guard for crashes during the start does not wait on the clock.
    storage: {
      getItem: key => storage.getItem(key),
      setItem: (key, value) => window.gone || storage.setItem(key, value),
      removeItem: key => window.gone || storage.removeItem(key),
    },
    version: '0.27.5',
    platform: 'web',
    modules: {},
    ...options,
  });
  opened.push(runtime);
  if (!options?.dataStorage) {
    runtime.account = 'user';
  }
  if (name) {
    runtime.binding.set(workspace(name));
  }
  const platforms = ['web', 'desktop'];
  await runtime.load([fixture(id, { platforms }, { activate: ctx => ctx })]);
  await runtime.start();
  return { runtime, ctx: await runtime.activate(id) };
}

const flush = async () => {
  for (let i = 0; i < 30; i++) {
    await new Promise(setImmediate);
  }
};
function clock(t, now = 1e12) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  t.mock.method(console, 'error', () => {});
  return async ms => {
    await flush();
    for (let left = ms; left > 0; left -= 10_000) {
      t.mock.timers.tick(Math.min(left, 10_000));
      await flush();
    }
    t.mock.timers.tick(0);
    await flush();
  };
}

test('a published page cannot take a workspace lock or run its schedule', async t => {
  const pass = clock(t);
  const { runtime, ctx } = await open(browser()(), memory());
  runtime.binding.set(
    {
      ...workspace('notes'),
      openOptions: { isSharedMode: true },
    },
    'shared',
    true
  );
  const runs = [];
  ctx.tasks.every('collect', { minutes: 1, runOnStart: true }, () =>
    runs.push('run')
  );
  await pass(minute * 2);
  assert.deepEqual(runs, []);
  await assert.rejects(
    ctx.tasks.exclusive('collect', () => runs.push('lock')),
    code('permission_denied')
  );
  runtime.binding.set(workspace('notes'));
  await pass(0);
  assert.deepEqual(runs, ['run']);
});

test('one window runs a schedule, and the next takes over when it closes', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const views = [window(), window()];
  const runs = [];
  const contexts = [];
  for (const [index, view] of views.entries()) {
    const { ctx, runtime } = await open(view, storage);
    contexts.push({ ctx, runtime });
    ctx.tasks.every('sync', { minutes: 10 }, () => runs.push(index));
    await pass(0);
  }
  assert.deepEqual(runs, []);
  await pass(21 * minute);
  assert.deepEqual(runs, [0, 0]);
  views[0].close();
  await contexts[0].runtime.enable(id, false);
  await pass(2 * minute);
  assert.deepEqual(runs, [0, 0], 'the time of the last run is shared');
  await pass(9 * minute);
  assert.deepEqual(runs, [0, 0, 1]);
});

test('disabling the plugin or closing the workspace hands the schedule over', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const runs = [];
  const views = [];
  for (const index of [0, 1, 2]) {
    const view = await open(window(), storage);
    view.ctx.tasks.every('sync', { minutes: 5 }, () => runs.push(index));
    views.push(view);
    await pass(0);
  }
  await views[0].runtime.enable(id, false);
  await pass(6 * minute);
  assert.deepEqual(runs, [1]);
  views[1].runtime.binding.set(workspace('other'));
  await pass(11 * minute);
  assert.deepEqual(runs.sort(), [1, 1, 1, 2, 2]);
});

test('a run that became due while the app was closed starts after it opens', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  let runs = 0;
  const start = async options => {
    const view = window();
    const { ctx, runtime } = await open(view, storage);
    ctx.tasks.every('daily', { minutes: 1440, ...options }, () => runs++);
    await pass(minute);
    await runtime.enable(id, false);
    await flush();
  };
  await start();
  assert.equal(runs, 0);
  await pass(1000 * minute);
  await start();
  assert.equal(runs, 0);
  await pass(440 * minute);
  await start();
  assert.equal(runs, 1);
  await start();
  assert.equal(runs, 1);
  await start({ runOnStart: true });
  assert.equal(runs, 2);
});

test('runs never overlap, also after a time limit that the work ignores', async t => {
  const pass = clock(t);
  const { ctx } = await open(browser()(), memory());
  const gates = [];
  const signals = [];
  ctx.tasks.every('slow', { minutes: 1, timeoutMs: 30_000 }, signal => {
    signals.push(signal);
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  });
  await pass(30 * minute);
  assert.equal(gates.length, 1);
  assert.equal(signals[0].reason.code, 'timeout');
  gates[0].resolve();
  await pass(2 * minute);
  assert.equal(gates.length, 2);
});

test('failures are retried ever more slowly, and respect retryAfterMs', async t => {
  const pass = clock(t);
  const { ctx } = await open(browser()(), memory());
  const times = [];
  let failure = () => new Error('server down');
  const first = Date.now();
  ctx.tasks.every('sync', { minutes: 60 }, () => {
    times.push((Date.now() - first) / minute);
    throw failure();
  });
  await pass(100 * minute);
  // The clock of this test moves in steps of ten seconds.
  const gaps = times.map((time, i) => Math.floor(time - (times[i - 1] ?? 0)));
  assert.deepEqual(gaps, [60, 5, 10, 20]);
  assert.match(console.error.mock.calls[0].arguments[0], /sync failed/);
  times.length = 0;
  failure = () =>
    Object.assign(new Error('slow down'), {
      name: 'PluginError',
      code: 'busy',
      retryAfterMs: 300 * minute,
    });
  await pass(300 * minute);
  assert.deepEqual(times.map(Math.floor), [135]);
});

test('a window that dies during a run does not make the next one repeat it at once', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const view = window();
  const { ctx } = await open(view, storage);
  let runs = 0;
  ctx.tasks.every('sync', { minutes: 60 }, () => {
    runs++;
    return new Promise(() => {});
  });
  await pass(61 * minute);
  assert.equal(runs, 1);
  view.crash();
  const next = await open(window(), storage);
  next.ctx.tasks.every('sync', { minutes: 60 }, () => runs++);
  await pass(3 * minute);
  assert.equal(runs, 1);
  await pass(3 * minute);
  assert.equal(runs, 2);
});

/** A run that goes on until its gate opens, whatever its signal says. */
function slowRuns() {
  const state = { starts: 0, active: 0, most: 0, gates: [] };
  const run = async () => {
    state.starts++;
    state.most = Math.max(state.most, ++state.active);
    const gate = Promise.withResolvers();
    state.gates.push(gate);
    try {
      await gate.promise;
    } finally {
      state.active--;
    }
  };
  return Object.assign(state, { run });
}

test('an interrupted run is due again', async t => {
  const pass = clock(t);
  const { ctx, runtime } = await open(browser()(), memory());
  let runs = 0;
  ctx.tasks.every('sync', { minutes: 60 }, signal => {
    runs++;
    return runs === 1
      ? new Promise((_, reject) => {
          signal.onabort = () => reject(signal.reason);
        })
      : undefined;
  });
  await pass(61 * minute);
  assert.equal(runs, 1);
  runtime.binding.set();
  await flush();
  runtime.binding.set(workspace('notes'));
  await pass(minute);
  assert.equal(runs, 2);
});

for (const insecure of [false, true]) {
  test(`an interrupted run that goes on is not overlapped or repeated ${insecure ? 'without' : 'with'} Web Locks`, async t => {
    const pass = clock(t);
    const window = browser();
    const storage = memory();
    const views = [await open(window({ insecure }), storage)];
    if (!insecure) {
      views.push(await open(window(), storage));
    }
    const slow = slowRuns();
    for (const { ctx } of views) {
      ctx.tasks.every('sync', { minutes: 60 }, slow.run);
      await pass(0);
    }
    await pass(61 * minute);
    const [{ runtime }] = views;
    runtime.binding.set(workspace('other'));
    await pass(minute);
    runtime.binding.set(workspace('notes'));
    await pass(20 * minute);
    assert.deepEqual([slow.starts, slow.most], [1, 1]);
    slow.gates[0].resolve();
    await pass(50 * minute);
    assert.equal(slow.starts, 1, 'the work was done');
    await pass(11 * minute);
    assert.deepEqual([slow.starts, slow.most], [2, 1]);
  });
}

test('work past its time limit keeps its lock when the workspace closes', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const slow = slowRuns();
  const views = [await open(window(), storage), await open(window(), storage)];
  for (const { ctx } of views) {
    ctx.tasks.every('sync', { minutes: 5, timeoutMs: 1000 }, slow.run);
    await pass(0);
  }
  await pass(6 * minute);
  views[0].runtime.binding.set();
  await pass(30 * minute);
  assert.deepEqual([slow.starts, slow.most], [1, 1]);
  slow.gates[0].resolve();
  await pass(4 * minute);
  assert.equal(slow.starts, 1, 'too slow counts as failed');
  await pass(2 * minute);
  assert.deepEqual([slow.starts, slow.most], [2, 1]);
});

test('an interrupted run that a service refused still waits as asked', async t => {
  const pass = clock(t);
  const { ctx, runtime } = await open(browser()(), memory());
  const slow = slowRuns();
  ctx.tasks.every('sync', { minutes: 60 }, slow.run);
  await pass(61 * minute);
  runtime.binding.set();
  await flush();
  slow.gates[0].reject(
    Object.assign(new Error('slow down'), { retryAfterMs: 300 * minute })
  );
  await flush();
  runtime.binding.set(workspace('notes'));
  await pass(299 * minute);
  assert.equal(slow.starts, 1);
  await pass(2 * minute);
  assert.equal(slow.starts, 2);
});

test('an interrupted run that ends later does not touch what replaced its state', async t => {
  const pass = clock(t);
  const storage = memory();
  const { ctx, runtime } = await open(browser()(), storage);
  const slow = slowRuns();
  ctx.tasks.every('sync', { minutes: 60 }, slow.run);
  await pass(61 * minute);
  runtime.binding.set();
  const key = `plugin:${id}:device`;
  assert.match(storage.getItem(key), /schedule:notes:sync/);
  storage.removeItem(key);
  slow.gates[0].resolve();
  await flush();
  assert.equal(storage.getItem(key), null);
});

test('a schedule goes on after a clock that was ahead is corrected', async t => {
  const start = 1e12;
  const year = 365 * 24 * 60 * minute;
  for (const failing of [false, true]) {
    const storage = memory();
    const window = browser();
    let pass = clock(t, start + year);
    const early = window();
    const { ctx } = await open(early, storage);
    let runs = 0;
    const run = () => {
      runs++;
      if (failing) {
        throw new Error('server down');
      }
    };
    ctx.tasks.every('sync', { minutes: 10 }, run);
    await pass(failing ? 11 * minute : 0);
    early.close();
    t.mock.timers.reset();
    runs = 0;
    pass = clock(t, start);
    const next = await open(window(), storage);
    next.ctx.tasks.every('sync', { minutes: 10 }, run);
    await pass(95 * minute);
    assert(runs >= (failing ? 3 : 8), `${runs} runs, failing: ${failing}`);
    t.mock.timers.reset();
  }
});

test('schedules that wait for tasks do not block each other', async t => {
  const pass = clock(t);
  const { ctx } = await open(browser()(), memory());
  const done = [];
  for (const name of ['mail', 'calendar', 'news']) {
    ctx.tasks.every(name, { minutes: 15 }, async () => {
      await ctx.tasks.run(`${name}.index`, () => done.push(name));
    });
  }
  await pass(16 * minute);
  assert.deepEqual(done.sort(), ['calendar', 'mail', 'news']);
  assert.deepEqual(ctx.diagnostics.snapshot().tasks, []);
});

test('a schedule runs while tasks use every slot and place in the queue', async t => {
  const pass = clock(t);
  const { ctx } = await open(browser()(), memory());
  let runs = 0;
  ctx.tasks.every('sync', { minutes: 5 }, () => runs++);
  for (const count of [2, 64]) {
    for (let i = 0; i < count; i++) {
      ctx.tasks.run('stuck', () => new Promise(() => {})).catch(() => {});
    }
    await pass(0);
  }
  await pass(6 * minute);
  assert.equal(runs, 1);
  const { running, queued } = ctx.diagnostics.snapshot();
  assert.deepEqual([running, queued], [2, 64]);
});

test('runOnStart does not depend on how busy the page is at the start', async () => {
  const { ctx } = await open(browser()(), memory());
  const { promise: ran, resolve } = Promise.withResolvers();
  const schedule = ctx.tasks.every(
    'sync',
    { minutes: 60, runOnStart: true },
    () => resolve(true)
  );
  const end = performance.now() + 1200;
  while (performance.now() < end);
  setTimeout(resolve, 5000, false);
  assert(await ran);
  schedule.dispose();
});

test('runOnStart runs again at once after a restart in the same window, not in a second one', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const { ctx, runtime } = await open(window(), storage);
  const runs = [];
  const options = { minutes: 60, runOnStart: true };
  ctx.tasks.every('sync', options, () => runs.push(1));
  await pass(0);
  const second = await open(window(), storage);
  second.ctx.tasks.every('sync', options, () => runs.push(2));
  await pass(minute);
  assert.deepEqual(runs, [1]);
  await second.runtime.enable(id, false);
  // Without a pause between closing and opening.
  runtime.binding.set();
  runtime.binding.set(workspace('notes'));
  await pass(0);
  assert.deepEqual(runs, [1, 1]);
});

test('runOnStart does not repeat a failure before it is due', async t => {
  const pass = clock(t);
  const { ctx, runtime } = await open(browser()(), memory());
  let runs = 0;
  const reopen = async () => {
    runtime.binding.set(workspace('other'));
    await pass(0);
    runtime.binding.set(workspace('notes'));
    await pass(0);
  };
  ctx.tasks.every('sync', { minutes: 60, runOnStart: true }, () => {
    if (ctx.workspaces.current.id === 'other') {
      return;
    }
    if (++runs === 1) {
      throw Object.assign(new Error('slow down'), {
        retryAfterMs: 300 * minute,
      });
    }
  });
  await pass(0);
  for (let i = 0; i < 5; i++) {
    await reopen();
  }
  assert.equal(runs, 1);
  await pass(300 * minute);
  assert.equal(runs, 2, 'as asked');
  await reopen();
  assert.equal(runs, 3, 'after a success it runs at each start');
});

test('runOnStart runs again at once after the app was closed during a run', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const options = { minutes: 60, runOnStart: true };
  for (let start = 1; start <= 6; start++) {
    const view = window();
    const { ctx } = await open(view, storage);
    let runs = 0;
    ctx.tasks.every('sync', options, () => {
      runs++;
      return new Promise(() => {});
    });
    await pass(0);
    assert.equal(runs, 1, `start ${start}`);
    view.close();
  }
  const { ctx, runtime } = await open(window(), storage);
  const times = [];
  const first = Date.now();
  ctx.tasks.every('sync', options, () => {
    times.push(Math.floor((Date.now() - first) / minute));
    throw new Error('server down');
  });
  await pass(16 * minute);
  assert.deepEqual(times, [0, 5, 15], 'only failures make it wait longer');
  runtime.binding.set();
  runtime.binding.set(workspace('notes'));
  await pass(minute);
  assert.equal(times.length, 3);
});

for (const end of ['close', 'crash']) {
  test(`a schedule that is cut off again and again does not wait ever longer, after each ${end}`, async t => {
    const pass = clock(t);
    const window = browser();
    const storage = memory();
    let runs = 0;
    for (let start = 0; start < 6; start++) {
      const view = window();
      const { ctx } = await open(view, storage);
      ctx.tasks.every('sync', { minutes: 60 }, () => {
        runs++;
        return new Promise(() => {});
      });
      await pass(start ? 6 * minute : 61 * minute);
      view[end]();
    }
    assert.equal(runs, 6);
  });
}

// A page that goes away ends its requests with an error while its code still
// runs. 'cut' stands for that, and a number for the wait for the new page.
const departures = {
  Chromium: ['beforeunload', 'pagehide', 'cut'],
  WebKit: ['beforeunload', 'cut', 30_000, 'pagehide'],
  'Safari on iOS': ['cut', 3000, 'pagehide'],
};
for (const [name, steps] of Object.entries(departures)) {
  test(`a request that ends because the page is reloaded is no failure in ${name}`, async t => {
    const pass = clock(t);
    const window = browser();
    const storage = memory();
    const reload = async (view, cut) => {
      for (const step of steps) {
        if (step === 'cut') {
          cut(new TypeError('Failed to fetch'));
        } else if (typeof step === 'string') {
          view.tell(step);
        }
        await pass(typeof step === 'number' ? step : 0);
      }
      view.crash();
    };
    for (const runOnStart of [true, false]) {
      storage.removeItem(`plugin:${id}:device`);
      for (let start = 0; start < 6; start++) {
        const view = window();
        const { ctx } = await open(view, storage);
        const requests = [];
        ctx.tasks.every('sync', { minutes: 60, runOnStart }, () => {
          const { promise, reject } = Promise.withResolvers();
          requests.push(reject);
          return promise;
        });
        await pass(runOnStart ? 0 : start ? 6 * minute : 61 * minute);
        assert.equal(requests.length, 1, `${start}, ${runOnStart}`);
        await reload(view, requests[0]);
      }
    }
  });
}

test('a failure just before a reload is still a failure', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const options = { minutes: 60, runOnStart: true };
  const times = [];
  const start = Date.now();
  const run = view => {
    if (!view.gone) {
      times.push(Math.floor((Date.now() - start) / minute));
    }
    throw new Error('server down');
  };
  for (let i = 0; i < 3; i++) {
    const view = window();
    const { ctx } = await open(view, storage);
    ctx.tasks.every('sync', options, () => run(view));
    await pass(1000);
    view.tell('beforeunload');
    await pass(0);
    view.close();
  }
  assert.deepEqual(times, [0]);

  // The user is asked about unsaved work and stays. The work goes on.
  const view = window();
  const { ctx } = await open(view, storage);
  ctx.tasks.every('sync', options, () => {
    view.tell('beforeunload');
    run(view);
  });
  await pass(17 * minute);
  assert.deepEqual(times, [0, 5, 15]);
  view.close();
  const last = window();
  const next = await open(last, storage);
  next.ctx.tasks.every('sync', options, () => run(last));
  await pass(10 * minute);
  assert.deepEqual(times, [0, 5, 15], 'it was saved as a failure');
});

test('a run that takes the page down is not repeated at every start', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const starts = [];
  const start = async (leave, work = () => new Promise(() => {})) => {
    const view = window();
    const { ctx } = await open(view, storage);
    let runs = 0;
    ctx.tasks.every('sync', { minutes: 60, runOnStart: true }, () => {
      runs++;
      return work();
    });
    await pass(0);
    starts.push(runs);
    await leave(view);
  };
  const crash = view => view.crash();
  for (let i = 0; i < 5; i++) {
    await start(crash);
  }
  // Once can be a coincidence, such as an empty battery.
  assert.deepEqual(starts, [1, 1, 0, 0, 0]);
  await start(async view => {
    await pass(6 * minute);
    view.crash();
  });
  await start(crash);
  assert.deepEqual(starts.splice(0), [1, 1, 0, 0, 0, 0, 0]);

  // A run that ends clears the suspicion.
  const later = async view => {
    await pass(6 * minute);
    view.close();
  };
  await start(later, () => {});
  for (let i = 0; i < 3; i++) {
    await start(crash);
  }
  assert.deepEqual(starts, [0, 1, 1, 0]);
});

test('a page that the system ends in the background did not crash', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  for (let start = 0; start < 5; start++) {
    const view = window();
    const page = new EventTarget();
    page.visibilityState = 'visible';
    // Lit, which the host loads, asks for one as soon as it sees a document.
    page.createTreeWalker = () => ({});
    view.target.document = page;
    const { ctx } = await open(view, storage);
    let runs = 0;
    ctx.tasks.every('sync', { minutes: 60, runOnStart: true }, () => {
      runs++;
      return new Promise(() => {});
    });
    await pass(0);
    assert.equal(runs, 1, `start ${start}`);
    page.visibilityState = 'hidden';
    page.dispatchEvent(new Event('visibilitychange'));
    view.crash();
  }
});

test('a run past its time limit has failed, also if the app closes before it ends', async t => {
  const pass = clock(t);
  const window = browser();
  const storage = memory();
  const options = { minutes: 60, runOnStart: true, timeoutMs: 30_000 };
  const view = window();
  const { ctx } = await open(view, storage);
  const slow = slowRuns();
  ctx.tasks.every('sync', options, slow.run);
  await pass(minute);
  view.close();
  const next = await open(window(), storage);
  let runs = 0;
  next.ctx.tasks.every('sync', options, () => runs++);
  await pass(3 * minute);
  assert.equal(runs, 0);
  await pass(3 * minute);
  assert.equal(runs, 1);
});

test('a run that ends after a switch to another account is recorded for its own', async t => {
  const pass = clock(t);
  const map = new Map();
  const localStorage = {
    get length() {
      return map.size;
    },
    key: index => [...map.keys()][index] ?? null,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: key => map.delete(key),
  };
  const { accountStorage } = await loadModule('../src/startup.ts', {
    localStorage,
  });
  const { ctx, runtime } = await open(browser()(), accountStorage(), null, {
    platform: 'desktop',
    dataStorage: accountStorage(),
  });
  // Native apps keep the data of each account apart, as accounts.ts does.
  const show = (name, account) => {
    runtime.setDataAccount(account);
    runtime.binding.set(workspace(name));
  };
  const slow = slowRuns();
  const seen = [];
  ctx.tasks.every('sync', { minutes: 1440 }, signal => {
    seen.push(ctx.workspaces.current.id);
    return slow.run(signal);
  });
  const key = account => `extensions:${account}:plugin:${id}:device`;
  show('cloud', 'alice');
  await pass(1441 * minute);
  assert.deepEqual(seen, ['cloud']);
  show('offline', 'local');
  await pass(minute);
  slow.gates[0].resolve();
  await flush();
  const { 'schedule:cloud:sync': state } = JSON.parse(map.get(key('alice')));
  assert.deepEqual([state.failures, state.waitMs], [0, 0]);
  assert.doesNotMatch(map.get(key('local')), /cloud/);
  show('cloud', 'alice');
  await pass(1430 * minute);
  assert.deepEqual(seen, ['cloud'], 'the work was done');
  await pass(11 * minute);
  assert.deepEqual(seen, ['cloud', 'cloud']);

  // Work that stops because of the switch is due when the account is back.
  show('offline', 'local');
  slow.gates[1].reject(new DOMException('Stopped', 'AbortError'));
  await flush();
  show('cloud', 'alice');
  await pass(0);
  assert.deepEqual(seen, ['cloud', 'cloud', 'cloud']);
});

test('a schedule can wait for a connection, and each workspace has its own', async t => {
  const pass = clock(t);
  const view = browser()();
  const { ctx, runtime } = await open(view, memory(), null);
  const seen = [];
  ctx.tasks.every(
    'sync',
    { minutes: 5, runOnStart: true, requiresOnline: true },
    () => seen.push(ctx.workspaces.current.id)
  );
  await pass(20 * minute);
  assert.deepEqual(seen, []);
  view.target.navigator.onLine = false;
  runtime.binding.set(workspace('one'));
  await pass(20 * minute);
  assert.deepEqual(seen, []);
  view.target.navigator.onLine = true;
  view.target.dispatchEvent(new Event('online'));
  await pass(0);
  assert.deepEqual(seen, ['one']);
  runtime.binding.set(workspace('two'));
  await pass(0);
  assert.deepEqual(seen, ['one', 'two']);
});

test('disposing stops a schedule and frees its name', async t => {
  const pass = clock(t);
  const { ctx } = await open(browser()(), memory());
  const { resources } = ctx.diagnostics.snapshot();
  const add = fn => ctx.tasks.every('sync', { minutes: 1 }, fn);
  const schedule = add(assert.fail);
  assert.throws(() => add(() => {}), code('invalid'));
  assert.equal(ctx.diagnostics.snapshot().resources.schedule, 1);
  schedule.dispose();
  assert.deepEqual(ctx.diagnostics.snapshot().resources, resources);
  let runs = 0;
  add(() => runs++);
  await pass(2 * minute);
  assert.equal(runs, 1);
  for (const options of [{ minutes: 0 }, { minutes: NaN }, { minutes: '5' }]) {
    assert.throws(
      () => ctx.tasks.every('other', options, () => {}),
      code('invalid')
    );
  }
  assert.throws(
    () => ctx.tasks.every('not a name', { minutes: 1 }, () => {}),
    code('invalid')
  );
});

test('a full device does not turn a schedule into a busy loop', async t => {
  const pass = clock(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const storage = memory();
  const { ctx } = await open(browser()(), storage);
  storage.setItem = () => {
    throw new DOMException('full', 'QuotaExceededError');
  };
  let runs = 0;
  ctx.tasks.every('sync', { minutes: 10 }, () => runs++);
  await pass(35 * minute);
  assert.equal(runs, 3);
  assert(warn.mock.callCount() > 0);
});

for (const insecure of [false, true]) {
  test(`exclusive work waits its turn ${insecure ? 'without' : 'with'} Web Locks`, async () => {
    const window = browser();
    const storage = memory();
    const one = await open(window({ insecure }), storage);
    const two = insecure ? one : await open(window(), storage, 'other');
    const gate = Promise.withResolvers();
    const order = [];
    const options = { scope: 'account' };
    const first = one.ctx.tasks.exclusive(
      'token',
      async () => {
        order.push('first');
        await gate.promise;
        order.push('first done');
        return 1;
      },
      options
    );
    const stop = new AbortController();
    const cancelled = two.ctx.tasks.exclusive('token', assert.fail, {
      ...options,
      signal: stop.signal,
    });
    const second = two.ctx.tasks.exclusive(
      'token',
      () => order.push('second'),
      options
    );
    const other = two.ctx.tasks.exclusive('token', () => 'other workspace');
    await flush();
    stop.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    assert.equal(await other, 'other workspace');
    assert.deepEqual(order, ['first']);
    gate.resolve();
    assert.equal(await first, 1);
    await second;
    assert.deepEqual(order, ['first', 'first done', 'second']);
    await assert.rejects(
      one.ctx.tasks.exclusive('token', () => {
        throw new Error('mine');
      }),
      /mine/
    );
    assert.equal(await one.ctx.tasks.exclusive('token', () => 2), 2);
  });
}

test('exclusive needs a workspace unless it covers the account', async () => {
  const { ctx, runtime } = await open(browser()(), memory(), null);
  await assert.rejects(ctx.tasks.exclusive('a', assert.fail), code('closed'));
  await assert.rejects(
    ctx.tasks.exclusive('a', assert.fail, { scope: 'device' }),
    code('invalid')
  );
  const stopped = ctx.tasks.exclusive('a', () => new Promise(() => {}), {
    scope: 'account',
  });
  const result = assert.rejects(stopped, { name: 'AbortError' });
  await runtime.enable(id, false);
  await result;
});
