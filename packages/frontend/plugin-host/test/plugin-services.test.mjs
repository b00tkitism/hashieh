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

test('revoking an optional provider grant cannot reduce the authority required from the caller', async t => {
  const grant = 'notes.export';
  const base = { sdkVersion: '1.1.0' };
  const consumer = {
    ...base,
    capabilities: [grant],
    dependencies: { [b]: '^1' },
    optionalDependencies: {},
  };
  const provides = command('provider.run', {
    ...base,
    optionalCapabilities: [grant],
  });
  let calls = 0;
  const { runtime, ctx, plugins, other } = await pair(
    t,
    ctx => {
      ctx.commands.register('provider.run', () => ++calls);
      ctx.plugins.provide({ read: () => ++calls });
      return { current: () => ++calls };
    },
    { consumer, provides }
  );
  runtime.grants.set(runtime.entries.get(b), [grant], true);
  const handle = plugins.exports(b);
  plugins.on(b, 'value', () => ++calls);
  assert.equal(await plugins.call(b, 'read'), 1);
  runtime.grants.set(runtime.entries.get(b), [grant], false);
  const denied = { code: 'permission_denied', provider: b };
  await assert.rejects(plugins.call(b, 'read'), denied);
  await assert.rejects(ctx.commands.execute('provider.run'), denied);
  assert.throws(() => handle.current(), denied);
  other.plugins.emit('value');
  assert.equal(calls, 1);
  assert.deepEqual(plugins.describe(b, 'read').requires, [grant]);
});

test('same-turn disposal suppresses results from required dependency methods', async t => {
  const consumer = { dependencies: { [b]: '^1' }, optionalDependencies: {} };
  const { plugins, runtime } = await pair(
    t,
    {
      current() {
        runtime.entries.get(b).lifetime.dispose();
        return 'closed provider';
      },
    },
    { consumer }
  );
  const held = plugins.exports(b).current;
  assert.throws(() => held(), { code: 'closed', provider: b });
});

test('withdrawal aborts active calls and registration can be replaced safely', async t => {
  let signal;
  const { plugins, other } = await pair(t, {});
  const offer = other.plugins.provide({
    value(_, caller) {
      signal = caller.callSignal;
      return never();
    },
  });
  const pending = plugins.call(b, 'value');
  offer.dispose();
  await rejectsSoon(pending, { code: 'closed', provider: b });
  assert.equal(signal.aborted, true);
  other.plugins.provide({ value: () => 6 });
  assert.equal(await plugins.call(b, 'value'), 6);
});

test('service values, listeners and event bursts have bounded costs and recover', async t => {
  const { plugins, other, runtime } = await pair(t, {});
  const listeners = [];
  let count = 0;
  for (let i = 0; i < 256; i++)
    listeners.push(plugins.on(b, 'tick', () => count++));
  assert.throws(() => plugins.on(b, 'extra', () => {}), { code: 'limit' });
  other.plugins.emit('tick', 1);
  assert.equal(count, 256);
  for (const listener of listeners) listener.dispose();
  for (let i = 1; i < 1024; i++) other.plugins.emit('tick');
  assert.throws(() => other.plugins.emit('tick'), { code: 'limit' });
  assert.equal(runtime.pluginEvents.signals.size, 0);
  await delay(1);
  assert.throws(
    () => other.plugins.emit('tick', new Blob(['x'.repeat(2 ** 20)])),
    { code: 'limit' }
  );
  const sparse = [];
  sparse.length = 100_001;
  assert.throws(() => other.plugins.emit('tick', sparse), {
    code: 'limit',
  });
  plugins.on(b, 'tick', () => ++count);
  other.plugins.emit('tick');
  assert.equal(count, 257);
});

