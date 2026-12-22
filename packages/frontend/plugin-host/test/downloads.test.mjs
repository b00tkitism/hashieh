import assert from 'node:assert/strict';
import { test } from 'node:test';

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';

import { createDevice } from './device-fixture.mjs';
import { loadModule } from './load-module.mjs';

const id = 'org.example.drawing';
const other = 'org.example.notes';
const root = 'https://market.example.test/plugins/';
const base = `${root}${id}/`;
const realTimeout = setTimeout;

// Let IndexedDB, streams and hashing finish without moving the clock.
async function settle() {
  for (let i = 0; i < 40; i++) {
    await new Promise(setImmediate);
  }
}

async function advance(t, ms) {
  for (let elapsed = 0; elapsed < ms; elapsed += 500) {
    t.mock.timers.tick(500);
    await settle();
  }
}

// Move the clock until the work ends, however busy this machine is.
async function finish(t, work) {
  let done = false;
  const end = () => (done = true);
  work.then(end, end);
  for (let i = 0; i < 1_000 && !done; i++) {
    await advance(t, 500);
    await new Promise(resolve => realTimeout(resolve, 2));
  }
  assert(done, 'still running');
  return work;
}

const stalled = () =>
  new Response(
    new ReadableStream({ start: stream => stream.enqueue(new Uint8Array(1)) })
  );

const failures = {
  'HTTP 503': () => new Response('Restarting', { status: 503 }),
  'HTTP 429': () => new Response(null, { status: 429 }),
  'HTTP 408': () => new Response(null, { status: 408 }),
  'timed out': stalled,
  'text/html': () =>
    new Response('<!doctype html>', {
      headers: { 'Content-Type': 'text/html' },
    }),
  'invalid JSON': () => new Response(`[{"id":"${id}"`),
  'Expected plugin array': () => Response.json({ plugins: [] }),
};

for (const [name, respond] of Object.entries(failures)) {
  test(`a catalog answering "${name}" keeps the approved plugin, now and offline`, async t => {
    const device = createDevice(root);
    device.publish(id, '1.0.0');
    await (await device.start()).host.enable(id, true);

    const start = await device.open();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    device.respond = url => (url === `${root}index.json` ? respond() : null);
    const { host, errors } = await finish(t, start());
    assert.equal(host.entries.get(id)?.source.enabled, true);
    assert.equal(host.entries.get(id).status, 'configured');
    assert.equal(errors.length, 1);
    assert.match(errors[0], /saved plugin catalog/);
    assert(errors[0].includes(name), errors[0]);

    device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
    const offline = await device.start();
    assert.equal(offline.host.entries.get(id)?.status, 'configured');
    assert.deepEqual(offline.errors, []);
  });
}

test('a catalog error without a saved copy is still reported', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  device.respond = failures['HTTP 503'];
  const { host, errors } = await device.start();
  assert.equal(host.entries.size, 0);
  assert.match(errors.join(), /HTTP 503/);
});

test('an unreachable catalog is only reported while the device is online', async () => {
  const device = createDevice(root, {
    globalThis: { navigator: { onLine: true } },
  });
  device.publish(id, '1.0.0');
  await device.start();
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const { host, errors } = await device.start();
  assert.equal(host.entries.size, 1);
  assert.match(errors.join(), /saved plugin catalog: Failed to fetch/);
});

test('an invalid catalog saved by an earlier host is not a good copy', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const { saveBlob } = await loadModule('../src/resource.ts', device.globals);
  await saveBlob(`${root}index.json`, new Blob(['[{']));
  device.respond = failures['HTTP 503'];
  const { host, errors } = await device.start();
  assert.equal(host.entries.size, 0);
  assert.match(errors.join(), /HTTP 503/);
});

test('a broken catalog is reported even if an earlier host saved a web page', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const { saveBlob } = await loadModule('../src/resource.ts', device.globals);
  const page = new Blob(['<!doctype html>'], { type: 'text/html' });
  await saveBlob(`${root}index.json`, page);
  device.respond = failures['invalid JSON'];
  const broken = await device.start();
  assert.equal(broken.host.entries.size, 0);
  assert.match(broken.errors.join(), /invalid JSON/);

  // A server that itself answers with a page has no catalog.
  device.respond = failures['text/html'];
  assert.deepEqual((await device.start()).errors, []);
});

