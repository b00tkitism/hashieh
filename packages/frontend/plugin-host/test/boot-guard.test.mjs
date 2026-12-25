import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
  page as createPage,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const onStartup = { activation: ['onStartup'] };
const other = 'org.example.other';
const tier = { tier: 'internals', engines: { affine: '~0.27.5' } };

/** The windows that share a storage, and what each one sees of the others. */
function windows() {
  const alive = new Set();
  return {
    alive,
    page: (changes = {}) =>
      createPage({
        others: async () => new Set(alive),
        stay: async name => {
          alive.add(name);
          return () => alive.delete(name);
        },
        witness: saw(() => 'frozen'),
        ...changes,
      }),
  };
}

/** A witness that says how it last saw each page. */
const saw = seen => () => ({
  earlier: Promise.resolve({ get: seen }),
  watch() {},
  tidy() {},
});

const forever = () => new Promise(() => {});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => wait(100);
/** How many windows have a marker for the plugin. */
const markers = (storage, key = id) =>
  storage
    .keys()
    .filter(
      name =>
        name.startsWith('starting:') && JSON.parse(storage.getItem(name))[key]
    ).length;
/** The storage as one page sees it. After its end it changes nothing more. */
function pageStorage(storage) {
  let open = true;
  return {
    isOpen: () => open,
    end() {
      open = false;
    },
    storage: {
      ...storage,
      setItem: (...args) => open && storage.setItem(...args),
      removeItem: key => open && storage.removeItem(key),
    },
  };
}

/** What is stored when a page ends here, whatever it does afterwards. */
const snapshot = storage => {
  const saved = storage.keys().map(key => [key, storage.getItem(key)]);
  return () => {
    storage.keys().forEach(key => storage.removeItem(key));
    saved.forEach(([key, value]) => storage.setItem(key, value));
  };
};

test('a plugin whose start never ends is off at the third launch, and only that one', async () => {
  for (const phase of ['load', 'configure', 'activate']) {
    const storage = memory();
    const { alive, page } = windows();
    const started = [];
    let own;
    const crash = () => {
      own.end();
      return phase === 'configure' ? undefined : forever();
    };
    const broken = () => {
      const plugin = {
        activate: () => started.push(id),
        ...(phase === 'load' ? {} : { [phase]: crash }),
      };
      const source = fixture(id, { ...tier, ...onStartup }, plugin);
      return phase === 'load' ? { ...source, load: crash } : source;
    };
    const healthy = key =>
      fixture(key, onStartup, { activate: () => started.push(key) });
    const launch = async () => {
      own = pageStorage(storage);
      const runtime = createHost({
        storage: own.storage,
        page: page(),
        timeout: 3000,
      });
      const sources = [healthy(dependencyId), broken(), healthy(other)];
      runtime
        .load(sources)
        .then(() => runtime.start())
        .catch(assert.fail);
      await tick();
      return runtime;
    };
    for (let start = 1; start <= 2; start++) {
      const runtime = await launch();
      assert.notEqual(runtime.entries.get(id).status, 'disabled');
      assert.equal(markers(storage), 1, phase);
      alive.clear();
    }
    started.length = 0;
    const runtime = await launch();
    const entry = runtime.entries.get(id);
    assert.equal(entry.status, 'disabled', phase);
    assert.match(entry.reason, /twice/);
    assert.deepEqual(started.sort(), [dependencyId, other].sort());
    assert.equal(entry.source.enabled, true);
    assert.equal(Number(storage.getItem(`plugin:${id}:failures`)), 0);
  }
});

test('plugins that started at the same time as a broken one are cleared again', async () => {
  const storage = memory();
  const { alive, page } = windows();
  const gate = Promise.withResolvers();
  const running = [];
  let most = 0;
  const slow = wait => ({
    async activate() {
      running.push(1);
      most = Math.max(most, running.length);
      await wait();
      running.pop();
    },
  });
  const launch = async (waitForOthers, broken = forever) => {
    const runtime = createHost({ storage, page: page(), timeout: 3000 });
    await runtime.load([
      fixture(dependencyId, onStartup, slow(waitForOthers)),
      fixture(id, onStartup, slow(broken)),
      fixture(other, onStartup, slow(waitForOthers)),
    ]);
    const started = runtime.start();
    await tick();
    alive.clear();
    return { runtime, started };
  };
  // All three were still starting when the page ended.
  await launch(() => gate.promise);
  assert.equal(most, 3);
  most = running.length = 0;
  const second = await launch(async () => {});
  assert.equal(most, 1);
  assert.equal(second.runtime.entries.get(dependencyId).status, 'active');
  const third = await launch(async () => {});
  await third.started;
  const status = key => third.runtime.entries.get(key).status;
  assert.deepEqual([dependencyId, id, other].map(status), [
    'active',
    'disabled',
    'active',
  ]);
});

