import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createHost, fixture, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const a = 'org.example.consumer';
const b = 'org.example.provider';
const never = () => new Promise(() => {});
const optional = { optionalDependencies: { [b]: '^1' } };
const command = (id, changes) => ({
  contributes: { commands: [{ id, title: id }] },
  ...changes,
});

/**
 * Two plugins. `provider` is what the second one returns from activate(), or
 * a function that gets its context first.
 */
async function pair(
  t,
  provider,
  { consumer = {}, provides, host, start } = {}
) {
  const runtime = createHost(host);
  t.after(() => runtime.enable(a, false).catch(() => {}));
  let other;
  await runtime.load([
    fixture(a, { ...optional, ...consumer }, { activate: ctx => ctx }),
    fixture(b, provides, {
      activate(ctx) {
        other = ctx;
        return typeof provider === 'function' ? provider(ctx) : provider;
      },
    }),
  ]);
  await runtime.start();
  const ctx = await runtime.activate(a);
  if (start !== false) {
    await runtime.activate(b);
  }
  return {
    runtime,
    ctx,
    plugins: ctx.plugins,
    get other() {
      return other;
    },
  };
}

/** Rejects now, not only once the provider answers. */
async function rejectsSoon(promise, expected) {
  const late = Symbol('late');
  const result = await Promise.race([
    promise.then(
      value => ({ value }),
      error => ({ error })
    ),
    delay(500, late),
  ]);
  assert.notEqual(result, late, 'Still waiting');
  assert(result.error, 'Did not fail');
  assert.equal(result.error.name, 'PluginError');
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(result.error[key], value, result.error.message);
  }
}

test('a call ends as soon as the provider stops, and names it', async t => {
  const { runtime, plugins, ctx } = await pair(t, { wait: never });
  for (const pending of [
    () => plugins.call(b, 'wait'),
    () => plugins.invoke(b, 'wait'),
  ]) {
    const call = pending();
    await runtime.enable(b, false);
    await rejectsSoon(call, { code: 'closed', provider: b });
    assert.equal(ctx.signal.aborted, false);
    await runtime.enable(b, true);
    await runtime.activate(b);
  }
});

test('a call ends as soon as the caller stops', async t => {
  const { runtime, plugins } = await pair(t, { wait: never });
  const call = plugins.call(b, 'wait');
  await runtime.enable(a, false);
  await rejectsSoon(call, { code: 'disposed', provider: undefined });
});

test('a call can be cancelled and times out, and the provider hears of both', async t => {
  const signals = [];
  const { plugins } = await pair(t, ctx => {
    ctx.plugins.provide({
      wait: (_, { signal, callSignal }) => {
        signals.push([signal, callSignal]);
        return never();
      },
      quick: (_, { callSignal }) => {
        signals.push([callSignal]);
        return 1;
      },
    });
  });
  const stop = new AbortController();
  const call = plugins.invoke(b, 'wait', [], { signal: stop.signal });
  const reason = new Error('typed on');
  stop.abort(reason);
  await assert.rejects(call, error => error === reason);
  await rejectsSoon(plugins.invoke(b, 'wait', [], { timeoutMs: 10 }), {
    code: 'timeout',
    provider: b,
  });
  // The caller still runs, so what it registered with the provider stays.
  assert.deepEqual(
    signals.map(([lasting, call]) => [lasting.aborted, call.aborted]),
    [
      [false, true],
      [false, true],
    ]
  );
  const before = signals.length;
  await assert.rejects(
    plugins.invoke(b, 'wait', [], { signal: stop.signal }),
    error => error === reason
  );
  assert.equal(signals.length, before, 'Cancelled before it began');
  for (const timeoutMs of [0, -1, Number.NaN, Infinity]) {
    await assert.rejects(plugins.invoke(b, 'wait', [], { timeoutMs }), {
      code: 'invalid',
    });
  }
  // An answer in time does not look like a cancelled call later on.
  await plugins.invoke(b, 'quick', [], { timeoutMs: 10 });
  await delay(20);
  assert.equal(signals.at(-1)[0].aborted, false);
});

test('call() has a time limit too', async t => {
  const { plugins } = await pair(t, { wait: never });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const call = plugins.call(b, 'wait');
  t.mock.timers.tick(60_000);
  await assert.rejects(call, { code: 'timeout', provider: b });
});