test('native workspace downgrades stop protected calls while a different owner remains usable', async t => {
  const grant = { capabilities: ['workspace.write'] };
  const { plugins, runtime, other } = await pair(
    t,
    { wait: never, read: () => 42 },
    {
      consumer: {
        ...grant,
        dependencies: { [b]: '^1' },
        optionalDependencies: {},
      },
      provides: grant,
    }
  );
  const heard = [];
  const { binding } = runtime;
  binding.workspace = { id: 'temporary' };
  binding.canWriteWorkspace = true;
  plugins.on(b, 'tick', n => heard.push(n));
  const pending = plugins.call(b, 'wait');
  other.plugins.emit('tick', 1);
  binding.canWriteWorkspace = false;
  binding.accessChanged.emit();
  const denied = { code: 'permission_denied', provider: b };
  await rejectsSoon(pending, denied);
  await assert.rejects(plugins.call(b, 'read'), denied);
  other.plugins.emit('tick', 2);
  assert.deepEqual(heard, [1]);
  binding.canWriteWorkspace = true;
  assert.equal(await plugins.call(b, 'read'), 42);
  binding.workspace = undefined;
});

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

test('provider and command failures cross only as bounded host errors', async t => {
  t.mock.method(console, 'error', () => {});
  const privateData = { value: 'private example' };
  let reads = 0;
  const thrown = Object.defineProperty(privateData, 'message', {
    get() {
      ++reads;
      return 'private example';
    },
  });
  const { ctx, plugins } = await pair(
    t,
    ctx => {
      ctx.commands.register('provider.run', () => {
        throw thrown;
      });
      ctx.plugins.provide({
        sync() {
          throw thrown;
        },
        async later() {
          throw thrown;
        },
        result() {
          return {
            get field() {
              ++reads;
              throw thrown;
            },
          };
        },
      });
      return {
        get property() {
          ++reads;
          throw thrown;
        },
      };
    },
    { provides: command('provider.run') }
  );
  for (const [result, code] of [
    [() => plugins.call(b, 'sync'), 'provider_failed'],
    [() => plugins.invoke(b, 'later'), 'provider_failed'],
    [() => ctx.commands.execute('provider.run'), 'provider_failed'],
    [() => plugins.call(b, 'result'), 'invalid'],
    [() => plugins.call(b, 'property'), 'not_found'],
  ]) {
    await assert.rejects(result(), error => {
      assert.equal(error.code, code);
      assert.equal(error.provider, b);
      assert.equal(error.cause, undefined);
      assert.notEqual(error, thrown);
      assert.doesNotMatch(error.message, /private example/);
      return true;
    });
  }
  assert.equal(reads, 0);
});

test('service contracts are discoverable and independently versioned', async t => {
  let calls = 0;
  const { plugins, other } = await pair(t, ctx => {
    ctx.plugins.provide({ read: () => ++calls }, { version: '2.1.0' });
  });
  assert.equal(plugins.describe(b, 'missing'), undefined);
  assert.deepEqual(plugins.describe(b, 'read'), {
    version: '2.1.0',
    requires: [],
  });
  assert.equal(await plugins.invoke(b, 'read', [], { contract: '^2' }), 1);
  await assert.rejects(plugins.invoke(b, 'read', [], { contract: '^3' }), {
    code: 'version',
    provider: b,
  });
  await assert.rejects(plugins.invoke(b, 'read', [], { contract: '???' }), {
    code: 'invalid',
  });
  assert.equal(calls, 1);
  const provide = (name, options) =>
    other.plugins.provide({ [name]: () => 1 }, options);
  for (const name of [
    '',
    'a'.repeat(151),
    '__proto__',
    'constructor',
    'prototype',
  ]) {
    assert.throws(() => provide(name), { code: 'invalid' });
  }
  assert.throws(() => provide('new', { version: 'invalid' }), {
    code: 'invalid',
  });
  assert.throws(() => provide('new', { requires: ['unknown'] }), {
    code: 'invalid',
  });
  assert.throws(() => provide('new', { requires: ['records.read'] }), {
    code: 'invalid',
  });
});