test('a withdrawn catalog is never described as a saved one', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await device.start();
  device.respond = () => new Response(null, { status: 404 });
  assert.deepEqual((await device.start()).errors, []);

  device.respond = failures['HTTP 503'];
  const { host, errors } = await device.start();
  assert.equal(host.entries.size, 0);
  assert.deepEqual(errors, ['Plugin catalog unavailable: HTTP 503']);

  device.respond = failures['text/html'];
  assert.deepEqual((await device.start()).errors, []);
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.deepEqual((await device.start()).errors, []);
});

test('large files may be slow, but never silent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const chunk = new Uint8Array(200 * 1024);
  let chunks = 10;
  let sent;
  let headers = true;
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch: async (_url, { signal }) => {
      if (!headers) {
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        );
      }
      sent = 0;
      return new Response(
        new ReadableStream({
          async pull(stream) {
            await new Promise(resolve => setTimeout(resolve, 1_000));
            if (sent++ < chunks) {
              stream.enqueue(chunk);
            } else if (chunks === 10) {
              stream.close();
            } else {
              await new Promise(() => {});
            }
          },
        })
      );
    },
  });
  let file = 0;
  const read = options => {
    const state = { settled: false };
    state.task = resource(`${root}${file++}`, options).finally(() => {
      state.settled = true;
    });
    // Rejections are checked below, after moving the clock.
    state.task.catch(() => {});
    return state;
  };
  const received = [];
  const slow = read({ onProgress: bytes => received.push(bytes) });
  await advance(t, 9_000);
  assert.equal(slow.settled, false);
  const { value } = await finish(t, slow.task);
  assert.equal(value.size, chunk.length * 10);
  assert.equal(received.length, 10);
  assert.equal(received.at(-1), value.size);

  // Startup waits for the catalog, so steady progress does not extend it.
  const index = read({ deadline: 'index' });
  await advance(t, 3_500);
  await assert.rejects(finish(t, index.task), /timed out/);
  assert(sent < 4);

  chunks = 2;
  const stall = read();
  await advance(t, 5_000);
  assert.equal(stall.settled, false);
  await assert.rejects(finish(t, stall.task), /timed out/);

  headers = false;
  await assert.rejects(finish(t, read().task), /timed out/);
});

test('an endless trickle cannot hold a download open forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch: async () =>
      new Response(
        new ReadableStream({
          async pull(stream) {
            await new Promise(resolve => setTimeout(resolve, 2_000));
            stream.enqueue(new Uint8Array(1));
          },
        })
      ),
  });
  const task = resource(`${root}trickle`, { limit: 16 * 1024 });
  await assert.rejects(finish(t, task), /timed out/);
});

test('wrong bytes and oversized files never fall back to a saved copy', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  device.publish(id, '1.1.0');
  device.respond = url => (url.includes('renderer') ? new Response('?') : null);
  const { host } = await device.start();
  await host.enable(id, true);
  assert.match(host.entries.get(id).reason, /integrity/);
  assert.equal(device.approved(id), device.approval(id, '1.0.0'));

  let size = 4;
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch: async () => new Response(new Uint8Array(size)),
  });
  await resource(root, { limit: 4 });
  size = 5;
  await assert.rejects(resource(root, { limit: 4 }), /too large/);
});

test('cancelling an installation stops its requests and approves nothing', async () => {
  const device = createDevice(root);
  const assets = Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [`assets/${i}.bin`, `${i}`])
  );
  device.publish(id, '1.0.0', assets);
  const { host } = await device.start();
  const controller = new AbortController();
  const signals = [];
  const progress = [];
  device.respond = (url, { signal }) => {
    if (!url.includes('/assets/') || signals.length < 4) {
      if (url.includes('/assets/')) {
        signals.push(signal);
      }
      return null;
    }
    signals.push(signal);
    if (signals.length === 8) {
      controller.abort();
    }
    return new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason))
    );
  };
  await assert.rejects(
    host.enable(id, true, {
      signal: controller.signal,
      onProgress: value => progress.push(value),
    }),
    { name: 'AbortError' }
  );
  await settle();
  assert.equal(signals.length, 8);
  assert(signals.slice(4).every(signal => signal.aborted));
  assert.equal(device.approved(id), null);
  const { source, status } = host.entries.get(id);
  assert.equal(source.installed, false);
  assert.equal(status, 'disabled');
  assert.equal(progress.at(-1).files, 5);
  assert.equal(progress.at(-1).totalFiles, 11);
  assert(progress.at(-1).bytes > 0);

  // The finished files are kept, so a retry continues.
  device.respond = null;
  device.requests.length = 0;
  await host.enable(id, true);
  assert.equal(device.approved(id), source.approval);
  assert.equal(source.offlineReady, true);
  assert.equal(
    device.requests.filter(url => url.includes('/assets/')).length,
    5
  );
});