test('each way in which a call fails has a code of its own', async t => {
  const broken = new Error('The provider threw this');
  const { runtime, plugins } = await pair(t, {
    fail: () => {
      throw broken;
    },
    refuse: () => {
      throw Object.assign(new Error('No such row'), { code: 'not_found' });
    },
    map: () => new Map(),
  });
  await rejectsSoon(plugins.call(b, 'nothing'), {
    code: 'not_found',
    provider: b,
  });
  await rejectsSoon(plugins.call(b, 'map'), { code: 'invalid', provider: b });
  await rejectsSoon(plugins.call('org.example.other', 'x'), {
    code: 'invalid',
    provider: undefined,
  });
  await assert.rejects(plugins.call(b, 'fail'), error => error === broken);
  await assert.rejects(plugins.call(b, 'refuse'), error => !error.provider);
  await runtime.enable(b, false);
  await rejectsSoon(plugins.call(b, 'fail'), {
    code: 'unavailable',
    provider: b,
  });
});

test('an unusable result shows up in the errors of the provider', async t => {
  t.mock.method(console, 'error', () => {});
  const { runtime, plugins } = await pair(t, { map: () => new Map() });
  await assert.rejects(plugins.call(b, 'map'), /map returned.*Map/);
  const { records } = runtime.entries.get(b).problems;
  assert.equal(records.length, 1);
  assert.equal(records[0].phase, 'service:map');
});

test('bytes and files arrive whole, and anything else is refused by name', async t => {
  let received;
  const { plugins } = await pair(t, {
    echo: value => (received = value),
    kind: value => typeof value,
  });
  const bytes = Uint8Array.from([1, 2, 3]).buffer;
  const blob = new Blob(['hello'], { type: 'text/plain' });
  const input = { bytes, list: [blob, null, undefined, 'x'], none: undefined };
  const output = await plugins.call(b, 'echo', input);
  assert.deepEqual([...new Uint8Array(output.bytes)], [1, 2, 3]);
  assert.equal(output.list[0].type, 'text/plain');
  assert.equal(await output.list[0].text(), 'hello');
  assert.deepEqual(output.list.slice(1), [null, undefined, 'x']);
  new Uint8Array(received.bytes)[0] = 9;
  assert.equal(new Uint8Array(bytes)[0], 1);
  assert.equal(new Uint8Array(output.bytes)[0], 1);
  assert.equal(await plugins.call(b, 'kind'), 'undefined');
  assert.equal(await plugins.call(b, 'echo', undefined), undefined);

  const own = JSON.parse('{"__proto__": {"admin": true}}');
  const copied = await plugins.call(b, 'echo', own);
  assert.equal(copied.admin, undefined);
  assert.deepEqual(Object.keys(copied), ['__proto__']);

  const cycle = {};
  cycle.self = [cycle];
  const shared = { x: 1 };
  assert.deepEqual(await plugins.call(b, 'echo', [shared, shared]), [
    { x: 1 },
    { x: 1 },
  ]);
  const cases = [
    [new Map(), /Map/],
    [new Uint8Array(2), /Uint8Array/],
    [new Date(), /Date/],
    [new (class Row {})(), /Row/],
    [() => {}, /function/],
    [Symbol('x'), /symbol/],
    [1n, /bigint/],
    [Number.NaN, /NaN/],
    [cycle, /itself/],
  ];
  received = undefined;
  for (const [value, message] of cases) {
    for (const wrapped of [value, { deep: [value] }]) {
      await assert.rejects(plugins.call(b, 'echo', wrapped), error => {
        assert.equal(error.code, 'invalid');
        assert.match(error.message, message);
        return true;
      });
    }
  }
  assert.equal(received, undefined);
  for (const value of [
    new ArrayBuffer(65 * 1024 * 1024),
    Object.assign([], { length: 2 ** 30 }),
  ]) {
    await assert.rejects(plugins.call(b, 'echo', value), { code: 'limit' });
  }
  let deep = 1;
  for (let i = 0; i < 100_000; i++) {
    deep = [deep];
  }
  await assert.rejects(plugins.call(b, 'echo', deep), { code: 'invalid' });
});

test('methods of a class are services, those of built-in classes are not', async t => {
  class Base {
    parent() {
      return 'parent';
    }
  }
  class Service extends Base {
    #name = 'service';
    name() {
      return this.#name;
    }
  }
  const { plugins, runtime } = await pair(t, () => new Service());
  assert.equal(await plugins.call(b, 'name'), 'service');
  assert.equal(await plugins.call(b, 'parent'), 'parent');
  for (const name of ['toString', 'constructor', '__defineGetter__']) {
    await assert.rejects(plugins.call(b, name), { code: 'not_found' });
  }
  runtime.entries.get(b).exports = new Map([['x', 1]]);
  await assert.rejects(plugins.call(b, 'clear'), { code: 'not_found' });
  function Old() {}
  Old.prototype = { old: () => 'old' };
  runtime.entries.get(b).exports = new Old();
  assert.equal(await plugins.call(b, 'old'), 'old');
});