test('revocation interrupts delegated work, events and commands without affecting public work', async t => {
  const grant = 'notes.export';
  const permissions = { sdkVersion: '1.1.0', capabilities: [grant] };
  let calls = 0;
  const heard = [];
  let callSignal;
  const { plugins, runtime, other, ctx } = await pair(
    t,
    ctx => {
      ctx.commands.register('provider.run', () => ++calls);
      ctx.plugins.provide({
        wait(_, caller) {
          callSignal = caller.callSignal;
          return never();
        },
        read: () => ++calls,
      });
    },
    { consumer: permissions, provides: command('provider.run', permissions) }
  );
  const access = (id, value) =>
    runtime.grants.set(runtime.entries.get(id), [grant], value);
  const denied = { code: 'permission_denied', provider: b };
  assert.deepEqual(plugins.describe(b, 'read')?.requires, [grant]);
  const subscription = plugins.on(b, 'changed', n => heard.push(n));
  other.plugins.emit('changed', 1);
  assert.equal(await plugins.call(b, 'read'), 1);
  for (const owner of [a, b]) {
    const pending = plugins.call(b, 'wait');
    assert.equal(callSignal.aborted, false);
    access(owner, false);
    await rejectsSoon(pending, denied);
    assert.equal(callSignal.aborted, true);
    await assert.rejects(plugins.call(b, 'read'), denied);
    await assert.rejects(ctx.commands.execute('provider.run'), denied);
    other.plugins.emit('changed', 2);
    assert.deepEqual(heard, [1]);
    access(owner, true);
  }
  assert.equal(await ctx.commands.execute('provider.run'), 2);
  other.plugins.emit('changed', 3);
  assert.deepEqual(heard, [1, 3]);
  subscription.dispose();
  assert.equal(runtime.pluginEvents.signals.size, 0);
  assert.equal(calls, 2);
});

test('a provider cannot lend undeclared grants through calls, events, commands or required exports', async t => {
  let calls = 0;
  const { plugins, ctx, other } = await pair(
    t,
    ctx => {
      ctx.commands.register('provider.run', () => ++calls);
      return { read: () => ++calls };
    },
    {
      consumer: { dependencies: { [b]: '^1' }, optionalDependencies: {} },
      provides: command('provider.run', {
        sdkVersion: '1.1.0',
        capabilities: ['notes.export'],
      }),
    }
  );
  const denied = { code: 'permission_denied', provider: b };
  await assert.rejects(plugins.call(b, 'read'), denied);
  await assert.rejects(ctx.commands.execute('provider.run'), denied);
  assert.throws(() => plugins.exports(b), denied);
  plugins.on(b, 'changed', () => calls++);
  other.plugins.emit('changed', 1);
  assert.equal(calls, 0);
});

test('required exports honor extra method requirements even on previously held functions', async t => {
  const consumer = {
    dependencies: { [b]: '^1' },
    optionalDependencies: {},
    capabilities: [],
  };
  const provides = { sdkVersion: '1.1.0', capabilities: ['storage'] };
  let calls = 0;
  const { plugins, other } = await pair(
    t,
    {
      privateValue: () => ++calls,
      publicValue: () => 'ok',
    },
    { consumer, provides }
  );
  const held = plugins.exports(b).privateValue;
  other.plugins.provide(
    { privateValue: () => ++calls },
    { requires: ['storage'] }
  );
  const denied = { code: 'permission_denied', provider: b };
  assert.deepEqual(plugins.describe(b, 'privateValue').requires, ['storage']);
  await assert.rejects(plugins.call(b, 'privateValue'), denied);
  assert.throws(() => held(), denied);
  assert.throws(() => plugins.exports(b).privateValue(), denied);
  assert.equal(plugins.exports(b).publicValue(), 'ok');
  assert.equal(calls, 0);
});

test('Z02 a new contract stops legacy callbacks and pending calls for that method only', async t => {
  let notify;
  let disposed = 0;
  let complete;
  const waiting = new Promise(resolve => {
    complete = resolve;
  });
  const { plugins, other } = await pair(
    t,
    {
      read: () => waiting,
      unrelated: () => waiting,
      onDidChange(fn) {
        notify = fn;
        return { dispose: () => ++disposed };
      },
    },
    {
      consumer: {
        dependencies: { [b]: '^1' },
        optionalDependencies: {},
        capabilities: [],
      },
      provides: { sdkVersion: '1.1.0', capabilities: ['storage'] },
    }
  );
  const handle = plugins.exports(b);
  const seen = [];
  const sub = handle.onDidChange(n => seen.push(n));
  notify(1);
  const invoke = plugins.invoke(b, 'read').catch(error => error.code);
  const held = handle.read().catch(error => error.code);
  const unrelated = plugins.invoke(b, 'unrelated');
  const offer = other.plugins.provide(
    { read: () => 7, onDidChange: () => 8 },
    { requires: ['storage'] }
  );
  notify(2);
  offer.dispose();
  notify(3);
  complete(4);
  assert.deepEqual(
    [await invoke, await held, await unrelated],
    ['closed', 'closed', 4]
  );
  assert.deepEqual(seen, [1]);
  assert.equal(disposed, 1);
  assert.equal(await plugins.invoke(b, 'read'), 4);
  sub.dispose();
  assert.equal(disposed, 1);
});

