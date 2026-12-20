import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { strToU8, zipSync } from 'fflate';

import { loadModule } from './load-module.mjs';
const { installFolder } = await loadModule('../src/install.ts');
const { limits } = await loadModule('../src/limits.ts');

test('desktop rejects oversized files before confirmation and keeps the previous install', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'host-sizes-'));
  t.after(() => rm(tmp, { force: true, recursive: true }));
  const root = join(tmp, 'plugins');
  const folder = join(tmp, 'source');
  const zip = join(tmp, 'test.zip');
  const definition = {
    id: 'org.example.limits',
    name: 'Test',
    main: 'dist/renderer.js',
    tier: 'stable',
    apiVersion: '^1',
    platforms: ['desktop'],
    version: '1.0.0',
  };
  const manifest = JSON.stringify(definition);
  const metadata = join(folder, 'affine-plugin.json');
  const renderer = join(folder, definition.main);
  await mkdir(join(folder, 'dist'), { recursive: true });
  await writeFile(renderer, 'export {}');
  await writeFile(metadata, manifest.padEnd(limits.manifest));
  const approve = t.mock.fn(async () => true);
  const install = source => installFolder(root, source, undefined, approve);
  assert.equal(await install(folder), definition.id);
  const oversized = manifest.padEnd(limits.manifest + 1);
  await writeFile(metadata, oversized);
  await writeFile(
    zip,
    zipSync({
      'affine-plugin.json': strToU8(oversized),
      [definition.main]: strToU8('export {}'),
    })
  );
  await assert.rejects(install(folder), /too large/);
  await assert.rejects(install(zip), /too large/);
  await writeFile(metadata, manifest);
  await truncate(renderer, limits.asset + 1);
  await assert.rejects(install(folder), /too large/);
  assert.equal(approve.mock.callCount(), 1);
  assert.deepEqual(await readdir(root), [definition.id]);
  assert.equal(
    await readFile(join(root, definition.id, definition.main), 'utf8'),
    'export {}'
  );
});

test('ZIP integrity, consent, path validation and preserving previous install', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'host-'));
  t.after(() => rm(tmp, { force: true, recursive: true }));
  const root = join(tmp, 'plugins');
  const zip = join(tmp, 'test.zip');
  const m = {
    id: 'org.example.test',
    name: 'test',
    main: 'dist/renderer.js',
    tier: 'stable',
    apiVersion: '^1',
    platforms: ['desktop'],
    version: '1.0.0',
  };
  const files = {
    'affine-plugin.json': strToU8(JSON.stringify(m)),
    'dist/renderer.js': strToU8('export {}'),
  };
  const bytes = zipSync(files);
  const hash = createHash('sha256').update(bytes).digest('hex');
  await writeFile(zip, bytes);
  const install = (digest, approve = true) =>
    installFolder(root, zip, digest, async () => approve);
  await assert.rejects(install('0'.repeat(64)), /mismatch/);
  await assert.rejects(install(hash, false), /cancelled/);
  assert.deepEqual(await readdir(root), []);
  assert.equal(await install(hash), m.id);
  await assert.rejects(
    installFolder(root, tmp, undefined, async () => true),
    /staging directory/
  );
  const remote = 'https://plugins.example.test/package.zip';
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, remote);
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    return new Response(bytes);
  });
  const download = hash => installFolder(root, remote, hash, async () => true);
  await assert.rejects(download(), /Provide SHA-256/);
  for (const source of [
    'http://example.test/test.zip',
    'https://person@example.test/test.zip',
  ]) {
    await assert.rejects(
      installFolder(root, source, hash, async () => true),
      /HTTPS URL/
    );
  }
  await assert.rejects(
    installFolder(root, join(root, m.id), hash, async () => true),
    /folder/
  );
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(download('0'.repeat(64)), /mismatch/);
  assert.equal(await download(hash), m.id);
  await writeFile(zip, zipSync({ ...files, '../invalid': strToU8('test') }));
  await assert.rejects(install());
  assert.deepEqual(await readdir(root), [m.id]);
  assert.equal(await readFile(join(root, m.id, m.main), 'utf8'), 'export {}');
});