test('provided methods learn who calls and when that plugin stops', async t => {
  const callers = [];
  const listeners = new Set();
  let registration;
  const next = await pair(
    t,
    ctx => {
      registration = ctx.plugins.provide({
        watch([name], caller) {
          callers.push(caller);
          listeners.add(name);
          caller.signal.addEventListener('abort', () => listeners.delete(name));
          return `a ${name}`;
        },
      });
      return { watch: () => 'the exported one', exported: () => 2 };
    },
    { consumer: { version: '1.2.3' } }
  );
  assert.equal(await next.plugins.call(b, 'watch', 'row'), 'a row');
  assert.equal(await next.plugins.call(b, 'exported'), 2);
  assert.equal(callers[0].id, a);
  assert.equal(callers[0].version, '1.2.3');
  assert.throws(() => next.other.plugins.provide({ watch() {} }), {
    code: 'conflict',
  });
  assert.throws(() => next.other.plugins.provide({ prefix: 'a' }), {
    code: 'invalid',
  });
  assert.equal(listeners.size, 1);
  await next.runtime.enable(a, false);
  assert.equal(callers[0].signal.aborted, true);
  assert.equal(listeners.size, 0);
  assert.equal(next.other.signal.aborted, false);

  await next.runtime.enable(a, true);
  const { plugins: again } = await next.runtime.activate(a);
  registration.dispose();
  assert.equal(await again.call(b, 'watch', 'row'), 'the exported one');
  await next.runtime.enable(b, false);
  assert.throws(() => next.other.plugins.provide({ late() {} }), {
    code: 'disposed',
  });
});

test('events reach declared listeners across restarts of the provider', async t => {
  const errors = t.mock.method(console, 'error', () => {});
  const { runtime, plugins, ctx } = await pair(
    t,
    ctx => ctx.plugins.emit('ready', { from: 'activate' }),
    { start: false }
  );
  const got = [];
  plugins.on(b, 'ready', () => {
    throw new Error('A bad listener');
  });
  const one = plugins.on(b, 'ready', payload => {
    got.push(payload);
    payload.from = 'changed by a listener';
  });
  const last = plugins.on(b, 'ready', payload => got.push(payload));
  plugins.on(b, 'other', assert.fail);
  await runtime.activate(b);
  assert.deepEqual(
    got.map(item => item.from),
    ['changed by a listener', 'activate']
  );
  assert.equal(errors.mock.callCount(), 1);
  one.dispose();
  await runtime.enable(b, false);
  await runtime.enable(b, true);
  await runtime.activate(b);
  assert.equal(got.length, 3);
  assert.throws(() => plugins.on('org.example.other', 'ready', () => {}), {
    code: 'invalid',
  });
  assert.throws(() => plugins.on(b, '', () => {}), { code: 'invalid' });
  assert.throws(() => ctx.plugins.emit('x', () => {}), { code: 'invalid' });
  assert.throws(() => ctx.plugins.emit('x', 'x'.repeat(2 ** 20)), {
    code: 'limit',
  });
  last.dispose();
  await runtime.enable(b, false);
  await runtime.enable(b, true);
  await runtime.activate(b);
  assert.equal(got.length, 3);
});

test('events of an incompatible provider and to a stopped listener are dropped', async t => {
  const { plugins, other, runtime } = await pair(t, undefined, {
    provides: { version: '2.0.0' },
  });
  plugins.on(b, 'ready', assert.fail);
  other.plugins.emit('ready');
  const next = await pair(t);
  next.plugins.on(b, 'ready', assert.fail);
  await next.runtime.enable(a, false);
  next.other.plugins.emit('ready');
  await runtime.enable(b, false);
  assert.throws(() => other.plugins.emit('ready'), { code: 'disposed' });
});

