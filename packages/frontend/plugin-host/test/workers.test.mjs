import assert from 'node:assert/strict';
import { after, test } from 'node:test';

import { createHost, fixture, id } from './host-fixture.mjs';

const code = expected => error => {
  assert.equal(error.name, 'PluginError');
  assert.equal(error.code, expected);
  return true;
};
const original = globalThis.Worker;
after(() => {
  globalThis.Worker = original;
});

// The other side of the protocol, without a thread.
class FakeWorker extends EventTarget {
  static live = 0;
  received = [];
  terminated = false;
  constructor(url, options) {
    super();
    Object.assign(this, { url, options });
    FakeWorker.live++;
  }
  terminate() {
    if (!this.terminated) {
      this.terminated = true;
      FakeWorker.live--;
    }
  }
  postMessage(message, transfer = []) {
    this.received.push(structuredClone(message, { transfer }));
  }
  /** The worker has called serveWorker. */
  ready() {
    this.reply({ affineExt: 'ready' });
    return this;
  }
  reply(data) {
    this.dispatchEvent(new MessageEvent('message', { data }));
  }
  crash(message) {
    this.dispatchEvent(Object.assign(new Event('error'), { message }));
  }
}
globalThis.Worker = FakeWorker;

async function setup() {
  const runtime = createHost();
  const source = {
    ...fixture(id, {}, { activate: ctx => ctx }),
    assets: new Map([['dist/worker.js', new Blob([''])]]),
  };
  await runtime.load([source]);
  await runtime.start();
  const ctx = await runtime.activate(id);
  return { runtime, ctx, create: () => ctx.createWorker('dist/worker.js') };
}

test('terminated workers leave nothing registered', async () => {
  const { runtime, ctx, create } = await setup();
  create().terminate();
  const before = ctx.diagnostics.snapshot();
  for (let i = 0; i < 100; i++) {
    const worker = create();
    assert.equal(ctx.diagnostics.snapshot().workers, 1);
    if (i % 2) {
      worker.terminate();
    }
    worker.dispose();
  }
  const { subscriptions, resources, workers } = ctx.diagnostics.snapshot();
  assert.equal(subscriptions, before.subscriptions);
  assert.deepEqual(resources, before.resources);
  assert.equal(workers, 0);
  assert.equal(FakeWorker.live, 0);

  const kept = create();
  assert(kept instanceof FakeWorker);
  await runtime.enable(id, false);
  assert.equal(kept.terminated, true);
});

test('a plugin cannot start more workers than the limit', async () => {
  const { ctx, create } = await setup();
  const workers = Array.from({ length: 8 }, create);
  assert.throws(create, code('limit'));
  workers[3].terminate();
  create();
  assert.equal(ctx.diagnostics.snapshot().workers, 8);
});

