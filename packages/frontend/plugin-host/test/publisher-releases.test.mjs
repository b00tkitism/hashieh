import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';

import { createDevice } from './device-fixture.mjs';
import { id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { product } from './product.mjs';

const root = 'https://releases.test/web/plugins/';
const sha = value => createHash('sha256').update(value).digest('hex');

function publisher() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const key = Buffer.from(
    publicKey.export({ format: 'jwk' }).x,
    'base64url'
  ).toString('base64');
  return {
    key,
    sign(version, files) {
      const sorted = Object.keys(files)
        .sort()
        .map(file => [file, files[file]]);
      const message = JSON.stringify([
        'affine-plugin-signature',
        1,
        id,
        version,
        sorted,
      ]);
      return sign(null, Buffer.from(message), privateKey).toString('base64');
    },
  };
}

/** The contents and descriptor fields of one release. */
function release(version, { manifest, signer, ...listed } = {}) {
  const contents = {
    'affine-plugin.json': JSON.stringify({
      id,
      version,
      name: 'Releases',
      sdkVersion: '1.0.0',
      tier: 'stable',
      platforms: ['web', 'desktop'],
      main: 'dist/renderer.js',
      publisherKey: signer?.key,
      ...manifest,
    }),
    'dist/renderer.js': `export const version = '${version}'`,
  };
  const files = Object.fromEntries(
    Object.entries(contents).map(([file, bytes]) => [file, sha(bytes)])
  );
  return {
    contents,
    listed: {
      version,
      sdkVersion: '1.0.0',
      files,
      signature: signer?.sign(version, files),
      ...listed,
    },
  };
}

/** A device whose server publishes one descriptor. */
function setup() {
  const device = createDevice(root);
  let descriptor;
  /** Further descriptors, exactly as the index has them. */
  device.others = [];
  let byHash = new Map();
  let byPath = new Map();
  device.respond = url => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith('/index.json')) {
      return Response.json([descriptor, ...device.others]);
    }
    const bytes =
      byPath.get(pathname) ?? byHash.get(searchParams.get('sha256'));
    return bytes === undefined
      ? new Response(null, { status: 404 })
      : new Response(bytes);
  };
  /** The first release is the descriptor itself, the rest are its `releases`. */
  device.serve = ([first, ...others], extra = {}) => {
    byHash = new Map();
    byPath = new Map();
    for (const { contents, listed } of [first, ...others]) {
      for (const [file, bytes] of Object.entries(contents)) {
        if (listed.path) {
          byPath.set(`/web/plugins/${listed.path}${file}`, bytes);
        } else {
          byHash.set(sha(bytes), bytes);
        }
      }
    }
    descriptor = {
      id,
      ...first.listed,
      ...(others.length && { releases: others.map(({ listed }) => listed) }),
      ...extra,
    };
  };
  device.discover = async (version = '0.27.5', platform = 'web', mocks) => {
    const api = await loadModule('../src/startup.ts', device.globals, mocks);
    const errors = [];
    const { sources } = await api.discoverSources(
      platform,
      api.accountStorage(),
      errors,
      { version }
    );
    return { source: sources[0], errors };
  };
  device.publisherKey = () =>
    device.globals.localStorage.getItem(`extensions:alice:publisher:${id}`);
  return device;
}

/** What the marketplace has for apps from before SDK 1.0. It is not signed. */
const notice = release('2.0.0', {
  sdkVersion: '0.0.0',
  manifest: { sdkVersion: undefined, apiVersion: '^2.0.0' },
});

const running = ({ host }) => {
  const { status, manifest } = host.entries.get(id);
  return [manifest.version, status];
};

test('clients on different versions of AFFiNE share one catalog', async () => {
  const device = setup();
  device.serve([
    release('2.0.0', {
      engines: { affine: '>=0.28.0' },
      manifest: { engines: { affine: '>=0.28.0' } },
    }),
    release('1.1.0'),
    release('1.0.0'),
  ]);
  for (const [client, expected] of [
    ['0.28.1', '2.0.0'],
    ['0.27.5', '1.1.0'],
  ]) {
    const { source, errors } = await device.discover(client);
    assert.equal(source.manifest.version, expected, client);
    assert.deepEqual(errors, []);
  }
});