test('status says why a provider does not run, and activate() starts only one that may', async t => {
  let starts = 0;
  const { runtime, plugins } = await pair(t, () => void starts++, {
    start: false,
  });
  const seen = [];
  plugins.onDidChange(b, ({ status, reason }) => seen.push(reason ?? status));
  assert.deepEqual(plugins.status(b), {
    status: 'inactive',
    version: '1.0.0',
    reason: 'not-started',
  });
  const [first, second] = await Promise.all([
    plugins.activate(b),
    plugins.activate(b),
  ]);
  assert.deepEqual(first, { status: 'available', version: '1.0.0' });
  assert.deepEqual(second, first);
  assert.equal((await plugins.activate(b)).status, 'available');
  assert.equal(starts, 1);
  await runtime.enable(b, false);
  assert.equal(plugins.status(b).reason, 'disabled');
  await rejectsSoon(plugins.activate(b), { code: 'unavailable', provider: b });
  await runtime.enable(b, true);
  assert.equal(starts, 1);
  await runtime.removeCatalogPlugin(b);
  await rejectsSoon(plugins.activate(b), { code: 'unavailable', provider: b });
  assert.equal(starts, 1);
  assert.deepEqual(seen, ['available', 'disabled', 'not-started', 'missing']);
});

test('activate() reports a provider that fails, and can be given up', async t => {
  t.mock.method(console, 'error', () => {});
  const failing = await pair(
    t,
    () => {
      throw new Error('No room');
    },
    { start: false }
  );
  await assert.rejects(failing.plugins.activate(b), error => {
    assert.equal(error.code, 'unavailable');
    assert.equal(error.provider, b);
    assert.match(error.message, /could not start: No room/);
    return true;
  });
  assert.equal(failing.plugins.status(b).reason, 'failed');

  const slow = await pair(t, never, {
    start: false,
    host: { timeout: 200 },
  });
  await rejectsSoon(slow.plugins.activate(b, { timeoutMs: 10 }), {
    code: 'timeout',
  });
  const stop = new AbortController();
  const waiting = slow.plugins.activate(b, { signal: stop.signal });
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await delay(250);
});

test('activate() waits for a provider that is still loading', async t => {
  const runtime = createHost();
  t.after(() => runtime.enable(a, false).catch(() => {}));
  let load = async () => ({});
  await runtime.load([
    fixture(a, optional, { activate: ctx => ctx }),
    { ...fixture(b), load: () => load() },
  ]);
  await runtime.start();
  const { plugins } = await runtime.activate(a);
  await runtime.enable(b, false);

  let finish;
  const slowly = plugin => {
    load = () => new Promise(resolve => (finish = () => resolve(plugin)));
    const enabling = runtime.enable(b, true);
    return delay(20).then(() => ({ enabling }));
  };
  const first = await slowly({});
  assert.equal(plugins.status(b).reason, 'not-started');
  assert.notEqual(runtime.entries.get(b).status, 'configured');
  await rejectsSoon(plugins.activate(b, { timeoutMs: 10 }), {
    code: 'timeout',
  });
  const waiting = plugins.activate(b);
  finish();
  assert.equal((await waiting).status, 'available');
  await first.enabling;
  await runtime.enable(b, false);

  // What it turned out to be, and not only that it is unavailable.
  const second = await slowly({ configure() {} });
  const refused = plugins.activate(b);
  finish();
  await rejectsSoon(refused, { code: 'unavailable', provider: b });
  await assert.rejects(refused, /it is pending-reload/);
  await second.enabling;
});

test('a plugin that is on but cannot run is not called switched off', async t => {
  t.mock.method(console, 'error', () => {});
  const reasonFor = async (changes, plugin, storage = memory()) => {
    const runtime = createHost({ storage });
    await runtime.load([
      fixture(a, optional, { activate: ctx => ctx }),
      fixture(b, changes, plugin),
    ]);
    await runtime.start();
    const { plugins } = await runtime.activate(a);
    await runtime.activate(b).catch(() => {});
    const { reason } = plugins.status(b);
    const { status } = runtime.entries.get(b);
    await runtime.enable(a, false);
    return [reason, status];
  };
  assert.deepEqual(
    await reasonFor({ dependencies: { 'org.example.none': '^1' } }),
    ['blocked', 'disabled']
  );
  assert.deepEqual(await reasonFor({ platforms: ['ios'] }), [
    'blocked',
    'disabled',
  ]);
  const storage = memory();
  const seen = [];
  for (let start = 0; start < 4; start++) {
    const failing = {
      activate() {
        throw new Error('No room');
      },
    };
    seen.push(await reasonFor({}, failing, storage));
  }
  assert.deepEqual(seen, [
    ['failed', 'failed'],
    ['failed', 'failed'],
    ['failed', 'failed'],
    ['failed', 'disabled'],
  ]);
});