test('service lifetimes capture account, workspace and call cancellation without sharing reasons', async t => {
  const calls = [];
  const { runtime, plugins } = await pair(t, ctx => {
    ctx.plugins.provide({
      wait(_, caller) {
        calls.push(caller);
        return never();
      },
    });
  });
  const stop = new AbortController();
  const waiting = plugins.invoke(b, 'wait', [], { signal: stop.signal });
  const reason = { private: true };
  stop.abort(reason);
  await assert.rejects(waiting, e => e === reason);
  assert.equal(calls[0].callSignal.aborted, true);
  assert.notEqual(calls[0].callSignal.reason, reason);
  for (const change of [
    () => runtime.setDataAccount('another'),
    () => {
      runtime.binding.workspaceRevision++;
      runtime.binding.activeChanged.emit();
    },
  ]) {
    const pending = plugins.invoke(b, 'wait', [], { timeoutMs: 2000 });
    change();
    await rejectsSoon(pending, { code: 'stale', provider: b });
    assert.equal(calls.at(-1).callSignal.aborted, true);
  }
});

test('required exports are detached and revocable, including callback registration', async t => {
  let notify;
  let disposed = 0;
  const data = { active: true };
  const manifest = { sdkVersion: '1.1.0', capabilities: ['notes.export'] };
  const { runtime, plugins } = await pair(
    t,
    {
      data,
      current: () => data,
      async read() {
        return data;
      },
      onDidChange(fn) {
        notify = fn;
        return {
          dispose() {
            ++disposed;
          },
        };
      },
    },
    {
      consumer: {
        ...manifest,
        dependencies: { [b]: '^1' },
        optionalDependencies: {},
      },
      provides: manifest,
    }
  );
  const handle = plugins.exports(b);
  const seen = [];
  for (const copy of [handle.data, handle.current(), await handle.read()]) {
    assert.deepEqual(copy, data);
    assert.notEqual(copy, data);
    copy.active = false;
  }
  const sub = handle.onDidChange(n => seen.push(n));
  notify(data);
  assert.notEqual(seen[0], data);
  runtime.grants.set(runtime.entries.get(a), ['notes.export'], false);
  assert.throws(() => handle.current(), { code: 'permission_denied' });
  assert.throws(() => handle.data, { code: 'permission_denied' });
  notify(data);
  sub.dispose();
  assert.equal(disposed, 1);
  assert.deepEqual(seen, [data]);
});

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
  for (const method of ['fail', 'refuse']) {
    await rejectsSoon(plugins.call(b, method), {
      code: 'provider_failed',
      provider: b,
      cause: undefined,
    });
  }
  await runtime.enable(b, false);
  await rejectsSoon(plugins.call(b, 'fail'), {
    code: 'unavailable',
    provider: b,
  });
});

test('an unusable result shows up in the errors of the provider', async t => {
  t.mock.method(console, 'error', () => {});
  const { runtime, plugins } = await pair(t, { map: () => new Map() });
  await rejectsSoon(plugins.call(b, 'map'), {
    code: 'invalid',
    provider: b,
    cause: undefined,
  });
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
    assert.doesNotMatch(error.message, /No room/);
    assert.equal(error.cause, undefined);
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
  assert.match(logged.mock.calls.at(-1).arguments[0], /provider\.run/);
  assert.doesNotMatch(logged.mock.calls.at(-1).arguments[0], /Map/);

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

test('a failed command start keeps the provider error private', async t => {
  t.mock.method(console, 'error', () => {});
  const { ctx } = await pair(
    t,
    () => {
      throw new Error('No room');
    },
    { provides: command('provider.run'), start: false }
  );
  await rejectsSoon(ctx.commands.execute('provider.run'), {
    code: 'unavailable',
    provider: b,
    cause: undefined,
  });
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