test('closing the app or another window during a start is no crash', async () => {
  const storage = memory();
  const { alive, page } = windows();
  const start = async (options = {}) => {
    const runtime = createHost({ storage, page: page(options), timeout: 3000 });
    await runtime.load([fixture(id, onStartup, { activate: forever })]);
    runtime.start().catch(assert.fail);
    await tick();
    return runtime;
  };
  // Four windows open together, all of them still starting.
  for (let index = 0; index < 4; index++) {
    const runtime = await start();
    assert.equal(runtime.entries.get(id).crashes, 0);
  }
  assert.equal(markers(storage), 4);
  alive.clear();
  assert.equal((await start()).entries.get(id).crashes, 1);
});

test('a start that works, a new revision or the user clears the record', async () => {
  const storage = memory();
  const { alive, page } = windows();
  const launch = async (activate, approval = 'sha256:one') => {
    const runtime = createHost({ storage, page: page(), timeout: 3000 });
    await runtime.load([{ ...fixture(id, onStartup, { activate }), approval }]);
    runtime.start().catch(assert.fail);
    await tick();
    alive.clear();
    return runtime;
  };
  const crashes = async (...args) =>
    (await launch(...args)).entries.get(id).crashes;
  await launch(forever);
  assert.equal(await crashes(() => {}), 1);
  assert.equal(await crashes(forever), 0);
  assert.equal(await crashes(forever), 1);
  assert.equal(await crashes(forever, 'sha256:two'), 0);
  assert.equal(await crashes(forever, 'sha256:two'), 1);
  const runtime = await launch(() => {}, 'sha256:two');
  assert.equal(runtime.entries.get(id).status, 'disabled');
  await runtime.enable(id, true);
  assert.equal(runtime.entries.get(id).status, 'active');
  assert.equal(await crashes(() => {}, 'sha256:two'), 0);
});

test('a dependent of a plugin that crashed says so and starts with it again', async () => {
  const storage = memory();
  const { alive, page } = windows();
  let activate = forever;
  const launch = async () => {
    const runtime = createHost({ storage, page: page(), timeout: 3000 });
    await runtime.load([
      fixture(id, { dependencies: { [dependencyId]: '^1' } }),
      fixture(dependencyId, onStartup, { activate: () => activate() }),
    ]);
    runtime.start().catch(assert.fail);
    await tick();
    alive.clear();
    return runtime;
  };
  await launch();
  await launch();
  const runtime = await launch();
  assert.equal(runtime.entries.get(dependencyId).status, 'disabled');
  assert.equal(runtime.entries.get(id).status, 'blocked');
  assert.match(runtime.entries.get(id).reason, new RegExp(dependencyId));
  activate = () => {};
  await runtime.enable(dependencyId, true);
  assert.equal(runtime.entries.get(id).status, 'configured');
});

test('full or damaged storage does not keep plugins from starting', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const storage = memory();
  storage.setItem('starting:other', '{');
  storage.setItem(`crashes:${id}`, '7');
  storage.setItem = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  const runtime = createHost({ storage });
  await runtime.load([fixture(id, onStartup)]);
  await runtime.start();
  assert.equal(runtime.entries.get(id).status, 'active');
  assert(warn.mock.callCount() > 0);
});

/**
 * Follow a real guard through page loads that end while something is going on.
 * Each load gets the plugins of one start, and returns where it ended.
 */