test('a failed file stops the other downloads of an installation', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0', { 'assets/a.bin': 'a', 'assets/b.bin': 'b' });
  const { host } = await device.start();
  let slow;
  device.respond = (url, { signal }) => {
    if (url.includes('b.bin')) {
      slow = signal;
      return new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason))
      );
    }
    return url.includes('a.bin') ? new Response(null, { status: 502 }) : null;
  };
  await host.enable(id, true);
  assert.match(host.entries.get(id).reason, /HTTP 502/);
  assert.equal(slow.aborted, true);
  assert.equal(device.approved(id), null);
});

test('a full disk is reported and repaired by a later online start', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const { put } = IDBObjectStore.prototype;
  let full = true;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    if (full && key.includes('renderer.js')) {
      throw new DOMException('Disk full', 'QuotaExceededError');
    }
    return put.call(this, value, key);
  });
  const first = await device.start();
  await first.host.enable(id, true);
  const { source, status } = first.host.entries.get(id);
  assert.equal(status, 'configured');
  assert.equal(source.offlineReady, false);
  // The verified bytes are used directly instead of downloaded twice.
  const renderers = () =>
    device.requests.filter(url => url.includes('renderer.js')).length;
  assert.equal(renderers(), 1);

  const second = await device.start();
  assert.equal(second.host.entries.get(id).source.offlineReady, false);
  assert.equal(renderers(), 2);
  full = false;
  const third = await device.start();
  assert.equal(third.host.entries.get(id).source.offlineReady, true);
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const offline = await device.start();
  assert.equal(offline.host.entries.get(id).status, 'configured');
  assert.equal(offline.host.entries.get(id).source.offlineReady, true);
});

test('listed files that the app never reads do not count as missing', async () => {
  const device = createDevice(root);
  const notices = 'THIRD-PARTY.txt';
  device.publish(id, '1.0.0', { 'assets/a.bin': 'a', [notices]: 'MIT' });
  const { host } = await device.start();
  const progress = [];
  await host.enable(id, true, { onProgress: value => progress.push(value) });
  assert.equal(progress.at(-1).files, 3);
  assert.equal(progress.at(-1).totalFiles, 3);
  assert.equal(host.entries.get(id).source.offlineReady, true);
  assert(!device.requests.some(url => url.includes(notices)));
});

test('a listed file that is never read does not repeat the whole check', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0', {
    'assets/a.bin': 'a',
    'THIRD-PARTY.txt': 'MIT',
  });
  await (await device.start()).host.enable(id, true);
  // Startup reads each saved file once. The later check only lists them.
  const reads = [];
  const { get } = IDBObjectStore.prototype;
  t.mock.method(IDBObjectStore.prototype, 'get', function (key) {
    reads.push(key);
    return get.call(this, key);
  });
  const next = await device.start();
  assert.equal(next.host.entries.get(id).source.offlineReady, true);
  assert.equal(reads.filter(key => key.includes('a.bin')).length, 1);
  assert.equal(reads.filter(key => key.includes('renderer.js')).length, 1);
});

test('progress counts a settings schema stored with the assets once', async () => {
  const device = createDevice(root);
  const schema = 'assets/settings.json';
  device.publish(id, '1.0.0', {
    [schema]: '{"type":"object"}',
    'affine-plugin.json': JSON.stringify({
      id,
      version: '1.0.0',
      name: id,
      sdkVersion: '1.0.0',
      tier: 'stable',
      platforms: ['web'],
      main: 'dist/renderer.js',
      contributes: { settings: { $ref: `./${schema}` } },
    }),
  });
  const { host } = await device.start();
  const progress = [];
  await host.enable(id, true, { onProgress: value => progress.push(value) });
  assert.equal(host.entries.get(id).status, 'configured');
  assert.equal(progress.at(-1).files, 3);
  assert.equal(progress.at(-1).totalFiles, 3);
});

// Storage that refuses the catalog index until `full` is cleared.
function fillStorage(t) {
  const state = { full: true };
  const { put } = IDBObjectStore.prototype;
  t.mock.method(console, 'warn', () => {});
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    if (state.full && key.endsWith('index.json')) {
      throw new DOMException('Disk full', 'QuotaExceededError');
    }
    return put.call(this, value, key);
  });
  return state;
}

