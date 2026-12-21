import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { IDBFactory } from 'fake-indexeddb';

import { createHost } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const { discover } = await loadModule('../src/catalog.ts', {
  indexedDB: new IDBFactory(),
});
const id = 'org.example.integrity';
const renderer = 'dist/renderer.js';
const meta = 'affine-plugin.json';
const css = 'dist/style.css';
const digest = data => createHash('sha256').update(data).digest('hex');
const plugin = JSON.stringify({
  id,
  apiVersion: '^1',
  name: 'test',
  version: '1.0.0',
  tier: 'stable',
  platforms: ['web'],
  main: renderer,
});
const files = { [meta]: digest(plugin), [renderer]: digest('export {}') };
const fileName = url => new URL(url).pathname.split(`/${id}/`)[1];

test('one catalog negotiates compatible variants without fetching other revisions', async t => {
  const root = 'https://versions.example.test/plugins/';
  const next = JSON.stringify({
    ...JSON.parse(plugin),
    version: '2.0.0',
    apiVersion: '^1.4',
  });
  const latest = {
    id,
    version: '2.0.0',
    apiVersion: '^1.4',
    files: { ...files, [meta]: digest(next) },
  };
  const variants = [
    { ...latest, id: 'org.example.different' },
    { ...latest, apiVersion: '^2' },
    { ...latest, enabled: false },
    latest,
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === root + 'index.json') {
      return Response.json([{ id, files, variants }]);
    }
    assert.equal(fileName(url), meta);
    const hash = new URL(url).searchParams.get('sha256');
    requests.push(hash);
    return new Response(hash === digest(next) ? next : plugin);
  });
  const errors = [];
  const [selected] = await discover(root, errors);
  assert.equal(selected.manifest.version, '2.0.0');
  variants.pop();
  const [fallback] = await discover(root, errors);
  assert.equal(fallback.manifest.version, '1.0.0');
  assert.equal(selected.base, fallback.base);
  assert.notEqual(selected.approval, fallback.approval);
  assert.deepEqual(requests, [digest(next), digest(plugin)]);
  assert.deepEqual(errors, []);
});

test('network catalogs require a complete file list before fetching a manifest', async t => {
  const root = 'https://catalog.example.test/plugins/';
  const catalog = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, root + 'index.json');
    return Response.json([
      id,
      { id: 'org.example.other', sha256: files[renderer] },
    ]);
  });
  const errors = [];
  assert.deepEqual(await discover(root, errors), []);
  assert.equal(errors.length, 2);
  assert(errors.every(message => /file digests/.test(message)));
  for (const url of [
    'http://localhost/',
    'file:///plugins/',
    'affine-plugin://org.example.test/',
  ]) {
    await assert.rejects(discover(url, []), /Invalid HTTPS catalog/);
  }
  assert.equal(catalog.mock.callCount(), 1);
});

test('catalog approval is scoped to the account, origin and exact files, independent of ordering', async () => {
  let account = 'alice';
  let origin = 'https://plugins.example.test';
  let catalogFiles = files;
  let definition = plugin;
  const values = new Map();
  const location = { href: 'https://app.example.test/' };
  const { accountStorage, discoverSources, setSourceEnabled } =
    await loadModule('../src/startup.ts', {
      BUILD_CONFIG: { debug: false },
      location,
      indexedDB: new IDBFactory(),
      localStorage: {
        getItem: key =>
          key.endsWith('affine:trusted-plugin-server')
            ? origin
            : (values.get(key) ?? null),
        setItem: (key, value) => values.set(key, value),
      },
      fetch: async url => {
        if (url === '/api/auth/session') {
          return Response.json({ user: { id: account } });
        }
        if (url.endsWith('index.json')) {
          return Response.json([{ id, files: catalogFiles }]);
        }
        assert.equal(fileName(url), meta);
        return new Response(definition);
      },
    });
  const storage = accountStorage();
  const load = async platform => {
    const errors = [];
    const result = await discoverSources(platform, storage, errors);
    assert.deepEqual(errors, []);
    return result.sources[0];
  };
  values.set(`extensions:alice:enabled:${id}`, 'true');
  const initial = await load('web');
  assert.equal(initial.enabled, false);
  setSourceEnabled(storage, id, true, initial);
  catalogFiles = Object.fromEntries(Object.entries(files).reverse());
  assert.equal((await load('web')).enabled, true);
  account = 'bob';
  assert.equal((await load('web')).enabled, false);
  account = 'alice';
  definition = JSON.stringify({
    ...JSON.parse(plugin),
    capabilities: ['workspace.write'],
  });
  catalogFiles = { ...files, [meta]: digest(definition) };
  assert.equal((await load('web')).enabled, false);
  definition = plugin;
  for (const file of [renderer, 'assets/image.png', 'dist/worker.js']) {
    catalogFiles = { ...files, [file]: digest('different bytes') };
    assert.equal((await load('web')).enabled, false);
  }
  catalogFiles = files;
  storage.setAccount('local');
  const android = await load('android');
  assert.equal(android.enabled, false);
  setSourceEnabled(storage, id, true, android);
  assert.equal((await load('android')).enabled, true);
  origin = 'https://other.example.test';
  assert.equal((await load('android')).enabled, false);
  origin = 'https://plugins.example.test';
  setSourceEnabled(storage, id, false, android);
  assert.equal((await load('android')).enabled, false);
});

