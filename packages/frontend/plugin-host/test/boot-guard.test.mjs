import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';

const onStartup = { activation: ['onStartup'] };
const other = 'org.example.other';
const tier = { tier: 'internals', engines: { affine: '~0.27.5' } };

/** The windows that share a storage, and what each one sees of the others. */
function windows() {
  const alive = new Set();
  return {
    alive,
    page: (changes = {}) => ({
      reloaded: false,
      seesReloads: true,
      lateMs: 0,
      others: async () => new Set(alive),
      stay: async name => {
        alive.add(name);
        return () => alive.delete(name);
      },
      ...changes,
    }),
  };
}

const forever = () => new Promise(() => {});
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const markers = storage =>
  Object.keys(JSON.parse(storage.getItem(`boot:${id}`) ?? '{}')).length;

test('a plugin whose start never ends is off at the third launch, and only that one', async () => {
  for (const phase of ['load', 'configure', 'activate']) {
    const storage = memory();
    const { alive, page } = windows();
    const started = [];
    const kept = [`boot:${id}`, `crashes:${id}`];
    let atCrash;
    // The page ends here, so only what is stored by now remains.
    const crash = () => {
      atCrash = kept.map(key => storage.getItem(key));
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
      const runtime = createHost({ storage, page: page(), timeout: 3000 });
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
      kept.forEach((key, index) => storage.setItem(key, atCrash[index]));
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
  storage.setItem(`boot:${id}`, '{');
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