test('the platform and the SDK of a release decide as well', async () => {
  const device = setup();
  device.serve([
    release('3.0.0', {
      sdkVersion: '2.0.0',
      manifest: { sdkVersion: '2.0.0' },
    }),
    release('2.0.0', {
      platforms: ['mobile'],
      manifest: { platforms: ['mobile'] },
    }),
    release('1.0.0'),
  ]);
  const version = async platform =>
    (await device.discover('0.27.5', platform)).source.manifest.version;
  assert.equal(await version('web'), '1.0.0');
  assert.equal(await version('mobile'), '2.0.0');
});

test('a client without permission support picks the compatible release before reading new manifests', async () => {
  const device = setup();
  device.serve([
    release('2.0.0', {
      sdkVersion: '1.1.0',
      manifest: {
        sdkVersion: '1.1.0',
        capabilities: ['access.read'],
        optionalCapabilities: ['docs.delete'],
      },
    }),
    release('1.0.0'),
  ]);
  const legacy = await device.discover('0.27.5', 'web', {
    './sdk-version': {
      sdkVersion: '1.0.0',
      supportedSdkVersions: ['1.0.0'],
      features: new Set(),
    },
  });
  assert.equal(legacy.source.manifest.version, '1.0.0');
  assert.deepEqual(legacy.errors, []);
  const current = await device.discover();
  assert.equal(current.source.manifest.version, '2.0.0');
  assert.deepEqual(current.source.manifest.capabilities, ['access.read']);
  assert.deepEqual(current.errors, []);
});

test('without a release for this client the descriptor says why', async () => {
  const device = setup();
  const engines = { affine: '>=9.0.0' };
  device.serve([
    release('2.0.0', { engines, manifest: { engines } }),
    release('1.0.0', { engines, manifest: { engines } }),
  ]);
  const { host } = await device.start();
  assert.equal(host.entries.get(id).manifest.version, '2.0.0');
  assert.match(host.enableIssues().get(id), new RegExp(`Requires ${product}`));
});

test('a descriptor for apps from before SDK 1.0 is never the choice', async () => {
  const device = setup();
  device.serve([notice, release('2.0.0'), release('1.0.0')]);
  const { source, errors } = await device.discover();
  assert.deepEqual(errors, []);
  assert.equal(source.manifest.sdkVersion, '1.0.0');
  // Without a release for this client, the newest one says why.
  const engines = { affine: '>=9.0.0' };
  const later = { engines, manifest: { engines } };
  device.serve([notice, release('1.0.0', later), release('2.0.0', later)]);
  const { host } = await device.start();
  assert.equal(host.entries.get(id).manifest.version, '2.0.0');
  assert.match(host.enableIssues().get(id), new RegExp(`Requires ${product}`));
});

test('a revoked release gives way to an older one', async () => {
  const device = setup();
  const newest = release('2.0.0');
  device.serve([newest, release('1.0.0')], {
    revoked: [newest.listed.files['dist/renderer.js']],
  });
  assert.equal((await device.discover()).source.manifest.version, '1.0.0');
});

test('a descriptor lists at most five other releases', async () => {
  const device = setup();
  const releases = ['7', '6', '5', '4', '3', '2'].map(major =>
    release(`${major}.0.0`)
  );
  device.serve(releases);
  const five = await device.discover();
  assert.equal(five.source.manifest.version, '7.0.0');
  assert.deepEqual(five.errors, []);
  device.serve([...releases, release('1.0.0')]);
  const six = await device.discover();
  assert.equal(six.source, undefined);
  assert.match(six.errors.join(), /more than 5 other releases/);
});

test('a damaged descriptor costs its own plugin only', async () => {
  const bad = 'org.example.bad';
  const revoked = ['0'.repeat(64)];
  for (const damaged of [
    { releases: [], revoked },
    { releases: [], revoked, files: null },
    { releases: [], sdkVersion: { toString: 1 } },
  ]) {
    const device = setup();
    device.serve([release('1.0.0')]);
    device.others = [{ id: bad, version: '2.0.0', ...damaged }];
    const { source, errors } = await device.discover();
    const label = JSON.stringify(damaged);
    assert.equal(source?.manifest.version, '1.0.0', label);
    assert.equal(errors.length, 1, label);
    assert.match(errors[0], /org\.example\.bad/, label);
  }
});