test('a withdrawn Android catalog stays empty on the next offline boot', async () => {
  let status = 200;
  const { discover } = await loadModule('../src/catalog.ts', {
    indexedDB: new IDBFactory(),
    fetch: async url => {
      if (!status) {
        throw new Error('Offline');
      }
      if (url.endsWith('index.json')) {
        return status === 200
          ? Response.json([{ id, files }])
          : new Response(null, { status });
      }
      return fileName(url) === meta
        ? new Response(plugin)
        : new Response(null, { status: 404 });
    },
  });
  const load = async code => {
    status = code;
    const errors = [];
    const sources = await discover('https://example.test/', errors);
    assert.deepEqual(errors, []);
    return sources.map(source => source.manifest.id);
  };
  for (const removed of [404, 410]) {
    assert.deepEqual(await load(200), [id]);
    await assert.rejects(load(503), /HTTP 503/);
    assert.deepEqual(await load(0), [id]);
    assert.deepEqual(await load(removed), []);
    assert.deepEqual(await load(0), []);
  }
});

test('web preferences are read only after the session identifies the account', async () => {
  const reads = [];
  let session;
  const { accountStorage, discoverSources } = await loadModule(
    '../src/startup.ts',
    {
      location: { href: 'http://localhost/?plugins=dev' },
      BUILD_CONFIG: { debug: true },
      indexedDB: new IDBFactory(),
      localStorage: {
        getItem(key) {
          reads.push(key);
          if (key.endsWith('affine:trusted-plugin-server')) {
            return 'https://example.test';
          }
          return key === `extensions:alice:enabled:${id}` ? 'false' : null;
        },
      },
      fetch: async url => {
        if (url === '/api/auth/session') {
          return session();
        }
        if (url.endsWith('index.json')) {
          return Response.json([{ id, files }]);
        }
        return fileName(url) === meta
          ? new Response(plugin)
          : new Response(null, { status: 404 });
      },
    }
  );
  for (session of [
    () => Promise.reject(new DOMException('Timed out', 'TimeoutError')),
    () => Response.json({}, { status: 503 }),
    () => new Response('invalid'),
    () => Response.json({ user: {} }),
  ]) {
    const errors = [];
    const { sources } = await discoverSources('web', accountStorage(), errors);
    assert.deepEqual(sources, []);
    assert.match(errors[0], /session unavailable/);
    assert.deepEqual(reads, []);
  }
  session = () => Response.json({ user: { id: 'alice' } });
  const signedIn = await discoverSources('web', accountStorage(), []);
  assert.equal(signedIn.sources[0].enabled, false);
  assert.deepEqual(reads, [
    'extensions:alice:affine:trusted-plugin-server',
    'extensions:alice:affine:trusted-plugin-server',
    `extensions:alice:enabled:${id}`,
  ]);
  for (const anonymous of [{ user: null }, {}]) {
    session = () => Response.json(anonymous);
    const result = await discoverSources('mobile', accountStorage(), []);
    assert.equal(result.account, 'local');
    assert.equal(result.sources[0].enabled, false);
  }
});

test('a session change during discovery defers startup without reading the next account', async () => {
  let account = 'alice';
  const { accountStorage, discoverSources } = await loadModule(
    '../src/startup.ts',
    {
      location: { href: 'http://localhost/?plugins=dev' },
      BUILD_CONFIG: { debug: true },
      indexedDB: new IDBFactory(),
      localStorage: {
        getItem: key =>
          key === 'extensions:alice:affine:trusted-plugin-server'
            ? 'https://example.test/'
            : null,
      },
      fetch: async url => {
        if (url === '/api/auth/session') {
          return Response.json({ user: { id: account } });
        }
        if (url.endsWith('index.json')) {
          return Response.json([{ id, files }]);
        }
        account = 'bob';
        return fileName(url) === meta
          ? new Response(plugin)
          : new Response(null, { status: 404 });
      },
    }
  );
  const errors = [];
  const result = await discoverSources('web', accountStorage(), errors);
  assert.deepEqual(result.sources, []);
  assert.match(errors[0], /session changed/);
});