function launches(options = {}) {
  const storage = memory();
  const { alive, page } = windows();
  return {
    storage,
    alive,
    async launch(plugins, end, { visibility = 'visible', ...changes } = {}) {
      // Bundling can take longer than a reload does.
      const startedAt = Date.now();
      const target = new EventTarget();
      const document = Object.assign(new EventTarget(), {
        visibilityState: visibility,
      });
      const navigation = new EventTarget();
      const location = new URL('https://app.test/');
      const { Host } = await loadModule('../src/host.ts', {
        document,
        location,
        navigator: {},
        globalThis: Object.assign(target, { navigation }),
      });
      const ended = Promise.withResolvers();
      const own = pageStorage(storage);
      const runtime = createHost(
        {
          storage: own.storage,
          timeout: 3000,
          page: page({
            startedAt,
            lateMs: 5,
            settleMs: 100,
            beatMs: 5,
            stay: async name => {
              if (own.isOpen()) {
                alive.add(name);
              }
              return () => alive.delete(name);
            },
            ...options,
            ...changes,
          }),
        },
        Host
      );
      const navigate = (url, more = {}) =>
        navigation.dispatchEvent(
          Object.assign(new Event('navigate'), {
            navigationType: 'push',
            destination: { url, sameDocument: false },
            ...more,
          })
        );
      const show = state => {
        document.visibilityState = state;
        document.dispatchEvent(new Event('visibilitychange'));
      };
      const context = { runtime, navigate, show, location, target };
      const finish = () => {
        own.end();
        alive.clear();
        ended.resolve();
      };
      const begin = performance.now();
      context.sinceBegin = () => performance.now() - begin;
      await runtime.load(plugins({ ...context, finish }));
      runtime.loadedAfter = context.sinceBegin();
      runtime.start().catch(assert.fail);
      await wait(30);
      const timer = setTimeout(finish, 2000);
      await end?.({ ...context, finish });
      await ended.promise;
      clearTimeout(timer);
      return runtime;
    },
  };
}

test('a plugin that breaks the app after its start returned is found', async () => {
  for (const fault of [
    ({ finish }) => finish(),
    ({ finish, navigate, location, target }) => {
      navigate(location.href);
      target.dispatchEvent(new Event('pagehide'));
      finish();
    },
    ({ finish, navigate, location, target }) => {
      navigate(location.href, { navigationType: 'replace' });
      target.dispatchEvent(new Event('pagehide'));
      finish();
    },
  ]) {
    const { launch } = launches();
    const plugins = context => [
      fixture(dependencyId, onStartup),
      fixture(id, onStartup, {
        activate: () => void setTimeout(() => fault(context), 50),
      }),
      fixture(other, onStartup),
    ];
    await launch(plugins);
    await launch(plugins);
    const { entries } = await launch(plugins);
    assert.deepEqual(
      [dependencyId, id, other].map(key => entries.get(key).status),
      ['active', 'disabled', 'active']
    );
  }
});

test('a plugin whose configure leaves the fault behind is found, and no other', async () => {
  const { launch } = launches();
  const tier = { tier: 'internals', engines: { affine: '~0.27.5' } };
  const plugins = ({ finish }) => [
    fixture(dependencyId, onStartup),
    fixture(
      id,
      { ...tier, ...onStartup },
      { configure: () => void setTimeout(finish, 50) }
    ),
    fixture(other, onStartup),
  ];
  let starts = 0;
  let runtime;
  do {
    runtime = await launch(plugins);
  } while (runtime.entries.get(id).status !== 'disabled' && ++starts < 6);
  assert(starts <= 4, `${starts} starts`);
  assert.equal(runtime.entries.get(dependencyId).status, 'active');
  assert.equal(runtime.entries.get(other).status, 'active');
});

test('the app may go elsewhere while plugins start', async () => {
  const { launch, storage } = launches();
  const plugins = () => [fixture(id, onStartup)];
  for (const leave of [
    // Signing in, which goes on at another address of the app.
    ({ navigate }) => navigate('https://app.test/oauth/callback'),
    ({ navigate }) => navigate('https://accounts.example.test/login'),
    ({ navigate }) => navigate('mailto:someone@example.test'),
    ({ navigate, location }) =>
      navigate(location.href, { downloadRequest: 'notes.zip' }),
    ({ runtime, navigate, location }) => {
      runtime.guard.leave();
      navigate(location.href, { navigationType: 'reload' });
    },
    () => {},
  ]) {
    await launch(plugins, context => {
      leave(context);
      context.target.dispatchEvent(new Event('pagehide'));
      context.finish();
    });
    assert.equal(markers(storage), 0, String(leave));
  }
  // From a note, only a plugin does that by itself.
  await launch(plugins, ({ location, navigate, target, finish }) => {
    location.pathname = '/workspace/a/b';
    navigate('https://elsewhere.example.test/');
    target.dispatchEvent(new Event('pagehide'));
    finish();
  });
  assert.equal(markers(storage), 1);
});

