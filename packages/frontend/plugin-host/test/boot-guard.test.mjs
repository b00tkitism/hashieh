import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  disk,
  fixture,
  id,
  memory,
  page,
} from './host-fixture.mjs';
import { useIdleClock } from './idle-clock.mjs';
import { loadModule } from './load-module.mjs';

// The guard waits for turns. They must not depend on this computer.
useIdleClock();

const { maxFailed } = await loadModule('../src/boot-guard.ts');

const onStartup = { activation: ['onStartup'] };
const other = 'org.example.other';
const keys = [id, dependencyId, other];
const tier = { tier: 'internals', engines: { affine: '~0.27.5' } };

const forever = () => new Promise(() => {});
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const tick = () => wait(100);
/** Without a page, messages are warnings. */
async function withNotices(run) {
  const { warn } = console;
  const messages = [];
  console.warn = message => messages.push(String(message));
  try {
    await run();
  } finally {
    console.warn = warn;
  }
  return { messages };
}
/** How many pages would leave something against the plugin now. */
const marked = (files, key = id) =>
  [...files.files.values()].filter(
    ({ start }) => start?.plugins[key] && !start.left
  ).length;
/** The page of the only window ends, as if it had been frozen for long. */
const freeze = files => {
  for (const [name, { open }] of files.files) {
    if (open) {
      files.end(name, { frozen: 20 });
    }
  }
};