test('discovery only reads metadata, and a failed settings check prevents execution', async t => {
  const definition = JSON.stringify({
    ...JSON.parse(plugin),
    contributes: { settings: { $ref: 'settings.json' } },
  });
  const entry = {
    id,
    files: {
      ...files,
      [meta]: digest(definition),
      'settings.json': digest('{}'),
      [css]: digest('body{}'),
    },
  };
  const root = 'https://catalog.example.test/';
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === root + 'index.json') {
      return Response.json([entry]);
    }
    const file = fileName(url);
    seen.push(file);
    return new Response(file === meta ? definition : 'changed');
  });
  const [source] = await discover(root, []);
  const runtime = createHost();
  await runtime.load([{ ...source, enabled: false }]);
  assert.deepEqual(seen, [meta]);
  await runtime.enable(id, true);
  assert.match(runtime.entries.get(id).reason, /integrity/);
  assert.deepEqual(seen, [meta, 'settings.json']);
});

test('catalog reads bound streamed bytes before parsing, hashing or caching', async t => {
  const { resource } = await loadModule('../src/resource.ts', {
    indexedDB: new IDBFactory(),
  });
  const url = 'https://catalog.example.test/index.json';
  let size = 8;
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(new Uint8Array(size))
  );
  const load = () => resource(url, true, { limit: 8 });
  assert.equal((await (await load()).arrayBuffer()).byteLength, 8);
  size = 9;
  await assert.rejects(load(), /too large/);
  globalThis.fetch.mock.mockImplementation(async () => {
    throw new Error('offline');
  });
  assert.equal((await (await load()).arrayBuffer()).byteLength, 8);
});

test('one package limit covers metadata, settings, styles, assets and renderer together', async () => {
  const definition = JSON.stringify({
    ...JSON.parse(plugin),
    contributes: { settings: { $ref: 'settings.json' } },
  });
  const contents = {
    [meta]: definition,
    [renderer]: 'export {}',
    'settings.json': '{"type":"object"}',
    [css]: 'body{}',
    'assets/icon.svg': 'icon',
  };
  const hashes = Object.fromEntries(
    Object.entries(contents).map(([name, value]) => [name, digest(value)])
  );
  const root = 'https://catalog.example.test/';
  const { limits, fileLimit } = await loadModule('../src/limits.ts');
  const bytes = Object.values(contents).reduce(
    (total, file) => total + Buffer.byteLength(file),
    0
  );
  const { discover } = await loadModule(
    '../src/catalog.ts',
    {
      indexedDB: new IDBFactory(),
      fetch: async url =>
        url.endsWith('index.json')
          ? Response.json([{ id, files: hashes }])
          : new Response(contents[fileName(url)]),
    },
    { './limits': { limits: { ...limits, package: bytes - 1 }, fileLimit } }
  );
  const [source] = await discover(root, []);
  const controller = new AbortController();
  await source.prepare(controller.signal);
  assert.equal(source.schema.type, 'object');
  assert.equal(source.css, contents[css]);
  await assert.rejects(source.load(controller.signal), /too large/);
  controller.abort();
  assert.equal(source.schema, undefined);
  assert.equal(source.css, undefined);
  assert.equal(source.assets.size, 0);
});

test('an SDK catalog verifies the manifest, renderer, styles and worker before use', async t => {
  const body = {
    [meta]: plugin,
    [renderer]: 'export {}',
    [css]: 'body{}',
    'dist/worker.js': 'self.close()',
  };
  const files = Object.fromEntries(
    Object.entries(body).map(([name, value]) => [name, digest(value)])
  );
  const entry = { id, files };
  const root = 'https://example.test/plugins/';
  // Use a fresh cache for each corruption check.
  const load = async () =>
    (
      await loadModule('../src/catalog.ts', { indexedDB: new IDBFactory() })
    ).discover(root, errors);
  const errors = [];
  let corrupt;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'omit');
    if (url === root + 'index.json') {
      return Response.json([entry]);
    }
    const path = fileName(url);
    return new Response(path === corrupt ? 'changed' : body[path]);
  });
  corrupt = meta;
  assert.deepEqual(await load(), []);
  assert.match(errors.pop(), /integrity/);
  corrupt = css;
  const [withStyles] = await load();
  await assert.rejects(
    withStyles.prepare(new AbortController().signal),
    /integrity/
  );
  for (corrupt of [renderer, 'dist/worker.js']) {
    const [source] = await load();
    await assert.rejects(
      source.load(new AbortController().signal),
      /integrity/
    );
  }
  entry.sha256 = digest('other');
  assert.deepEqual(await load(), []);
  assert.match(errors.pop(), /conflicting/);
});