test('nothing that begins after the user put the app away is held against a plugin', async () => {
  const { launch, storage } = launches();
  for (let start = 0; start < 3; start++) {
    const runtime = await launch(
      ({ show }) => {
        show('hidden');
        return [
          fixture(dependencyId, onStartup),
          fixture(id, onStartup, { activate: () => wait(20) }),
        ];
      },
      ({ finish }) => {
        assert.equal(markers(storage), 0);
        finish();
      }
    );
    assert.equal(runtime.entries.get(id).crashes, 0);
  }
  await launch(
    ({ show }) => {
      show('hidden');
      return [fixture(id, onStartup)];
    },
    ({ show, finish }) => {
      show('visible');
      assert.equal(markers(storage), 1);
      finish();
    }
  );
});

test('a page that was never shown still notices what freezes it', async () => {
  // A desktop window or a tab in the background loads before it is shown.
  for (const phase of ['load', 'configure', 'activate']) {
    const { launch } = launches();
    const plugins = ({ finish }) => {
      const freeze = () => {
        finish();
        return phase === 'configure' ? undefined : forever();
      };
      const source = fixture(
        id,
        { ...tier, ...onStartup },
        phase === 'load' ? {} : { [phase]: freeze }
      );
      return [
        fixture(dependencyId, onStartup),
        phase === 'load' ? { ...source, load: freeze } : source,
      ];
    };
    const start = async () => {
      const { entries } = await launch(plugins, undefined, {
        visibility: 'hidden',
      });
      return entries.get(id).status;
    };
    assert.notEqual(await start(), 'disabled', phase);
    assert.notEqual(await start(), 'disabled', phase);
    assert.equal(await start(), 'disabled', phase);
  }
});

test('closing a tab that was never shown is no crash', async () => {
  const { launch, storage } = launches();
  const plugins = () => [fixture(id, onStartup)];
  const hidden = { visibility: 'hidden' };
  const close = ({ target, finish }) => {
    assert.equal(markers(storage), 1);
    target.dispatchEvent(new Event('pagehide'));
    finish();
  };
  await launch(plugins, close, hidden);
  assert.equal(markers(storage), 0);
  // Once the user has seen it, the system can end it in the background.
  await launch(
    plugins,
    ({ show, finish }) => {
      show('visible');
      assert.equal(markers(storage), 1);
      show('hidden');
      assert.equal(markers(storage), 0);
      finish();
    },
    hidden
  );
  // It never does so on desktop.
  await launch(
    plugins,
    ({ show, finish }) => {
      show('hidden');
      assert.equal(markers(storage), 1);
      finish();
    },
    { endsHidden: false }
  );
});

test('closing the desktop app during a start is no crash', async () => {
  const { launch, storage } = launches({ endsHidden: false });
  let reports;
  const plugins = ({ runtime }) => {
    // Earlier pages go on in this test and must not report here.
    const own = (reports = []);
    runtime.unsavedWork.connectDesktop(({ flush }) => own.push(flush));
    return [fixture(dependencyId, onStartup), fixture(id, onStartup)];
  };
  const visibility = 'hidden';
  for (let start = 0; start < 4; start++) {
    const { entries } = await launch(
      plugins,
      async ({ target, finish }) => {
        // The main process asks only pages that said there is something to do.
        assert.equal(reports.at(-1), true);
        assert.equal(markers(storage), 1);
        await target.__flushPluginWriters();
        finish();
      },
      { visibility }
    );
    assert.equal(markers(storage), 0);
    assert.deepEqual(
      [dependencyId, id].map(key => [
        entries.get(key).status,
        entries.get(key).crashes,
      ]),
      [
        ['active', 0],
        ['active', 0],
      ]
    );
  }
  // Nothing is left to do once the plugins have settled.
  await launch(plugins, async ({ finish }) => {
    await wait(200);
    assert.equal(reports.at(-1), false);
    finish();
  });
});

test('going back or forward in the browser is no crash', async () => {
  const { launch, storage } = launches();
  for (let start = 0; start < 3; start++) {
    const { entries } = await launch(
      () => [fixture(id, onStartup)],
      ({ location, navigate, target, finish }) => {
        location.pathname = '/workspace/a/b';
        navigate('https://app.test/workspace/a/c', {
          navigationType: 'traverse',
        });
        target.dispatchEvent(new Event('pagehide'));
        finish();
      }
    );
    assert.equal(markers(storage), 0);
    assert.equal(entries.get(id).crashes, 0);
  }
});

