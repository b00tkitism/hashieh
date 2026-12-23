import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createDevice } from './device-fixture.mjs';

const root = 'https://plugins.example.test/';
const id = 'org.example.assets';
const eager = 'assets/eager.txt';
const lazy = 'assets/large.bin';

async function install() {
  const device = createDevice(root);
  device.release(
    id,
    '1.0.0',
    { lazyAssets: [lazy], activation: ['onStartup'] },
    { [eager]: 'small', [lazy]: 'large bytes' }
  );
  const { host } = await device.start();
  await host.enable(id, true);
  return device;
}

/** Overwrite a saved file, as a failing disk would. */
function damage(device, key) {
  const { indexedDB } = device.globals;
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('affine-plugins-v1', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const tx = request.result.transaction('files', 'readwrite');
      tx.objectStore('files').put(new Blob(['damaged']), key);
      tx.oncomplete = resolve;
      request.result.close();
    };
  });
}

async function open(device) {
  device.requests.length = 0;
  const { host } = await device.start();
  const entry = host.entries.get(id);
  assert.equal(entry.status, 'active');
  return { host, entry, ctx: host.context(entry) };
}

const lazyKey = key => key.includes('large.bin');

test('a lazy asset is saved at install, unread at startup and read offline on demand', async () => {
  const device = await install();
  assert((await device.keys(root)).some(lazyKey), 'install downloads it');
  device.respond = () => new Response(null, { status: 503 });
  const { entry, ctx } = await open(device);
  assert(!entry.source.assets.has(lazy));
  assert(entry.source.assets.has(eager));
  assert.throws(() => ctx.assetUrl(lazy), {
    code: 'not_downloaded',
    message: /ctx\.readAsset/,
  });
  const [first, second] = await Promise.all([
    ctx.readAsset(lazy),
    ctx.readAsset(lazy),
  ]);
  assert.equal(await first.text(), 'large bytes');
  assert.equal(second, first, 'overlapping reads share one');
  assert(!device.requests.some(lazyKey), 'nothing is downloaded');
  // An eager file needs no second way.
  assert.equal(await (await ctx.readAsset(eager)).text(), 'small');
  await assert.rejects(ctx.readAsset('assets/absent.bin'), {
    code: 'not_found',
  });
  await assert.rejects(ctx.readAsset('../large.bin'), { code: 'invalid' });
});

test('a damaged saved copy is never handed out', async t => {
  t.mock.method(console, 'warn', () => {});
  const device = await install();
  const key = (await device.keys(root)).find(lazyKey);
  await damage(device, key);
  const { host, entry, ctx } = await open(device);
  const answer = device.respond;
  device.respond = url =>
    lazyKey(url) ? new Response(null, { status: 503 }) : null;
  await assert.rejects(ctx.readAsset(lazy), error => {
    assert.equal(error.code, 'unavailable');
    assert.match(error.message, /integrity|HTTP 503/);
    return true;
  });
  device.respond = url => (lazyKey(url) ? new Response('other bytes') : null);
  await assert.rejects(ctx.readAsset(lazy), { code: 'unavailable' });
  assert.equal(entry.status, 'active');
  assert.equal(entry.source.awaitingFiles(), false);
  device.respond = answer;
  // The server has the right bytes, which repairs the copy.
  assert.equal(await (await ctx.readAsset(lazy)).text(), 'large bytes');
  assert.equal(host.entries.get(id).failures, 0);
});

test('cancelling or stopping the plugin ends a read', async () => {
  const device = await install();
  const { host, entry, ctx } = await open(device);
  const controller = new AbortController();
  const cancelled = assert.rejects(
    ctx.readAsset(lazy, { signal: controller.signal }),
    { name: 'AbortError' }
  );
  const other = ctx.readAsset(lazy);
  controller.abort();
  await cancelled;
  assert.equal(await (await other).text(), 'large bytes');
  const stopped = assert.rejects(ctx.readAsset(lazy), { code: 'disposed' });
  entry.lifetime.dispose();
  await stopped;
  await assert.rejects(ctx.readAsset(lazy), { code: 'disposed' });
  assert(host);
});