test('an unusable release is reported and the others still work', async () => {
  const device = setup();
  const broken = release('3.0.0');
  broken.listed.path = '../elsewhere/';
  const nameless = release('2.0.0');
  delete nameless.listed.version;
  device.serve([release('1.0.0'), broken, nameless]);
  const { source, errors } = await device.discover();
  assert.equal(source.manifest.version, '1.0.0');
  assert.deepEqual(errors, [
    `Invalid release of ${id}`,
    `Invalid release of ${id}`,
  ]);
});

test('what a release says about itself must match its manifest', async () => {
  const device = setup();
  // The catalog says that this runs on the web. Its manifest says otherwise.
  device.serve([
    release('1.0.0'),
    release('2.0.0', {
      platforms: ['web'],
      manifest: { platforms: ['desktop'] },
    }),
  ]);
  const { source, errors } = await device.discover();
  assert.equal(source, undefined);
  assert.match(errors.join(), /Catalog and manifest disagree/);
});

test('an approved release stays approved after it moved to its own folder', async () => {
  const device = setup();
  const old = release('1.0.0');
  device.serve([old]);
  const { host } = await device.start();
  await host.enable(id, true);
  const approval = device.approved(id);

  const engines = { affine: '>=0.28.0' };
  device.serve([
    release('2.0.0', { engines, manifest: { engines } }),
    {
      ...old,
      listed: { ...old.listed, path: `releases/${id}/1.0.0/` },
    },
  ]);
  // Also a device that has to download it again gets the same bytes.
  await device.forget(key => key.includes(`/${id}/`));
  device.requests.length = 0;
  const next = await device.start();
  assert.deepEqual(running(next), ['1.0.0', 'configured']);
  assert.deepEqual(next.errors, []);
  assert.equal(device.approved(id), approval);
  assert.ok(
    device.requests.some(url =>
      url.startsWith(`${root}releases/${id}/1.0.0/dist/renderer.js?sha256=`)
    )
  );
  assert.equal(next.host.entries.get(id).source.alternate, undefined);
});

test('the first approved signature names the publisher', async () => {
  const device = setup();
  const author = publisher();
  device.serve([release('1.0.0', { signer: author })]);
  const { host } = await device.start();
  const { source } = host.entries.get(id);
  assert.deepEqual(source.publisher, { key: author.key, verified: true });
  // Looking at a plugin or turning it off approves nothing.
  assert.equal(device.publisherKey(), null);
  await host.enable(id, true);
  assert.equal(device.publisherKey(), author.key);
  assert.equal(host.publisherKey(id), author.key);
});

test('a signature that does not match the files stops the release', async () => {
  const device = setup();
  const author = publisher();
  const good = release('1.0.0', { signer: author });
  const other = release('2.0.0', { signer: author });
  // Changed files with the signature of another release.
  const forged = release('1.0.1');
  forged.contents['affine-plugin.json'] = release('1.0.1', {
    signer: author,
  }).contents['affine-plugin.json'];
  forged.listed.files['affine-plugin.json'] = sha(
    forged.contents['affine-plugin.json']
  );
  forged.listed.signature = other.listed.signature;
  for (const bad of [
    forged,
    release('1.0.1', { signature: good.listed.signature }),
    release('1.0.1', { signer: author, signature: 'AAAA' }),
  ]) {
    device.serve([bad]);
    const { source, errors } = await device.discover();
    assert.equal(source, undefined);
    assert.match(errors.join(), /Publisher signature .* does not match/);
  }
});

test('a key without a signature promises nothing', async () => {
  const device = setup();
  device.serve([
    release('1.0.0', { manifest: { publisherKey: publisher().key } }),
  ]);
  const { source, errors } = await device.discover();
  assert.deepEqual(errors, []);
  assert.equal(source.publisher, undefined);
});

async function signed() {
  const device = setup();
  const author = publisher();
  device.serve([release('1.0.0', { signer: author })]);
  const { host } = await device.start();
  await host.enable(id, true);
  return { device, author };
}

test('a newer release of the same publisher is an ordinary update', async () => {
  const { device, author } = await signed();
  device.serve([release('1.1.0', { signer: author })]);
  const { host, errors } = await device.start();
  const { source } = host.entries.get(id);
  assert.equal(source.publisherIssue, undefined);
  assert.equal(host.enableIssues().get(id), undefined);
  assert.deepEqual(errors, []);
});