test('without news of reloads, only a page that follows at once counts', async () => {
  const { launch } = launches({ seesReloads: false, beatMs: 500 });
  const plugins = () => [fixture(id, onStartup, { activate: forever })];
  const end = ({ target, finish }) => {
    target.dispatchEvent(new Event('pagehide'));
    finish();
  };
  const crashes = async page =>
    (await launch(plugins, end, page)).entries.get(id).crashes;
  await crashes({ window: 'one' });
  // The user closed the app and came back later, or in another tab.
  const later = Date.now() + 60_000;
  assert.equal(
    await crashes({ window: 'two', previous: 'one', startedAt: later }),
    0
  );
  assert.equal(await crashes({ window: 'three', previous: 'one' }), 0);
  assert.equal(await crashes({ window: 'four', previous: 'three' }), 1);
  assert.equal(await crashes({ window: 'five', previous: 'four' }), 2);
});

/** Times that are far enough apart to be told from each other in a test. */
const slowly = { lateMs: 20, settleMs: 1000, beatMs: 50 };
const many = Array.from({ length: 10 }, (_, index) => `org.example.p${index}`);

test('the app never waits longer for ten suspects than for two', async () => {
  const reload = ({ navigate, location, target, finish }) => {
    navigate(location.href);
    target.dispatchEvent(new Event('pagehide'));
    finish();
  };
  for (const [broken, fault] of [
    [many[0], ({ finish }) => finish()],
    [many[6], ({ finish }) => finish()],
    [many[9], ({ finish }) => finish()],
    [many[6], reload],
  ]) {
    const { launch } = launches(slowly);
    const plugins = context =>
      many.map(key =>
        fixture(key, tier, {
          configure: () =>
            void (key === broken && setTimeout(() => fault(context), 100)),
        })
      );
    const longest = slowly.settleMs + 400;
    let starts = 0;
    let off;
    do {
      const { entries, loadedAfter } = await launch(plugins);
      assert(loadedAfter < longest, `${loadedAfter} ms at start ${starts}`);
      off = many.filter(key => entries.get(key).status === 'disabled');
    } while (!off.length && ++starts < 8);
    assert.deepEqual(off, [broken]);
    assert(starts <= 4, `${starts} starts`);
  }
});

test('plugins that broke nothing are cleared after one delayed start', async () => {
  const { launch, storage } = launches(slowly);
  const plugins = () => many.map(key => fixture(key, tier, { configure() {} }));
  // Twice, something else ends the page soon after it loaded.
  for (let start = 0; start < 2; start++) {
    await launch(plugins, ({ finish }) => finish());
  }
  await launch(plugins);
  assert.deepEqual(
    storage.keys().filter(key => key.startsWith('crashes:')),
    []
  );
  const { loadedAfter } = await launch(plugins, ({ finish }) => finish());
  assert(loadedAfter < 300, `${loadedAfter} ms`);
});

/** Like launches(), in a browser that does not say who reloads the page. */
function reloads(end) {
  const { launch } = launches({ ...slowly, seesReloads: false });
  let number = 0;
  return plugins => {
    const page = { window: `page${++number}`, previous: `page${number - 1}` };
    const reload = ({ target, finish }) => {
      target.dispatchEvent(new Event('pagehide'));
      finish();
    };
    return launch(
      context => plugins(() => reload(context)),
      context => end?.(context, () => reload(context)),
      page
    );
  };
}

test('a user who reloads the app often switches off no plugin', async () => {
  // As regular as a machine, counted from the beginning or from the first sight.
  const habits = {
    'after 500 ms': ({ sinceBegin }) => wait(500 - sinceBegin()),
    'once the app is there': () => wait(200),
  };
  const kinds = [
    [onStartup, { activate() {} }],
    [tier, { configure() {} }],
  ];
  const healthy = many.slice(0, 3);
  for (const [habit, pause] of Object.entries(habits)) {
    for (const plugin of kinds) {
      const launch = reloads(async (context, reload) => {
        await pause(context);
        reload();
      });
      for (let start = 0; start < 7; start++) {
        const { entries } = await launch(() =>
          healthy.map(key => fixture(key, ...plugin))
        );
        for (const key of healthy) {
          const { status, crashes } = entries.get(key);
          assert.notEqual(status, 'disabled', `${habit}, start ${start}`);
          assert.equal(crashes, 0);
        }
      }
    }
  }
});