test('commands of another plugin get copies, and end with either plugin', async t => {
  const logged = t.mock.method(console, 'debug', () => {});
  let kept;
  const { runtime, ctx, other } = await pair(
    t,
    ctx => {
      ctx.commands.register('provider.run', (value, how) => {
        kept = value;
        value.data = 'changed';
        return how === 'wait' ? never() : how === 'panel' ? new Map() : value;
      });
    },
    {
      provides: command('provider.run'),
      consumer: command('consumer.run', optional),
    }
  );
  const input = { data: 'mine' };
  const output = await ctx.commands.execute('provider.run', input);
  assert.equal(input.data, 'mine');
  assert.deepEqual(output, { data: 'changed' });
  assert.notEqual(output, kept);
  await assert.rejects(ctx.commands.execute('provider.run', { fn() {} }), {
    code: 'invalid',
  });
  assert.equal(
    await ctx.commands.execute('provider.run', {}, 'panel'),
    undefined,
    'It has worked, so it does not fail'
  );
  assert.match(logged.mock.calls.at(-1).arguments[0], /provider\.run.*Map/);

  const pending = ctx.commands.execute('provider.run', {}, 'wait');
  await delay(0);
  await runtime.enable(b, false);
  await rejectsSoon(pending, { code: 'closed', provider: b });
  await runtime.enable(b, true);
  await runtime.activate(b);
  const last = ctx.commands.execute('provider.run', {}, 'wait');
  await delay(0);
  await runtime.enable(a, false);
  await rejectsSoon(last, { code: 'disposed' });
  assert.equal(other.signal.aborted, true);
});

test('a plugin passes its own commands what it likes', async t => {
  const { ctx } = await pair(t, undefined, {
    consumer: command('consumer.run', optional),
  });
  const shared = { fn() {} };
  ctx.commands.register('consumer.run', value => value);
  assert.equal(await ctx.commands.execute('consumer.run', shared), shared);
});

test('the reason why the owner of a command cannot start reaches the caller', async t => {
  t.mock.method(console, 'error', () => {});
  const { ctx } = await pair(
    t,
    () => {
      throw new Error('No room');
    },
    { provides: command('provider.run'), start: false }
  );
  await assert.rejects(ctx.commands.execute('provider.run'), /No room/);
});

test('a command that has nobody waiting for it any more does not run', async t => {
  const gate = Promise.withResolvers();
  let ran = 0;
  const { runtime, ctx } = await pair(
    t,
    async ctx => {
      ctx.commands.register('provider.run', () => ran++);
      await gate.promise;
    },
    { provides: command('provider.run'), start: false }
  );
  const pending = ctx.commands.execute('provider.run');
  await runtime.enable(a, false);
  await rejectsSoon(pending, { code: 'disposed' });
  gate.resolve();
  await runtime.activate(b);
  await delay(0);
  assert.equal(ran, 0);
});

test("AFFiNE's commands are listed on request and take no arguments", async t => {
  const ran = [];
  const { ctx } = await pair(t, undefined, {
    consumer: command('consumer.run', optional),
    host: {
      execute: id => {
        ran.push(id);
        return { live: true };
      },
      nativeCommands: () => [
        { id: 'affine:go', title: 'Go' },
        { id: 'consumer.run', title: 'The palette lists it too' },
      ],
    },
  });
  const { commands } = ctx;
  const all = { includeApp: true };
  assert.deepEqual(
    commands.list().map(item => item.id),
    ['consumer.run']
  );
  assert.deepEqual(
    commands.list(all).map(({ id, title, app }) => [id, title, app]),
    [
      ['consumer.run', 'consumer.run', undefined],
      ['affine:go', 'Go', true],
    ]
  );
  assert.equal(commands.has('affine:go'), false);
  assert.equal(commands.has('affine:go', all), true);
  assert.equal(commands.has('affine:gone', all), false);
  assert.equal(commands.has('consumer.run', all), true);
  assert.equal(await commands.execute('affine:go'), undefined);
  await assert.rejects(commands.execute('affine:go', 1), { code: 'invalid' });
  await assert.rejects(commands.execute('affine:gone', 1), {
    code: 'not_found',
  });
  assert.deepEqual(ran, ['affine:go']);
});