test('Z17 silent workers time out without dispatching expired calls when ready', async t => {
  const { create } = await setup();
  const worker = create();
  t.after(() => worker.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = promise => promise.catch(e => e.code);
  const expired = result(worker.call('abandoned'));
  const long = result(worker.call('long', [], { timeoutMs: 120_000 }));
  t.mock.timers.tick(60_000);
  worker.ready();
  assert.deepEqual(
    worker.received.map(message => message.method),
    ['long']
  );
  assert.equal(await expired, 'timeout');
  const current = result(worker.call('current'));
  worker.reply({ affineExt: 'result', id: worker.received[0].id, value: 'ok' });
  assert.equal(await long, 'ok');
  t.mock.timers.tick(60_000);
  assert.equal(await current, 'timeout');
  assert.deepEqual(worker.received.at(-1), {
    affineExt: 'cancel',
    id: worker.received[1].id,
  });
});

test('Z17 cancelling while copying arguments cannot leave a hidden startup call', async t => {
  const { create } = await setup();
  const worker = create();
  t.after(() => worker.dispose());
  for (let i = 0; i < 65; ++i) {
    const stop = new AbortController();
    const input = {
      get value() {
        stop.abort();
        return i;
      },
    };
    await assert.rejects(
      worker.call('abandoned', [input], { signal: stop.signal }),
      {
        name: 'AbortError',
      }
    );
  }
  worker.ready();
  assert.deepEqual(worker.received, []);
  const next = worker.call('next');
  worker.reply({
    affineExt: 'result',
    id: worker.received[0].id,
    value: 'ready',
  });
  assert.equal(await next, 'ready');
});

test('Z17 pending work has a per-worker limit before transfer and releases capacity', async t => {
  const { create, ctx } = await setup();
  const worker = create();
  const other = create().ready();
  t.after(() => {
    worker.dispose();
    other.dispose();
  });
  const result = promise => promise.catch(e => e.code);
  const calls = Array.from({ length: 64 }, () => result(worker.call('wait')));
  const buffer = new ArrayBuffer(8);
  const extra = result(worker.call('extra', [buffer], { transfer: [buffer] }));
  assert.equal(buffer.byteLength, 8);
  assert.equal(await extra, 'limit');
  worker.ready();
  assert.equal(worker.received.length, 64);
  assert.equal(await result(worker.call('extra')), 'limit');
  const independent = result(other.call('independent'));
  other.reply({ affineExt: 'result', id: other.received[0].id, value: 3 });
  assert.equal(await independent, 3);
  worker.reply({ affineExt: 'result', id: worker.received[0].id, value: 2 });
  assert.equal(await calls.shift(), 2);
  calls.push(result(worker.call('again')));
  assert.equal(worker.received.at(-1).method, 'again');
  worker.terminate();
  assert.deepEqual(
    await Promise.all(calls),
    Array.from({ length: 64 }, () => 'closed')
  );
  assert.equal(ctx.diagnostics.snapshot().workers, 1);
});

test('calls are matched with their answers, progress and errors', async () => {
  const { create } = await setup();
  const worker = create().ready();
  const own = [];
  worker.onmessage = null;
  worker.addEventListener('message', ({ data }) => own.push(data));
  const steps = [];
  const buffer = new ArrayBuffer(4);
  const one = worker.call('one', [1, buffer], {
    transfer: [buffer],
    onProgress: value => steps.push(value),
  });
  const two = worker.call('two');
  const [first, second] = worker.received;
  assert.deepEqual([first.affineExt, first.method], ['call', 'one']);
  assert.deepEqual([second.method, second.args], ['two', []]);
  assert.equal(buffer.byteLength, 0);
  worker.reply({ affineExt: 'result', id: second.id, value: 'b' });
  worker.reply({ affineExt: 'progress', id: first.id, value: 0.5 });
  worker.reply({ affineExt: 'result', id: first.id, value: 'a' });
  worker.reply({ affineExt: 'result', id: first.id, value: 'late' });
  assert.deepEqual(await Promise.all([one, two]), ['a', 'b']);
  assert.deepEqual(steps, [0.5]);
  assert.deepEqual(own, []);
  worker.reply({ version: 1 });
  assert.deepEqual(own, [{ version: 1 }]);

  const failed = worker.call('fail');
  worker.reply({
    affineExt: 'error',
    id: worker.received.at(-1).id,
    error: { name: 'PluginError', code: 'not_found', message: 'No method' },
  });
  await assert.rejects(failed, code('not_found'));
  await assert.rejects(worker.call('x', [() => {}]), error => {
    assert.equal(error.code, 'invalid');
    assert.match(error.message, /^Could not send: (?!\w*Error)/);
    return true;
  });
});

test('calls wait until the worker listens, with the arguments they had', async () => {
  const { create } = await setup();
  const worker = create();
  const buffer = new Uint8Array([1, 2, 3]).buffer;
  const list = ['a'];
  const first = worker.call('first', [list, buffer], { transfer: [buffer] });
  const second = worker.call('second');
  const stop = new AbortController();
  const cancelled = worker.call('third', [], { signal: stop.signal });
  const late = worker.call('fourth', [], { timeoutMs: 10 });
  await assert.rejects(worker.call('fifth', [() => {}]), code('invalid'));
  assert.equal(buffer.byteLength, 0, 'transferred at once');
  list.push('b');
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(late, code('timeout'));
  assert.deepEqual(worker.received, [], 'the browser would drop them');
  // It belongs to the plugin, not to a call.
  worker.dispatchEvent(new Event('messageerror'));
  worker.ready();
  const third = worker.call('sixth');
  assert.deepEqual(
    worker.received.map(({ method }) => method),
    ['first', 'second', 'sixth']
  );
  const [{ args }] = worker.received;
  assert.deepEqual(args[0], ['a']);
  assert.deepEqual([...new Uint8Array(args[1])], [1, 2, 3]);
  for (const { id, method } of worker.received) {
    worker.reply({ affineExt: 'result', id, value: method });
  }
  assert.deepEqual(await Promise.all([first, second, third]), [
    'first',
    'second',
    'sixth',
  ]);
});

test('a worker that fails while it starts rejects calls until it is ready', async () => {
  const { create } = await setup();
  const error = { name: 'TypeError', message: 'no engine' };
  for (const fail of [
    worker => worker.crash('Uncaught TypeError: no engine'),
    worker => worker.reply({ affineExt: 'failed', error }),
  ]) {
    const worker = create();
    const waiting = worker.call('a');
    fail(worker);
    for (const call of [waiting, worker.call('b')]) {
      await assert.rejects(call, error => {
        assert.match(error.message, /^Worker failed: .*no engine/);
        return code('unavailable')(error);
      });
    }
    worker.ready();
    const call = worker.call('c');
    assert.deepEqual(
      worker.received.map(({ method }) => method),
      ['c']
    );
    worker.reply({
      affineExt: 'result',
      id: worker.received[0].id,
      value: 1,
    });
    assert.equal(await call, 1);
    worker.terminate();
    worker.ready();
    await assert.rejects(worker.call('d'), code('closed'));
  }
});

test('cancelling and time limits reject at once and tell the worker', async () => {
  const { create } = await setup();
  const worker = create().ready();
  const stop = new AbortController();
  const cancelled = worker.call('long', [], { signal: stop.signal });
  stop.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(
    worker.call('long', [], { timeoutMs: 10 }),
    code('timeout')
  );
  await assert.rejects(
    worker.call('long', [], { timeoutMs: -1 }),
    code('invalid')
  );
  assert.deepEqual(
    worker.received.map(({ affineExt }) => affineExt),
    ['call', 'cancel', 'call', 'cancel']
  );
  await assert.rejects(worker.call('long', [], { signal: stop.signal }), {
    name: 'AbortError',
  });
});

test('a crash, a missing script and a stopped plugin reject waiting calls', async () => {
  const { runtime, create } = await setup();
  const worker = create().ready();
  const crashed = [worker.call('a'), worker.call('b')];
  worker.crash('boom');
  for (const call of crashed) {
    await assert.rejects(call, code('unavailable'));
  }
  const again = worker.call('c');
  worker.terminate();
  await assert.rejects(again, code('closed'));
  await assert.rejects(worker.call('d'), code('closed'));

  const broken = create();
  const never = broken.call('a');
  broken.crash('');
  await assert.rejects(never, code('unavailable'));
  await assert.rejects(broken.call('b'), code('unavailable'));

  const stopped = create().call('a');
  const result = assert.rejects(stopped, { name: 'AbortError' });
  await runtime.enable(id, false);
  await result;
});
