import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

const { discover } = await loadModule('../src/catalog.ts');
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
  const load = () => discover('web', root, { getItem: () => null }, errors);
  const errors = [];
  let corrupt;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(init.credentials, 'omit');
    if (url === root + 'index.json') {
      return Response.json([entry]);
    }
    const path = url.slice((root + id + '/').length);
    return new Response(path === corrupt ? 'changed' : body[path]);
  });
  for (corrupt of [meta, css]) {
    assert.deepEqual(await load(), []);
    assert.match(errors.pop(), /integrity/);
  }
  for (corrupt of [renderer, 'dist/worker.js']) {
    const [source] = await load();
    await assert.rejects(source.load(), /integrity/);
  }
  entry.sha256 = digest('other');
  assert.deepEqual(await load(), []);
  assert.match(errors.pop(), /conflicting/);
});

test('one malformed catalog entry cannot prevent discovery of another plugin', async t => {
  const root = 'https://example.test/plugins/';
  const errors = [];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (url === root + 'index.json') {
      return Response.json({
        plugins: [
          { id: 'org.example.bad', sha256: '' },
          { id: 'org.example.hidden', enabled: false },
          id,
        ],
      });
    }
    if (url === `${root}${id}/${meta}`) {
      return new Response(plugin);
    }
    return new Response(null, { status: 404 });
  });
  const sources = await discover(
    'web',
    root,
    { getItem: () => 'false' },
    errors
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Invalid SHA-256 for org.example.bad/);
  assert.deepEqual(requests, [
    root + 'index.json',
    `${root}${id}/${meta}`,
    `${root}${id}/${css}`,
  ]);
  assert.equal(sources.length, 1);
  assert.equal(sources[0].enabled, false);
  assert.equal(sources[0].manifest.id, id);
});