test('an installation saves a catalog that startup could not', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  await device.start();
  device.publish(other, '1.0.0');
  const storage = fillStorage(t);
  const { host } = await device.start();
  storage.full = false;
  await host.enable(other, true);
  assert.equal(host.entries.get(other).source.offlineReady, true);
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const offline = await device.start();
  assert.equal(offline.host.entries.get(other)?.status, 'configured');
});

test('an older window never replaces a newer saved catalog', async t => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const storage = fillStorage(t);
  const older = await device.start();
  const withdrawn = await device.start();
  storage.full = false;
  device.publish(other, '1.0.0');
  await (await device.start()).host.enable(other, true);
  await older.host.enable(id, true);
  assert.equal(older.host.entries.get(id).source.offlineReady, true);

  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const { host } = await device.start();
  assert.equal(host.entries.get(id)?.status, 'configured');
  assert.equal(host.entries.get(other)?.status, 'configured');

  // The same applies to a withdrawal.
  device.respond = url =>
    url.endsWith('index.json') ? new Response(null, { status: 404 }) : null;
  await device.start();
  const { source } = withdrawn.host.entries.get(id);
  assert.equal((await source.verifyFiles()).offlineReady, false);
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  assert.equal((await device.start()).host.entries.size, 0);
});

test('missing downloads are never counted as failed starts', async t => {
  const device = createDevice(root);
  t.mock.method(console, 'warn', () => {});
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  await device.forget(key => key.includes('renderer.js'));
  device.respond = url =>
    url.includes('renderer.js')
      ? Promise.reject(new TypeError('Failed to fetch'))
      : null;
  for (let i = 0; i < 4; i++) {
    const { host } = await device.start();
    const entry = host.entries.get(id);
    assert.equal(entry.status, 'failed');
    assert.match(entry.reason, /Failed to fetch/);
    assert.equal(entry.failures, 0);
    assert.equal(entry.source.offlineReady, false);
  }
  device.respond = null;
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'configured');
});

test('a file too slow for startup is fetched afterwards and works next time', async t => {
  const device = createDevice(root, {}, { timeout: 2_000 });
  device.publish(id, '1.0.0');
  await (await device.start()).host.enable(id, true);
  await device.forget(key => key.includes('renderer.js'));
  const start = await device.open();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  device.respond = async (url, { signal }) => {
    if (url.includes('renderer.js')) {
      await new Promise(resolve => setTimeout(resolve, 3_000));
      signal.throwIfAborted();
    }
    return null;
  };
  const slow = (await finish(t, start())).host.entries.get(id);
  assert.equal(slow.status, 'failed');
  assert.equal(slow.failures, 0);
  assert.equal(slow.source.offlineReady, true);
  t.mock.timers.reset();
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'configured');
});

test('updates keep the current and rollback revisions, and rollback works offline', async () => {
  const device = createDevice(root);
  for (const version of ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
    device.publish(id, version);
    const { host } = await device.start();
    await host.enable(id, true);
  }
  await device.start();
  const keys = await device.keys(base);
  const revisions = keys.filter(key => /#sha256:/.test(key));
  assert.deepEqual(
    revisions.sort(),
    ['1.2.0', '1.3.0'].map(v => `${base}#${device.approval(id, v)}`).sort()
  );
  assert.equal(keys.filter(key => key.includes('renderer.js')).length, 2);

  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const { host } = await device.start();
  await host.changeRevision(id);
  const rolledBack = await device.start();
  const entry = rolledBack.host.entries.get(id);
  assert.equal(entry.manifest.version, '1.2.0');
  assert.equal(entry.status, 'configured');
  assert.equal(entry.source.offlineReady, true);
  assert.equal((await device.keys(base)).length, keys.length);
});

test('removing a plugin deletes its files unless another account uses them', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  device.publish(other, '1.0.0');
  for (const account of ['alice', 'bob']) {
    device.account = account;
    const { host } = await device.start();
    await host.enable(id, true);
    await host.enable(other, true);
  }
  // Bob still uses the old revision after Alice updates.
  device.publish(id, '2.0.0');
  device.account = 'alice';
  await (await device.start()).host.enable(id, true);
  const alice = await device.start();
  await alice.host.removeCatalogPlugin(id);
  // All of Bob's revision, and the manifest that lists the new one.
  const kept = await device.keys(base);
  assert.equal(kept.length, 4);
  assert(kept.includes(`${base}#${device.approval(id, '1.0.0')}`));
  assert.equal(kept.filter(key => key.includes('renderer.js')).length, 1);

  device.account = 'bob';
  device.publish(id, '1.0.0');
  await device.start();
  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  const { host } = await device.start();
  assert.equal(host.entries.get(id).status, 'configured');
  await host.removeCatalogPlugin(id);
  // The catalog still lists the plugin, so its manifest stays.
  const listed = await device.keys(base);
  assert.equal(listed.length, 1);
  assert(listed[0].startsWith(`${base}affine-plugin.json#`));
  assert.equal((await device.keys(`${root}${other}/`)).length, 3);
});