test('a click or an event while a plugin starts runs the command once it can', async t => {
  const c = 'org.example.dependent';
  const contexts = {};
  let ready = false;
  const runtime = createHost({ timeout: 2000 });
  t.after(() => runtime.enable(b, false).catch(() => {}));
  await runtime.load([
    fixture(
      b,
      command('provider.run', { optionalDependencies: { [c]: '^1' } }),
      {
        async activate(ctx) {
          contexts.b = ctx;
          ctx.commands.register('provider.run', () => ready);
          await delay(200);
          ready = true;
        },
      }
    ),
    fixture(c, command('dependent.run', { dependencies: { [b]: '^1' } }), {
      activate: ctx => void ctx.commands.register('dependent.run', () => ready),
    }),
  ]);
  await runtime.start();
  // Also after a restart, whose time counts anew.
  for (let run = 0; run < 2; run++) {
    ready = false;
    const starting = runtime.activate(b);
    await delay(50);
    const { commands, plugins } = contexts.b;
    assert.deepEqual(
      await Promise.all([
        commands.execute('provider.run'),
        commands.execute('dependent.run'),
        plugins.activate(c).then(({ status }) => status),
      ]),
      [true, true, 'available']
    );
    await starting;
    assert.equal(runtime.entries.get(b).status, 'active');
    await runtime.enable(b, false);
    await delay(run ? 0 : 1000);
    await runtime.enable(b, true);
    await runtime.enable(c, true);
  }
});

test('a starting plugin cannot wait for itself or for one that waits for it', async t => {
  const failures = {};
  const attempt = async (name, work) => {
    const started = performance.now();
    await work.catch(error => (failures[name] = error));
    assert(performance.now() - started < 1000, `${name} waited`);
  };
  const c = 'org.example.dependent';
  // The host waits for half of this time, in case activate() does not wait.
  const runtime = createHost({ timeout: 1000 });
  await runtime.load([
    fixture(
      b,
      command('provider.run', {
        optionalDependencies: { [c]: '^1', [a]: '^1' },
      }),
      {
        async activate(ctx) {
          ctx.commands.register('provider.run', () => 'b');
          await attempt('self', ctx.commands.execute('provider.run'));
          await attempt('dependent', ctx.commands.execute('dependent.run'));
          await attempt('service', ctx.plugins.activate(c));
          // a waits for b then, which it does not require.
          await attempt('other', ctx.plugins.activate(a));
        },
      }
    ),
    fixture(c, command('dependent.run', { dependencies: { [b]: '^1' } }), {
      activate: ctx => void ctx.commands.register('dependent.run', () => 'c'),
    }),
    fixture(a, optional, {
      activate: ctx => attempt('back', ctx.plugins.activate(b)),
    }),
  ]);
  await runtime.start();
  await runtime.activate(b);
  for (const name of ['self', 'dependent', 'service', 'back']) {
    assert.equal(failures[name]?.code, 'unavailable', name);
    assert.match(failures[name].message, /until activation finishes/);
  }
  assert.equal(failures.other, undefined);
  assert.equal(runtime.entries.get(b).status, 'active');
  // Afterwards all of it works.
  assert.equal(await runtime.execute('dependent.run'), 'c');
  assert.equal(await runtime.execute('provider.run'), 'b');
  t.after(() => runtime.enable(b, false).catch(() => {}));
});

test('the palette names the commands of the app', async () => {
  const { commandPalette } = await loadModule('../src/palette.ts');
  const { nativeCommands } = commandPalette(
    () => ({
      AffineCommandRegistry: {
        getAll: () => [{ id: 'affine:go', label: { title: 'Go' } }],
      },
    }),
    () => undefined
  );
  assert.deepEqual(nativeCommands(), [{ id: 'affine:go', title: 'Go' }]);
  assert.deepEqual(
    commandPalette(
      () => undefined,
      () => undefined
    ).nativeCommands(),
    []
  );
});

test('chat hears why a plugin that is on does not run', async t => {
  const { describePlugins } = await loadModule('../src/ai-plugins.ts');
  const off = fixture(a);
  off.enabled = false;
  const runtime = createHost();
  t.after(() => runtime.enable(a, false).catch(() => {}));
  await runtime.load([
    off,
    fixture(b, { dependencies: { 'org.example.none': '^1' } }),
  ]);
  const { plugins } = describePlugins(runtime);
  assert.deepEqual(
    plugins.map(({ id, state, why }) => ({ id, state, why })),
    [
      { id: a, state: 'off', why: 'The user has not turned it on.' },
      { id: b, state: 'off', why: runtime.entries.get(b).reason },
    ]
  );
  assert.match(plugins[1].why, /org\.example\.none/);
});
