import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';

import { loadModule } from './load-module.mjs';

const root = 'https://catalog.example.test/plugins/';
const bytes = new Uint8Array([0, 1, 128, 255]);
const hash = createHash('sha256').update(bytes).digest('hex');
const mime = 'application/octet-stream';

test('a CDN sees a different URL for each revision while offline keys and catalog URLs stay stable', async t => {
  const url = root + 'org.example.drawing/dist/renderer.js';
  const updated = new Uint8Array([0, 1, 128, 254]);
  const next = createHash('sha256').update(updated).digest('hex');
  const requests = [];
  const cdn = new Map([[url, bytes]]);
  let deployed = bytes;
  const put = t.mock.method(IDBObjectStore.prototype, 'put');
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch: async (target, options) => {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      requests.push(target);
      if (!cdn.has(target)) {
        cdn.set(target, deployed);
      }
      return new Response(cdn.get(target));
    },
  });
  await resource(root + 'index.json');
  await resource(url, { hash });
  deployed = updated;
  const { value: current } = await resource(url, { hash: next });
  assert.deepEqual(new Uint8Array(await current.arrayBuffer()), updated);
  assert.deepEqual(requests, [
    root + 'index.json',
    `${url}?sha256=${hash}`,
    `${url}?sha256=${next}`,
  ]);
  assert.deepEqual(
    put.mock.calls.map(call => call.arguments[1]),
    [root + 'index.json', `${url}#sha256=${hash}`, `${url}#sha256=${next}`]
  );
});

for (const name of ['DataCloneError', 'UnknownError']) {
  test(`offline cache retains verified bytes and MIME after a Blob ${name}`, async t => {
    const put = IDBObjectStore.prototype.put;
    let attempts = 0;
    t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
      if (value instanceof Blob) {
        attempts++;
        throw new DOMException('Cannot store Blob', name);
      }
      return put.call(this, value, key);
    });
    const indexedDB = new IDBFactory();
    const { resource } = await loadModule('../src/resource.ts', {
      indexedDB,
      fetch: async () =>
        new Response(bytes, { headers: { 'Content-Type': mime } }),
    });
    const url = root + 'asset';
    await resource(url, { hash });
    await resource(root + 'index.json');
    assert.equal(attempts, 1);
    const offline = await loadModule('../src/resource.ts', {
      indexedDB,
      fetch: async () => {
        throw new Error('Offline');
      },
    });
    for (const [path, options] of [
      [url, { hash }],
      [root + 'index.json', {}],
    ]) {
      const { value: saved } = await offline.resource(path, options);
      assert.equal(saved.type, mime);
      assert.deepEqual(new Uint8Array(await saved.arrayBuffer()), bytes);
      await assert.rejects(
        offline.resource(path, { ...options, limit: 3 }),
        /too large/
      );
    }
    await assert.rejects(
      offline.resource(url, { hash: '0'.repeat(64) }),
      /Could not reach https:/
    );
  });
}

test('a failed cache write never prevents an online load or retries quota errors', async t => {
  const put = t.mock.method(IDBObjectStore.prototype, 'put', () => {
    throw new DOMException('Disk full', 'QuotaExceededError');
  });
  const warn = t.mock.fn();
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    console: { warn },
    fetch: async () => new Response(bytes),
  });
  const { value: result, saved } = await resource(root + 'asset', { hash });
  assert.equal(saved, false);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  assert.equal(put.mock.callCount(), 1);
  assert.equal(warn.mock.calls[0].arguments[0].name, 'QuotaExceededError');
});

test('a cached byte record must still match its digest before use', async t => {
  const put = IDBObjectStore.prototype.put;
  t.mock.method(IDBObjectStore.prototype, 'put', function (value, key) {
    if (value instanceof Blob) {
      return put.call(this, { type: mime, bytes: new ArrayBuffer(4) }, key);
    }
    return put.call(this, value, key);
  });
  let online = true;
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch: async () => {
      if (!online) {
        throw new Error('Offline');
      }
      return new Response(bytes);
    },
  });
  await resource(root + 'asset', { hash });
  online = false;
  await assert.rejects(resource(root + 'asset', { hash }), /integrity/);
});

test('disposal during an empty cache lookup cancels the network read', async t => {
  const controller = new AbortController();
  const get = IDBObjectStore.prototype.get;
  t.mock.method(IDBObjectStore.prototype, 'get', function (key) {
    controller.abort();
    return get.call(this, key);
  });
  const fetch = t.mock.fn(async () => new Response(bytes));
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
    fetch,
  });
  await assert.rejects(
    resource(root + 'asset', { hash, signal: controller.signal }),
    { name: 'AbortError' }
  );
  assert.equal(fetch.mock.callCount(), 0);
});