test('a plugin stays on when the notice for older apps comes or goes', async () => {
  const { device, author } = await signed();
  const current = release('1.0.0', { signer: author });
  for (const served of [[notice, current], [current]]) {
    device.serve(served);
    const { host, errors } = await device.start();
    assert.deepEqual(errors, []);
    assert.deepEqual(running({ host }), ['1.0.0', 'configured']);
    assert.equal(host.entries.get(id).source.alternate, undefined);
  }
});

test('a signature counts the same beside a notice for older apps', async () => {
  const { device, author } = await signed();
  for (const [signer, issue] of [
    [author, undefined],
    [undefined, 'unsigned'],
    [publisher(), 'changed'],
  ]) {
    device.serve([notice, release('2.0.0', { signer })]);
    const { source, errors } = await device.discover();
    assert.deepEqual(errors, []);
    const next = issue ? source.alternate : source;
    assert.equal(next.manifest.version, '2.0.0');
    assert.equal(next.publisherIssue, issue);
  }
  const forged = release('2.0.0', { signer: author });
  forged.listed.signature = release('1.9.0', {
    signer: author,
  }).listed.signature;
  device.serve([notice, forged]);
  const { errors } = await device.discover();
  assert.match(errors.join(), /Publisher signature .* does not match/);
});

for (const [kind, signer] of [
  ['changed', publisher()],
  ['unsigned', undefined],
]) {
  test(`${kind}: the release waits and the approved one keeps running`, async () => {
    const { device, author } = await signed();
    device.serve([release('2.0.0', { signer })]);
    const { host } = await device.start();
    assert.deepEqual(running({ host }), ['1.0.0', 'configured']);
    const { source } = host.entries.get(id);
    assert.equal(source.alternate.publisherIssue, kind);
    assert.match(source.alternate.issue, /sign/);
    await assert.rejects(host.changeRevision(id), /sign/);
    await assert.rejects(
      host.applyChanges([{ id, update: true, enable: true }])
    );
    assert.equal(device.publisherKey(), author.key);

    await host.trustPublisher(id);
    assert.equal(device.publisherKey(), signer?.key ?? '');
    const next = await device.start();
    const after = next.host.entries.get(id).source;
    assert.equal(after.publisherIssue, undefined);
    assert.equal(next.host.enableIssues().get(id), undefined);
    // The old release was approved before. It does not name its key again.
    assert.equal(device.publisherKey(), signer?.key ?? '');
    await next.host.applyChanges([{ id, update: true, enable: true }]);
    assert.deepEqual(running(await device.start()), ['2.0.0', 'configured']);
  });

  test(`${kind}: without the approved files nothing runs`, async () => {
    const { device } = await signed();
    device.serve([release('2.0.0', { signer })]);
    await device.forget(key => key.includes(`/${id}/`));
    const { host } = await device.start();
    assert.equal(host.entries.get(id).source.publisherIssue, kind);
    assert.ok(host.enableIssues().get(id));
    await assert.rejects(host.enable(id, true));
  });
}

test('a plugin approved before the host knew keys gets its key from that release', async () => {
  const { device, author } = await signed();
  device.globals.localStorage.removeItem(`extensions:alice:publisher:${id}`);
  device.serve([release('2.0.0', { signer: publisher() })]);
  const { host } = await device.start();
  assert.equal(device.publisherKey(), author.key);
  assert.equal(host.entries.get(id).source.alternate.publisherIssue, 'changed');
});

test('removing a plugin forgets its publisher', async () => {
  const { device } = await signed();
  const { host } = await device.start();
  await host.removeCatalogPlugin(id);
  assert.equal(device.publisherKey(), null);
});

test('a device without Ed25519 does not remember or trust a key', async () => {
  const { publisherStatus, publisherProblem } = await loadModule(
    '../src/signature.ts'
  );
  const unchecked = { key: 'k', verified: false };
  assert.equal(publisherStatus(null, unchecked), 'unchecked');
  assert.equal(publisherProblem(null, unchecked), undefined);
  assert.equal(publisherProblem('k', unchecked).kind, 'unchecked');
});