test('a plugin whose start never ends is off at the third launch, and only that one', async () => {
  for (const phase of ['load', 'configure', 'activate']) {
    const files = disk();
    const started = [];
    let window;
    const crash = () => {
      files.end(window, { frozen: 20 });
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
      window = crypto.randomUUID();
      const runtime = createHost({
        page: page({ files, window }),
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
    }
    started.length = 0;
    const runtime = await launch();
    const entry = runtime.entries.get(id);
    assert.equal(entry.status, 'disabled', phase);
    assert.match(entry.reason, /twice/);
    assert.deepEqual(started.sort(), [dependencyId, other].sort());
    assert.equal(entry.source.enabled, true);
    assert.equal(entry.failures, 0);
  }
});

test('plugins that started at the same time as a broken one are cleared again', async () => {
  const files = disk();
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
  const launch = async (waitForOthers, end = () => freeze(files)) => {
    const runtime = createHost({ page: page({ files }), timeout: 3000 });
    await runtime.load([
      fixture(dependencyId, onStartup, slow(waitForOthers)),
      fixture(id, onStartup, slow(forever)),
      fixture(other, onStartup, slow(waitForOthers)),
    ]);
    const started = runtime.start();
    await tick();
    end();
    return { runtime, started };
  };
  // All three were still starting when the page froze.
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

test('a check goes on where the last short visit stopped', async () => {
  const { launch } = launches();
  const ids = ['a', 'b', 'c', 'bad'].map(name => `org.example.${name}`);
  let started;
  let breaks = false;
  const plugins = ({ finish }) => {
    // Earlier pages go on in this test.
    const own = (started = []);
    return ids.map(key =>
      fixture(key, onStartup, {
        activate() {
          own.push(key);
          if (breaks && key === ids[3]) {
            finish({ frozen: 20 });
            return forever();
          }
        },
      })
    );
  };
  // All of them were starting when the page froze.
  await launch(plugins, ({ finish }) => finish({ frozen: 20 }));
  breaks = true;
  const waiting = [];
  // Each visit has time for two turns, or for what starts at once and one turn.
  const visit = () =>
    launch(plugins, async ({ runtime, target, finish }) => {
      waiting.push(runtime.waitingForTurn.map(({ manifest }) => manifest.id));
      await wait(320);
      target.dispatchEvent(new Event('pagehide'));
      finish();
    });
  await visit();
  assert.deepEqual(started, ids.slice(0, 3));
  await visit();
  assert.deepEqual(started, ids);
  assert.deepEqual(waiting, [ids, ids.slice(2)]);
  const { entries } = await visit();
  assert.deepEqual(started, ids.slice(0, 3));
  assert.equal(entries.get(ids[3]).kept, 'accused');
  assert.deepEqual(waiting[2], []);
});

test('short visits delay no plugin and switch none off', async () => {
  const files = disk();
  for (let visit = 1; visit <= maxFailed; visit++) {
    let most = 0;
    let running = 0;
    const plugin = {
      async activate() {
        most = Math.max(most, ++running);
        await wait(20);
        running--;
      },
    };
    const window = `visit${visit}`;
    const runtime = createHost({
      page: page({ files, window, settleMs: 1000 }),
    });
    await runtime.load(keys.map(key => fixture(key, onStartup, plugin)));
    await runtime.start();
    assert.equal(most, keys.length, `visit ${visit}`);
    // The browser is gone from one moment to the next.
    files.end(window);
  }
  // This may be a plugin after all, so the app opens without any.
  const runtime = createHost({ page: page({ files }) });
  const { messages } = await withNotices(async () => {
    await runtime.load(keys.map(key => fixture(key, onStartup)));
    await runtime.start();
  });
  const statuses = keys.map(key => runtime.entries.get(key).status);
  assert.deepEqual(new Set(statuses), new Set(['disabled']));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /closed several times/);
  // It accuses none of them, there or in their settings.
  for (const key of keys) {
    assert.doesNotMatch(messages[0], new RegExp(key));
    assert.equal(runtime.entries.get(key).reason, undefined);
  }
  const { held, accused } = runtime.keptOff();
  assert.deepEqual([held.length, accused.length], [keys.length, 0]);
  await runtime.turnOnAgain(held);
  const next = createHost({ page: page({ files }) });
  await next.load(keys.map(key => fixture(key, onStartup)));
  assert.deepEqual(next.keptOff(), { held: [], accused: [] });
});

test('a plugin that the user leaves off stays off without a remark', async () => {
  const files = disk();
  files.saved.state = { held: [id, other] };
  let decision;
  const open = async sources => {
    const setEnabled = async (_, enabled) => (decision = enabled);
    const runtime = createHost({ page: page({ files }), setEnabled });
    await runtime.load(sources);
    return runtime;
  };
  const runtime = await open([fixture(id), fixture(other)]);
  await runtime.enable(id, false);
  assert.equal(decision, false);
  assert.deepEqual(
    runtime.keptOff().held.map(({ manifest }) => manifest.id),
    [other]
  );
  const next = await open([{ ...fixture(id), enabled: false }, fixture(other)]);
  const entry = next.entries.get(id);
  assert.deepEqual([entry.status, entry.reason], ['disabled', undefined]);
  // Turning it on needs no second decision.
  await next.enable(id, true);
  assert.equal(next.entries.get(id).status, 'configured');
  assert.deepEqual(files.saved.state.held, [other]);
});

test('closing the app or another window during a start is no crash', async () => {
  const files = disk();
  const start = async () => {
    const runtime = createHost({ page: page({ files }), timeout: 3000 });
    await runtime.load([fixture(id, onStartup, { activate: forever })]);
    runtime.start().catch(assert.fail);
    await tick();
    return runtime;
  };
  // Four windows open together, all of them still starting.
  for (let index = 0; index < 4; index++) {
    await start();
    assert.equal(files.saved.state.failed, 0);
  }
  assert.equal(marked(files), 4);
  [...files.files.keys()].forEach(name => files.end(name));
  const runtime = await start();
  assert.equal(files.saved.state.failed, 1);
  assert.equal(runtime.guard.isSuspect(id), false);
});

test('a start that works, a new revision or the user clears the record', async () => {
  const files = disk();
  const launch = async (activate, approval = 'sha256:one') => {
    const runtime = createHost({ page: page({ files }), timeout: 3000 });
    await runtime.load([{ ...fixture(id, onStartup, { activate }), approval }]);
    runtime.start().catch(assert.fail);
    const isSuspect = runtime.guard.isSuspect(id);
    await tick();
    freeze(files);
    return { runtime, isSuspect };
  };
  const isSuspect = async (...args) => (await launch(...args)).isSuspect;
  await launch(forever);
  assert.equal(await isSuspect(() => {}), true);
  assert.equal(await isSuspect(forever), false);
  assert.equal(await isSuspect(forever, 'sha256:two'), true);
  // The first start of the new revision is no second one of the old.
  const { runtime: first } = await launch(forever, 'sha256:two');
  assert.notEqual(first.entries.get(id).status, 'disabled');
  const { runtime } = await launch(() => {}, 'sha256:two');
  assert.equal(runtime.entries.get(id).status, 'disabled');
  await runtime.enable(id, true);
  assert.equal(runtime.entries.get(id).status, 'active');
});

test('a dependent of a plugin that crashed says so and starts with it again', async () => {
  const files = disk();
  let activate = forever;
  const launch = async () => {
    const runtime = createHost({ page: page({ files }), timeout: 3000 });
    await runtime.load([
      fixture(id, { dependencies: { [dependencyId]: '^1' } }),
      fixture(dependencyId, onStartup, { activate: () => activate() }),
    ]);
    runtime.start().catch(assert.fail);
    await tick();
    return runtime;
  };
  for (let start = 1; start <= 2; start++) {
    await launch();
    freeze(files);
  }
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
  storage.setItem('starts', '{');
  storage.setItem = () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  // Nor does a browser without a place for the records.
  const runtime = createHost({ storage, page: page({ witness: undefined }) });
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
  const files = disk();
  return {
    files,
    async launch(
      plugins,
      end,
      { visibility = 'visible', storage = memory(), ...changes } = {}
    ) {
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
      const own = page({ files, settleMs: 100, ...options, ...changes });
      const runtime = createHost({ timeout: 3000, page: own, storage }, Host);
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
      const finish = changes => {
        files.end(own.window, changes);
        ended.resolve();
      };
      const context = { runtime, navigate, show, location, target, finish };
      await runtime.load(plugins(context));
      runtime.start().catch(assert.fail);
      await wait(30);
      const timer = setTimeout(finish, 2000);
      await end?.(context);
      await ended.promise;
      clearTimeout(timer);
      return runtime;
    },
  };
}

test('a plugin that breaks the app after its start returned is found', async () => {
  const reload =
    navigationType =>
    ({ finish, navigate, location, target }) => {
      navigate(location.href, { navigationType });
      target.dispatchEvent(new Event('pagehide'));
      finish();
    };
  for (const fault of [
    ({ finish }) => finish({ frozen: 20 }),
    reload('push'),
    reload('replace'),
  ]) {
    const { launch, files } = launches();
    const plugins = context => [
      fixture(dependencyId, onStartup),
      fixture(id, onStartup, {
        activate: () => void setTimeout(() => fault(context), 50),
      }),
      fixture(other, onStartup),
    ];
    await launch(plugins);
    await launch(plugins);
    // The others need no turns of their own any more.
    const { entries } = await launch(plugins, () => {
      assert.deepEqual(files.saved.state.suspects, {});
    });
    assert.deepEqual(
      [dependencyId, id, other].map(key => entries.get(key).status),
      ['active', 'disabled', 'active']
    );
  }
});

test('the app may go elsewhere while plugins start', async () => {
  const { launch, files } = launches();
  const plugins = () => [fixture(id, onStartup)];
  for (const leave of [
    // Signing in, which goes on at another address of the app.
    ({ navigate }) => navigate('https://app.test/oauth/callback'),
    ({ navigate }) => navigate('https://accounts.example.test/login'),
    ({ navigate }) => navigate('mailto:someone@example.test'),
    ({ navigate, location }) =>
      navigate(location.href, { downloadRequest: 'notes.zip' }),
    async ({ runtime, navigate, location }) => {
      await runtime.guard.leave();
      navigate(location.href, { navigationType: 'reload' });
    },
    () => {},
  ]) {
    await launch(plugins, async context => {
      await leave(context);
      context.target.dispatchEvent(new Event('pagehide'));
      context.finish();
    });
    await launch(plugins, ({ finish }) => finish({ plugins: {} }));
    assert.equal(files.saved.state.failed, 0, String(leave));
  }
  // From a note, only a plugin does that by itself.
  await launch(plugins, ({ location, navigate, target, finish }) => {
    location.pathname = '/workspace/a/b';
    navigate('https://elsewhere.example.test/');
    target.dispatchEvent(new Event('pagehide'));
    finish();
  });
  const { guard } = await launch(plugins, ({ finish }) => finish());
  assert.equal(files.saved.state.failed, 2);
  assert.equal(guard.isSuspect(id), true);
});

test('nothing that begins after the user put the app away is held against a plugin', async () => {
  const { launch, files } = launches();
  const sources = [
    fixture(dependencyId, onStartup),
    fixture(id, onStartup, { activate: () => wait(20) }),
  ];
  const begin =
    state =>
    ({ show }) => {
      show('hidden');
      show(state);
      return sources;
    };
  await launch(begin('hidden'), ({ finish }) => {
    assert.equal(marked(files), 0);
    finish({ frozen: 20 });
  });
  await launch(begin('visible'), ({ finish }) => {
    assert.equal(files.saved.state.failed, 0);
    assert.equal(marked(files), 1);
    finish();
  });
});

test('a page that was never shown still notices what freezes it', async () => {
  // A desktop window or a tab in the background loads before it is shown.
  const { launch } = launches();
  const plugins = ({ finish }) => [
    fixture(dependencyId, onStartup),
    fixture(id, onStartup, {
      activate() {
        finish({ frozen: 20 });
        return forever();
      },
    }),
  ];
  const hidden = { visibility: 'hidden' };
  const status = async () =>
    (await launch(plugins, undefined, hidden)).entries.get(id).status;
  assert.notEqual(await status(), 'disabled');
  assert.notEqual(await status(), 'disabled');
  assert.equal(await status(), 'disabled');
});

test('closing a tab that was never shown is no crash', async () => {
  const { launch, files } = launches();
  const plugins = () => [fixture(id, onStartup)];
  const hidden = { visibility: 'hidden' };
  const close = ({ target, finish }) => {
    assert.equal(marked(files), 1);
    target.dispatchEvent(new Event('pagehide'));
    finish();
  };
  await launch(plugins, close, hidden);
  assert.equal(marked(files), 0);
  // Once the user has seen it, the system can end it in the background.
  await launch(
    plugins,
    ({ show, finish }) => {
      show('visible');
      assert.equal(marked(files), 1);
      show('hidden');
      assert.equal(marked(files), 0);
      finish();
    },
    hidden
  );
  // It never does so on desktop.
  await launch(
    plugins,
    ({ show, finish }) => {
      show('hidden');
      assert.equal(marked(files), 1);
      finish();
    },
    { endsHidden: false }
  );
});

test('closing the desktop app during a start is no crash', async () => {
  const { launch, files } = launches({ endsHidden: false });
  let reports;
  const plugins = ({ runtime }) => {
    // Earlier pages go on in this test and must not report here.
    const own = (reports = []);
    runtime.unsavedWork.connectDesktop(({ flush }) => own.push(flush));
    return [fixture(dependencyId, onStartup), fixture(id, onStartup)];
  };
  await launch(
    plugins,
    async ({ target, finish }) => {
      // The main process asks only pages that said there is something to do.
      assert.equal(reports.at(-1), true);
      assert.equal(marked(files), 1);
      await target.__flushPluginWriters();
      assert.equal(marked(files), 0);
      finish();
    },
    { visibility: 'hidden' }
  );
  // Nothing is left to do once the plugins have settled.
  await launch(plugins, async ({ finish }) => {
    await wait(200);
    assert.equal(reports.at(-1), false);
    finish();
  });
  assert.equal(files.saved.state.failed, 0);
});

test('closing a page while plugins start, without a place for files', async t => {
  t.mock.method(console, 'warn', () => {});
  const visits = async (seesReloads, count, stays = 0) => {
    const saved = memory();
    const { launch } = launches({ seesReloads, witness: undefined });
    const result = [];
    for (let visit = 1; visit <= count; visit++) {
      let storage = saved;
      const { entries } = await launch(
        () => [fixture(id, onStartup)],
        async ({ target, finish }) => {
          await wait(visit === stays ? 200 : 0);
          target.dispatchEvent(new Event('pagehide'));
          // Nothing that this page still does reaches the next one.
          storage = memory();
          finish();
        },
        {
          storage: Object.fromEntries(
            Object.keys(saved).map(name => [
              name,
              (...args) => storage[name](...args),
            ])
          ),
        }
      );
      result.push(entries.get(id).kept);
    }
    return result;
  };
  const fine = count => Array(count).fill(undefined);
  assert.deepEqual(await visits(true, 12), fine(12));
  // WebKit does not say whether the page is loaded again and again.
  assert.deepEqual(await visits(false, 9), [...fine(8), 'held']);
  // One start that is over is enough.
  assert.deepEqual(await visits(false, 12, 5), fine(12));
});

test('a page that was closed is no crash, also if its worker ended first', async () => {
  const storage = memory();
  const { launch, files } = launches();
  const visits = async (closes, count) => {
    for (let visit = 1; visit <= count; visit++) {
      const { entries } = await launch(
        () => [fixture(id, onStartup)],
        ({ target, finish }) => {
          if (closes) {
            target.dispatchEvent(new Event('pagehide'));
          }
          finish({ left: undefined });
        },
        { storage }
      );
      assert.equal(entries.get(id).kept, undefined);
    }
  };
  const marks = () => storage.keys().filter(key => key.startsWith('left:'));
  await visits(true, 10);
  assert.equal(files.saved.state.failed, 0);
  assert.equal(marks().length, 1);
  // The power went off, so nobody said goodbye.
  await visits(false, 3);
  assert.equal(files.saved.state.failed, 2);
  assert.deepEqual(marks(), []);
});

test('a page that was put away or shown again leaves no mark', async () => {
  const storage = memory();
  const { launch, files } = launches({ endsHidden: true });
  const marks = () =>
    storage
      .keys()
      .filter(key => key.startsWith('left:'))
      .map(key => storage.getItem(key));
  for (let visit = 1; visit <= 2; visit++) {
    await launch(
      () => [fixture(id, onStartup)],
      ({ target, show, finish }) => {
        show('hidden');
        assert.equal(marked(files), 0);
        assert.deepEqual(marks(), []);
        show('visible');
        assert.equal(marked(files), 1);
        target.dispatchEvent(new Event('pagehide'));
        assert.deepEqual(marks(), ['closed']);
        target.dispatchEvent(new Event('pageshow'));
        assert.deepEqual(marks(), []);
        // Then the page crashes.
        finish({ left: undefined });
      },
      { storage }
    );
  }
  await launch(
    () => [fixture(id, onStartup)],
    ({ finish }) => finish(),
    {
      storage,
    }
  );
  assert.equal(files.saved.state.failed, 2);
});

test('going back or forward in the browser is no crash', async () => {
  const { launch, files } = launches();
  await launch(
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
  assert.equal(marked(files), 0);
});

test('without news of reloads, a page that loads itself again is stopped', async () => {
  const { launch } = launches({ seesReloads: false });
  const plugins = context => [
    fixture(id, onStartup, {
      activate: () =>
        void setTimeout(() => {
          context.target.dispatchEvent(new Event('pagehide'));
          context.finish();
        }, 50),
    }),
  ];
  let entry;
  for (let start = 0; start <= maxFailed; start++) {
    const pages = { window: `w${start}`, previous: `w${start - 1}` };
    assert.notEqual(entry?.status, 'disabled');
    const runtime = await launch(
      plugins,
      ({ finish }) => start === maxFailed && finish(),
      pages
    );
    entry = runtime.entries.get(id);
  }
  // Nobody can tell this from a user who does it.
  assert.deepEqual([entry.status, entry.kept], ['disabled', 'held']);
});

test('a command starts its plugin at once while others are being checked', async () => {
  const files = disk();
  const phases = { phase: 'activate', approval: 'sha256:fixture' };
  files.saved.state = {
    suspects: { [id]: phases, [other]: phases },
  };
  const command = { id: `${other}.run`, title: 'Run' };
  const runtime = createHost({ page: page({ files, settleMs: 1000 }) });
  await runtime.load([
    fixture(id, onStartup),
    fixture(
      other,
      { ...onStartup, contributes: { commands: [command] } },
      { activate: ctx => ctx.commands.register(command.id, () => 'done') }
    ),
  ]);
  await runtime.start();
  assert.equal(runtime.entries.get(other).status, 'configured');
  assert.equal(await runtime.execute(command.id), 'done');
});

test('the settings of one plugin start only that one', async () => {
  const slot = key => ({
    contributes: {
      slots: [{ id: `${key}.settings`, slot: 'settings', title: 'Settings' }],
    },
  });
  const runtime = createHost();
  await runtime.load([fixture(id, slot(id)), fixture(other, slot(other))]);
  assert.deepEqual(runtime.errors, []);
  const statuses = () =>
    [id, other].map(key => runtime.entries.get(key).status);
  // A place for a slot can be there before the plugins run.
  await runtime.fire('onSlot:settings', id);
  await runtime.start();
  assert.deepEqual(statuses(), ['active', 'configured']);
  await runtime.fire('onSlot:settings');
  assert.deepEqual(statuses(), ['active', 'active']);
});

test('a plugin that asks for a kind of slot starts with that of any plugin', async () => {
  const slots = [{ id: `${id}.panel`, slot: 'doc.sidebar', title: 'Panel' }];
  const runtime = createHost();
  await runtime.load([
    fixture(id, { contributes: { slots } }),
    fixture(other, { activation: ['onSlot:doc.sidebar'] }),
  ]);
  await runtime.start();
  await runtime.fire('onSlot:doc.sidebar', id);
  assert.equal(runtime.entries.get(id).status, 'active');
  assert.equal(runtime.entries.get(other).status, 'active');
});