test('without news of reloads, a plugin that reloads the app late is found', async () => {
  for (const phase of ['activate', 'configure']) {
    const launch = reloads();
    // The guard compares when the reloads come. If this machine delays one by
    // more than half of what the guard accepts, the count begins again.
    let delayed = false;
    const later = reload => {
      const at = performance.now();
      setTimeout(() => {
        delayed = performance.now() - at > 100 + slowly.beatMs / 2;
        reload();
      }, 100);
    };
    const plugins = reload => [
      fixture(dependencyId, { ...tier, ...onStartup }),
      fixture(id, { ...tier, ...onStartup }, { [phase]: () => later(reload) }),
      fixture(other, { ...tier, ...onStartup }),
    ];
    let starts = 0;
    let entries;
    for (let left = 20; left > 0; left--) {
      ({ entries } = await launch(plugins));
      if (entries.get(id).status === 'disabled') {
        break;
      }
      starts = delayed ? 0 : starts + 1;
      assert(starts <= 5, `${phase}: ${starts} starts`);
    }
    assert.equal(entries.get(id).status, 'disabled', phase);
    assert.notEqual(entries.get(dependencyId).status, 'disabled');
    assert.notEqual(entries.get(other).status, 'disabled');
  }
});

test('windows with an outdated view of the storage bring back no markers', async () => {
  // Each process has a copy, and hears of what the others write after a while.
  const shared = memory();
  const { alive, page } = windows();
  const copies = [];
  const process = () => {
    const copy = memory();
    shared.keys().forEach(key => copy.setItem(key, shared.getItem(key)));
    copies.push(copy);
    const send = change => {
      change(shared);
      copies
        .filter(other => other !== copy)
        .forEach(other => setTimeout(() => change(other), 10));
    };
    return {
      ...copy,
      setItem(key, value) {
        copy.setItem(key, value);
        send(storage => storage.setItem(key, value));
      },
      removeItem(key) {
        copy.removeItem(key);
        send(storage => storage.removeItem(key));
      },
    };
  };
  const plugins = [dependencyId, id, other];
  for (let round = 0; round < 3; round++) {
    const runtimes = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        await wait(index * 2);
        const runtime = createHost({
          storage: process(),
          page: page({ lateMs: 30 }),
        });
        await runtime.load(
          plugins.map(key =>
            fixture(key, onStartup, { activate: () => wait(3) })
          )
        );
        await runtime.start();
        return runtime;
      })
    );
    await wait(100);
    for (const { entries } of runtimes) {
      assert.deepEqual(
        plugins.map(key => [entries.get(key).status, entries.get(key).crashes]),
        plugins.map(() => ['active', 0])
      );
    }
    assert.deepEqual(
      shared.keys().filter(key => /^(starting|crashes):/.test(key)),
      []
    );
  }
  assert.equal(alive.size, 0);
});

test('one unfinished start counts once, however many windows find it', async () => {
  const storage = memory();
  const { alive, page } = windows();
  const open = async activate => {
    const runtime = createHost({ storage, page: page(), timeout: 3000 });
    await runtime.load([fixture(id, onStartup, { activate })]);
    runtime.start().catch(assert.fail);
    return runtime;
  };
  await open(forever);
  await tick();
  const end = snapshot(storage);
  alive.clear();
  const first = await open(() => {});
  // The next window has not heard yet that this marker was dealt with.
  const crash = storage.getItem(`crashes:${id}`);
  end();
  storage.setItem(`crashes:${id}`, crash);
  const second = await open(() => {});
  assert.equal(first.entries.get(id).crashes, 1);
  assert.equal(second.entries.get(id).crashes, 1);
});

test('a command starts its plugin at once while others are being checked', async () => {
  const storage = memory();
  const { alive, page } = windows();
  const command = { id: `${other}.run`, title: 'Run' };
  const open = async activate => {
    const runtime = createHost({
      storage,
      page: page({ settleMs: 1000 }),
      timeout: 3000,
    });
    await runtime.load([
      fixture(id, onStartup, { activate }),
      fixture(
        other,
        { ...onStartup, contributes: { commands: [command] } },
        { activate: ctx => ctx.commands.register(command.id, () => 'done') }
      ),
    ]);
    await runtime.start();
    return runtime;
  };
  await open(() => {});
  await tick();
  const end = snapshot(storage);
  await wait(1100);
  end();
  alive.clear();
  const runtime = await open(() => {});
  assert.equal(runtime.entries.get(other).status, 'configured');
  assert.equal(await runtime.execute(command.id), 'done');
});
