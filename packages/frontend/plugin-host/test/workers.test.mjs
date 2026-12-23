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

test('calls are matched with their answers, progress and errors', async () => {
  const { create } = await setup();
  const worker = create();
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
  worker.reply({ affineExt: 'ready' });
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

test('cancelling and time limits reject at once and tell the worker', async () => {
  const { create } = await setup();
  const worker = create();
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
  const worker = create();
  worker.reply({ affineExt: 'ready' });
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
