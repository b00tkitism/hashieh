// node --test tools/extensions/deployment-pack.test.mjs
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { deploymentDefinitions, deploymentPack } from './deployment-pack.mjs';
import { verifyDeployment } from './verify-deployment.mjs';

const cli = createRequire(new URL('../cli/package.json', import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex');
const metadata = 'affine-plugin.json';
const main = 'dist/renderer.js';
const asset = 'assets/Ink_1.PNG';
const checkout = resolve(import.meta.dirname, '../..');
const marker = Buffer.from([
  253, 235, 181, 0, 98, 3, 92, 0, 198, 185, 143, 254,
]);
const markerText = marker.toString('base64');

function fixture(t) {
  const temp = mkdtempSync(join(tmpdir(), 'affine-deployment-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const root = join(temp, 'افزونه‌ها');
  mkdirSync(root);
  function stage(id, version, retained = false) {
    const folder = retained ? 'releases/' + id + '/' + version + '/' : id + '/';
    const files = {};
    const file = name => join(root, folder, name);
    const put = (name, data) => {
      mkdirSync(dirname(file(name)), { recursive: true });
      writeFileSync(file(name), data);
      files[name] = sha(data);
    };
    const manifest = {
      id,
      version,
      main,
      name: 'افزونه آزمایشی',
      tier: 'stable',
      sdkVersion: '1.1.0',
      requiredFeatures: ['storage-transactions'],
      platforms: ['web', 'desktop', 'mobile'],
      locales: { fa: './locales/fa.json' },
      lazyAssets: [asset],
    };
    put(metadata, JSON.stringify(manifest));
    put('locales/fa.json', '{"greeting":"سلام"}');
    put(main, 'throw new Error("package code must never run during a build")');
    put(asset, marker);
    const entry = {
      ...(retained ? { path: folder } : { id }),
      version,
      files,
      sha256: files[main],
      sdkVersion: manifest.sdkVersion,
      requiredFeatures: manifest.requiredFeatures,
      platforms: manifest.platforms,
    };
    return { entry, manifest, file, put };
  }
  const current = stage('org.example.one', '2.0.0');
  const index = (entries = [current.entry]) =>
    writeFileSync(join(root, 'index.json'), JSON.stringify(entries));
  index();
  return { temp, root, index, stage, ...current };
}

test('all client builds use deployment mode by default and only an explicit development build can run the manager', async t => {
  await import(pathToFileURL(cli.resolve('tsx')));
  const { getBuildConfig } = await import('../utils/src/build-config.ts');
  for (const key of [
    'AFFINE_ENABLE_PLUGINS',
    'AFFINE_DEVELOPMENT_PLUGINS',
    'AFFINE_DEPLOYMENT_PLUGINS',
  ]) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    delete process.env[key];
  }
  const config = (client, mode = 'production', channel = 'stable') =>
    getBuildConfig(
      { name: '@affine/' + client, version: '1.0.0' },
      { mode, channel }
    );
  for (const client of [
    'web',
    'mobile',
    'android',
    'ios',
    'electron-renderer',
  ]) {
    for (const mode of ['production', 'development']) {
      const flags = config(
        client,
        mode,
        mode === 'development' ? 'canary' : 'stable'
      );
      assert.equal(flags.enablePlugins, true);
      assert.equal(flags.deploymentPlugins, true);
      assert.deepEqual(
        JSON.parse(
          JSON.parse(
            deploymentDefinitions(flags.deploymentPlugins)
              .__AFFINE_DEPLOYMENT_PACK__
          )
        ),
        { entries: [], files: {} }
      );
    }
  }
  assert.equal(config('admin').deploymentPlugins, false);
  process.env.AFFINE_DEVELOPMENT_PLUGINS = 'true';
  assert.equal(config('web').deploymentPlugins, false);
  assert.equal(config('web').enablePlugins, true);
  process.env.AFFINE_DEPLOYMENT_PLUGINS = 'private-build-path';
  assert.throws(() => config('mobile'), /Unset AFFINE_DEPLOYMENT_PLUGINS/);
  process.env.AFFINE_ENABLE_PLUGINS = 'false';
  for (const client of ['admin', 'ios', 'web']) {
    const flags = config(client);
    assert.equal(flags.enablePlugins, false);
    assert.equal(flags.deploymentPlugins, false);
    assert.deepEqual(
      deploymentDefinitions(flags.deploymentPlugins, 'missing-folder'),
      {}
    );
  }
});

test('head and retained versions preserve descriptor order, UTF-8, raw binaries and case, deduplicating only identical bytes', t => {
  const { root, entry, stage, index, file } = fixture(t);
  const old = stage(entry.id, '1.2.3', true);
  old.entry.platforms = [...old.entry.platforms].reverse();
  entry.releases = [old.entry];
  const next = stage('org.example.two', '2.0.0');
  const entries = [next.entry, entry];
  index(entries);
  const pack = deploymentPack(root);
  assert.equal(pack, deploymentPack(relative(checkout, root)));
  const parsed = JSON.parse(pack);
  assert.deepEqual(parsed.entries, entries);
  assert.equal(Object.keys(parsed.files).length, 6);
  assert.equal(parsed.files[entry.files[asset]], markerText);
  for (const [name, hash] of Object.entries(entry.files))
    assert.deepEqual(
      Buffer.from(parsed.files[hash], 'base64'),
      readFileSync(file(name))
    );
  // A repeated digest must still be verified at every listed location.
  writeFileSync(old.file(asset), 'changed');
  assert.throws(() => deploymentPack(root), /Integrity mismatch/);
});

test('a configured catalog must be local, complete, legible and bounded', t => {
  for (const invalid of [
    '',
    ' ',
    'https://example.test/a',
    'file:///catalog',
    '//share/app',
    '\\\\server\\share',
  ])
    assert.throws(() => deploymentPack(invalid), /local directory/);
  const { root, index, entry } = fixture(t);
  const file = join(root, 'index.json');
  for (const bad of [
    {},
    [],
    Array.from({ length: 257 }, () => entry),
    [null],
    [entry, entry],
  ]) {
    index(bad);
    assert.throws(() => deploymentPack(root));
  }
  writeFileSync(file, Buffer.from([0xff, 0xff]));
  assert.throws(() => deploymentPack(root));
  truncateSync(file, 2 * 1024 * 1024 + 1);
  assert.throws(() => deploymentPack(root), /oversized/);
});

test('rejects invalid descriptor metadata and release paths before reading package bytes', t => {
  const { root, entry, index, stage } = fixture(t);
  const old = stage(entry.id, '1.0.0', true).entry;
  for (const change of [
    { id: 'index.json' },
    { id: 'revision.json' },
    { id: '../else' },
    { id: 'one' },
    { enabled: 1 },
    { url: 'https://example.test/' },
    { version: '1.2.0' },
    { platforms: ['ios'] },
    { requiredFeatures: [] },
    { sdkVersion: '8.0.0' },
    { files: null },
    { files: [] },
    { sha256: undefined },
    { sha256: '0'.repeat(64) },
    { revoked: [false] },
    { signature: 'invalid' },
    { zipSha256: '0'.repeat(64) },
    { releases: [old, old] },
    { releases: [{ ...old, path: '../old/' }] },
    { releases: [{ ...old, path: 'https://example.test/old/' }] },
    {
      releases: [
        { ...old, version: '..', path: 'releases/' + entry.id + '/../' },
      ],
    },
  ]) {
    index([{ ...entry, ...change }]);
    assert.throws(() => deploymentPack(root));
  }
});

test('rejects unsafe package names, wrong digests, absent references and invalid manifest bytes', t => {
  const { root, entry, index, file, manifest, put } = fixture(t);
  for (const name of [
    '../asset',
    'a/../../x',
    './x',
    '/absolute',
    'dist\\x',
    'https://example.test/x',
    'n%2Fx',
    'asset?query',
  ]) {
    index([{ ...entry, files: { ...entry.files, [name]: entry.sha256 } }]);
    assert.throws(() => deploymentPack(root), /Invalid package path/);
  }
  for (const hash of [
    'abc',
    entry.sha256.toUpperCase(),
    false,
    '0'.repeat(64),
  ]) {
    index([{ ...entry, files: { ...entry.files, [main]: hash } }]);
    assert.throws(() => deploymentPack(root));
  }
  for (const name of [metadata, main, asset, 'locales/fa.json']) {
    const files = { ...entry.files };
    delete files[name];
    index([{ ...entry, files }]);
    assert.throws(() => deploymentPack(root));
  }
  for (const change of [
    { id: 'org.example.other' },
    { main: '../x' },
    { tier: 'bad' },
    { sdkVersion: '?' },
  ]) {
    put(metadata, JSON.stringify({ ...manifest, ...change }));
    index();
    assert.throws(() => deploymentPack(root));
  }
  truncateSync(file(metadata), 256 * 1024 + 1);
  assert.throws(() => deploymentPack(root), /oversized/);
});

for (const name of [
  'index.json',
  'org.example.one',
  'org.example.one/dist',
  'org.example.one/' + main,
]) {
  test(
    'refuses links outside the catalog at ' + name,
    { skip: process.platform === 'win32' },
    t => {
      const { root, temp } = fixture(t);
      const link = join(root, name);
      const outside = join(temp, 'outside');
      renameSync(link, outside);
      symlinkSync(outside, link);
      assert.throws(() => deploymentPack(root), /Invalid/);
    }
  );
}

test('indexed ZIP bytes are checked and never distributed in the pack', t => {
  const { root, entry, file, index } = fixture(t);
  const host = createRequire(
    new URL('../../packages/frontend/plugin-host/package.json', import.meta.url)
  );
  const { zipSync } = host('fflate');
  const bytes = zipSync(
    Object.fromEntries(
      Object.keys(entry.files).map(name => [name, readFileSync(file(name))])
    )
  );
  entry.zipSha256 = sha(bytes);
  const zip = join(root, entry.id + '.zip');
  index();
  assert.throws(() => deploymentPack(root), /ENOENT/);
  writeFileSync(zip, bytes);
  assert.equal(
    JSON.parse(deploymentPack(root)).files[entry.zipSha256],
    undefined
  );
  truncateSync(zip, 1);
  assert.throws(() => deploymentPack(root), /Integrity mismatch/);
});

test('isolated releases are restricted to a validated program and its manifest', t => {
  const { root, entry, manifest, put, index } = fixture(t);
  const program = 'dist/program.json';
  delete manifest.lazyAssets;
  delete manifest.locales;
  manifest.tier = 'isolated';
  manifest.main = program;
  manifest.requiredFeatures = entry.requiredFeatures = ['isolated-execution'];
  manifest.contributes = { commands: [{ id: 'one.quote', title: 'Quote' }] };
  put(metadata, JSON.stringify(manifest));
  const write = id => {
    put(
      program,
      JSON.stringify({
        version: 1,
        commands: [
          { id, steps: [{ op: 'platform', as: 'x' }], result: { from: 'x' } },
        ],
      })
    );
    entry.sha256 = entry.files[program];
    index();
  };
  write('one.quote');
  assert.throws(() => deploymentPack(root), /Unexpected isolated/);
  for (const name of [asset, main, 'locales/fa.json']) delete entry.files[name];
  write('wrong');
  assert.throws(() => deploymentPack(root), /Invalid isolated/);
  write('one.quote');
  assert.equal(Object.keys(JSON.parse(deploymentPack(root)).files).length, 2);
});

test('signed packages must match their declared publisher and all listed hashes', t => {
  const { root, entry, manifest, put, index } = fixture(t);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  manifest.publisherKey = Buffer.from(
    publicKey.export({ format: 'jwk' }).x,
    'base64url'
  ).toString('base64');
  put(metadata, JSON.stringify(manifest));
  const names = Object.keys(entry.files)
    .sort()
    .map(key => [key, entry.files[key]]);
  const message = JSON.stringify([
    'affine-plugin-signature',
    1,
    entry.id,
    entry.version,
    names,
  ]);
  entry.signature = sign(null, Buffer.from(message), privateKey).toString(
    'base64'
  );
  index();
  assert.equal(
    JSON.parse(deploymentPack(root)).entries[0].signature,
    entry.signature
  );
  put(asset, 'different');
  index();
  assert.throws(() => deploymentPack(root), /Invalid publisher signature/);
});

test('a default client contains only the empty build placeholder', t => {
  const { root, temp } = fixture(t);
  const out = join(temp, 'client');
  mkdirSync(out);
  const chunk = join(out, '51.abc.js');
  const placeholder = JSON.stringify(deploymentPack(undefined));
  const empty = `const load = () => JSON.parse(${placeholder})`;
  writeFileSync(chunk, empty);
  const checkEmpty = () => verifyDeployment(root, [out], { absent: true });
  assert.equal(checkEmpty()[0].packages, 0);
  assert.throws(() => verifyDeployment(root, [out]), /Unexpected/);

  for (const extra of [
    deploymentPack(root),
    '{"entries":[],"files":{"unused":"eA=="}}',
    '{"entries":[{}],"files":{}}',
  ]) {
    writeFileSync(chunk, `${empty}; const stale = ${JSON.stringify(extra)}`);
    assert.throws(checkEmpty, /Unexpected/);
  }
});

test('release checks require exactly one matching client pack and an empty admin', t => {
  const { root, temp } = fixture(t);
  const out = join(temp, 'client');
  mkdirSync(out);
  const literal = JSON.stringify(deploymentPack(root));
  const chunk = join(out, '51.abc.js');
  const app = join(out, 'index.abc.js');
  writeFileSync(app, 'window.start = true');
  assert.equal(verifyDeployment(root, [out], { absent: true })[0].packages, 0);
  assert.throws(() => verifyDeployment(root, [out]), /Expected one/);
  writeFileSync(chunk, `const data = ${literal}`);
  assert.equal(verifyDeployment(root, [out])[0].chunk, '51.abc.js');
  assert.throws(
    () => verifyDeployment(root, [out], { absent: true }),
    /Unexpected/
  );
  writeFileSync(chunk, `const data = ${literal.replace(markerText, 'broken')}`);
  assert.throws(() => verifyDeployment(root, [out]), /Unexpected/);
  writeFileSync(chunk, `const data = ${literal}`);
  const older = join(out, '52.js');
  const previous = literal.replace(/[a-f0-9]{64}/g, 'f'.repeat(64));
  writeFileSync(older, `const stale = ${previous}`);
  assert.throws(() => verifyDeployment(root, [out]), /Unexpected/);
  writeFileSync(chunk, '// Does not contain a bundle');
  assert.throws(
    () => verifyDeployment(root, [out], { absent: true }),
    /Unexpected/
  );
  for (const prefix of ['shell', 'popup', 'backgroundWorker', 'abc.worker']) {
    const leaked = join(out, prefix + '.123.js');
    writeFileSync(older, '');
    writeFileSync(leaked, `const data = ${literal}`);
    assert.throws(() => verifyDeployment(root, [out]), /leaked/);
    writeFileSync(leaked, '');
  }
  writeFileSync(chunk, `const data = ${literal}`);
  writeFileSync(older, `const stale = ${literal}`);
  assert.throws(() => verifyDeployment(root, [out]), /Expected one/);
  writeFileSync(app, `const leaked = ${literal}`);
  assert.throws(() => verifyDeployment(root, [out]), /leaked/);
});

test('Rspack emits the JSON string only in the requested lazy chunk', async t => {
  const { root, temp } = fixture(t);
  const { rspack } = cli('@rspack/core');
  const out = join(temp, 'out');
  writeFileSync(
    join(temp, 'app.js'),
    'export const load = () => import("./lazy.js").then(m=>m.pack);'
  );
  writeFileSync(join(temp, 'other.js'), 'export const unrelated = "other";');
  writeFileSync(
    join(temp, 'lazy.js'),
    'export const pack = __AFFINE_DEPLOYMENT_PACK__;'
  );
  const compiler = rspack({
    context: temp,
    mode: 'production',
    target: 'node',
    entry: { app: './app.js', other: './other.js' },
    output: {
      path: out,
      filename: '[name].cjs',
      chunkFilename: '[id].cjs',
      library: { type: 'commonjs2' },
    },
    plugins: [new rspack.DefinePlugin(deploymentDefinitions(true, root))],
  });
  try {
    const stats = await new Promise((resolve, reject) =>
      compiler.run((error, stats) => (error ? reject(error) : resolve(stats)))
    );
    assert.equal(stats.hasErrors(), false, stats.toString('errors-only'));
    const matches = readdirSync(out).filter(name =>
      readFileSync(join(out, name), 'utf8').includes(markerText)
    );
    assert.equal(matches.length, 1);
    assert.ok(!['app.cjs', 'other.cjs'].includes(matches[0]));
    assert.equal(await cli(join(out, 'app.cjs')).load(), deploymentPack(root));
  } finally {
    await new Promise((resolve, reject) =>
      compiler.close(error => (error ? reject(error) : resolve()))
    );
  }
});