test('cancellation while downloading the renderer prevents import', async t => {
  const root = 'https://catalog.example.test/';
  const controller = new AbortController();
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === root + 'index.json') {
      return Response.json([{ id, files }]);
    }
    if (fileName(url) === meta) {
      return new Response(plugin);
    }
    controller.abort();
    return new Response('export {}');
  });
  const [source] = await discover(root, []);
  await assert.rejects(source.load(controller.signal), { name: 'AbortError' });
});

test('disposal aborts a pending settings request without fetching styles or publishing state', async t => {
  const definition = JSON.stringify({
    ...JSON.parse(plugin),
    contributes: { settings: { $ref: 'settings.json' } },
  });
  const entry = {
    id,
    files: {
      ...files,
      [meta]: digest(definition),
      'settings.json': digest('{}'),
      [css]: digest('body{}'),
    },
  };
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.endsWith('index.json')) {
      return Response.json([entry]);
    }
    if (fileName(url) === meta) {
      return new Response(definition);
    }
    seen.push(fileName(url));
    if (fileName(url) === 'settings.json') {
      started.resolve(init.signal);
      return pending.promise;
    }
    return new Response('body{}');
  });
  const [source] = await discover('https://example.test/', []);
  const controller = new AbortController();
  const prepare = source.prepare(controller.signal);
  const signal = await started.promise;
  controller.abort();
  pending.resolve(new Response('{}'));
  await assert.rejects(prepare, { name: 'AbortError' });
  assert.equal(signal.aborted, true);
  assert.deepEqual(seen, ['settings.json']);
  assert.equal(source.schema, undefined);
  assert.equal(source.css, undefined);
});

test('failed imports release downloaded assets before a retry', async t => {
  const asset = 'assets/icon.svg';
  const entry = { id, files: { ...files, [asset]: digest('icon') } };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('index.json')) {
      return Response.json([entry]);
    }
    if (fileName(url) === meta) {
      return new Response(plugin);
    }
    return new Response(fileName(url) === asset ? 'icon' : 'changed');
  });
  const [source] = await discover('https://example.test/', []);
  const runtime = createHost();
  await runtime.load([source]);
  assert.equal(runtime.entries.get(id).status, 'disabled');
  await runtime.enable(id, true);
  assert.match(runtime.entries.get(id).reason, /integrity/);
  assert.equal(source.assets.size, 0);
  await runtime.enable(id, true);
  assert.match(runtime.entries.get(id).reason, /integrity/);
  assert.equal(source.assets.size, 0);
});

test('runtime discovery checks catalog versions against the manifest like staging', async t => {
  const root = 'https://example.test/plugins/';
  const errors = [];
  let version = '2.0.0';
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === root + 'index.json') {
      return Response.json([{ id, version, files }]);
    }
    return fileName(url) === meta
      ? new Response(plugin)
      : new Response(null, { status: 404 });
  });
  assert.deepEqual(await discover(root, errors), []);
  assert.match(errors.pop(), /disagree/);
  version = '1.0.0';
  const [source] = await discover(root, errors);
  assert.equal(source.manifest.version, version);
  assert.equal(source.installed, false);
  assert.deepEqual(errors, []);
});

test('one malformed catalog entry cannot prevent discovery of another plugin', async t => {
  const root = 'https://mixed.example.test/plugins/';
  const errors = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === root + 'index.json') {
      return Response.json({
        plugins: [
          { id: 'org.example.bad', sha256: '' },
          { id: 'org.example.hidden', enabled: false },
          { id, files },
        ],
      });
    }
    if (url === `${root}${id}/${meta}?sha256=${files[meta]}`) {
      return new Response(plugin);
    }
    return new Response(null, { status: 404 });
  });
  const sources = await discover(root, errors);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Invalid SHA-256 for org.example.bad/);
  assert.deepEqual(requests, [
    root + 'index.json',
    `${root}${id}/${meta}?sha256=${files[meta]}`,
  ]);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].manifest.id, id);
});