test('removing a plugin keeps it listed offline for every account', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  device.account = 'bob';
  await (await device.start()).host.enable(id, true);
  device.publish(id, '2.0.0');
  await device.start();
  device.account = 'alice';
  const alice = await device.start();
  await alice.host.enable(id, true);
  await alice.host.removeCatalogPlugin(id);

  device.respond = () => Promise.reject(new TypeError('Failed to fetch'));
  device.account = 'bob';
  const bob = await device.start();
  assert.equal(bob.host.entries.get(id)?.source.updateFrom, '1.0.0');
  assert.deepEqual(bob.errors, []);
  device.account = 'alice';
  const removed = await device.start();
  assert.equal(removed.host.entries.get(id)?.source.removed, true);
  assert.deepEqual(removed.errors, []);
});

test('removing a plugin that the catalog dropped deletes everything', async () => {
  const device = createDevice(root);
  device.publish(id, '1.0.0');
  const { host } = await device.start();
  await host.enable(id, true);
  device.respond = url =>
    url.endsWith('index.json') ? Response.json([]) : null;
  // Another window saves the new catalog.
  await device.start();
  await host.removeCatalogPlugin(id);
  assert.deepEqual(await device.keys(base), []);
});

test('cleanup covers servers nobody selected and respects a server another account uses', async () => {
  const device = createDevice(root);
  const elsewhere = 'https://old.example.test/plugins/';
  const records = async () => (await device.keys(elsewhere)).length;
  device.publish(id, '1.0.0');
  device.account = 'bob';
  device.select(elsewhere);
  await device.start();
  assert.equal(await records(), 3);
  device.account = 'alice';
  device.select(root);
  await device.start();
  assert.equal(await records(), 3);
  device.account = 'bob';
  device.select(root);
  await device.start();
  assert.equal(await records(), 0);
});

// Enough of the Web Locks API for the names and modes the host uses.
function createLocks() {
  const held = new Map();
  return {
    held,
    async request(name, options, run) {
      if (typeof options === 'function') {
        [options, run] = [{}, options];
      }
      const { mode = 'exclusive', ifAvailable } = options;
      const active = held.get(name) ?? held.set(name, new Set()).get(name);
      const blockers = () =>
        [...active].filter(
          lock => mode === 'exclusive' || lock.mode === 'exclusive'
        );
      if (ifAvailable && blockers().length) {
        return run(null);
      }
      while (blockers().length) {
        await blockers()[0].done;
      }
      const { promise: done, resolve } = Promise.withResolvers();
      const lock = { mode, done };
      active.add(lock);
      try {
        return await run(lock);
      } finally {
        active.delete(lock);
        resolve();
      }
    },
  };
}

test('a slow installation neither blocks other windows nor loses files to their cleanup', async () => {
  const locks = createLocks();
  const device = createDevice(root, { globalThis: { navigator: { locks } } });
  device.publish(id, '1.0.0');
  device.publish(other, '1.0.0');
  await (await device.start()).host.enable(other, true);
  const installing = await device.start();
  const second = await device.start();
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  device.respond = async url => {
    if (url.includes(`${id}/dist/renderer.js`)) {
      started.resolve();
      await release.promise;
    }
    return null;
  };
  const install = installing.host.enable(id, true);
  await started.promise;
  await second.host.enable(other, false);
  assert.equal(second.host.entries.get(other).status, 'disabled');
  // A third window sees a newer catalog, which no longer lists our files.
  const old = device.approval(id, '1.0.0');
  device.publish(id, '2.0.0');
  await device.start();
  assert((await device.keys(base)).includes(`${base}#${old}`));
  assert.equal(device.approved(id), null);

  device.publish(id, '1.0.0');
  release.resolve();
  await install;
  assert.equal(device.approved(id), old);
  assert.equal(installing.host.entries.get(id).status, 'configured');
  assert.equal(installing.host.entries.get(id).source.offlineReady, true);
});
