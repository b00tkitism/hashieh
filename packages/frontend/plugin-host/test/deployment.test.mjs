import assert from 'node:assert/strict';
import { test } from 'node:test';

import { catalogEntry } from './catalog-fixture.mjs';
import { createHost, fixture, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const id = 'org.example.deployed';
const meta = 'affine-plugin.json';
const main = 'dist/renderer.js';
const css = 'dist/style.css';
const clients = ['desktop', 'web', 'mobile', 'android', 'ios'];

function deployment(...definitions) {
  const files = {};
  const entries = definitions.map(changes => {
    const manifest = {
      id,
      name: 'Deployed',
      version: '1.0.0',
      sdkVersion: '1.0.0',
      tier: 'stable',
      platforms: clients,
      main,
      ...changes,
    };
    const contents = {
      [meta]: JSON.stringify(manifest),
      [main]: 'export {}',
      [css]: '.deployed{color:inherit}',
    };
    const entry = catalogEntry(manifest.id, contents);
    for (const [file, hash] of Object.entries(entry.files)) {
      files[hash] = Buffer.from(contents[file]).toString('base64');
    }
    return entry;
  });
  return { entries, files };
}

async function device(platform, user = null) {
  const data = memory();
  const requests = [];
  const localStorage = {
    ...data,
    key: i => data.keys()[i] ?? null,
    get length() {
      return data.keys().length;
    },
  };
  const { accountStorage, discoverSources, trustedServerKey } =
    await loadModule('../src/startup.ts', {
      BUILD_CONFIG: { enablePlugins: true, deploymentPlugins: true },
      localStorage,
      fetch: async url => {
        requests.push(url);
        assert.equal(url, '/api/auth/session');
        return user === false
          ? new Response(null, { status: 503 })
          : Response.json({ user: user ? { id: user } : null });
      },
      navigator: { onLine: false },
      indexedDB: { open: () => assert.fail('Manual cache opened') },
    });
  for (const prefix of ['', 'extensions:local:', 'extensions:alice:']) {
    data.setItem(prefix + trustedServerKey, 'https://other.invalid');
    data.setItem(prefix + 'enabled:org.example.old', 'stale');
    data.setItem(prefix + 'enabled:' + id, 'denied');
  }
  const storage = accountStorage();
  const errors = [];
  return {
    data,
    storage,
    requests,
    errors,
    signIn(value) {
      user = value;
    },
    start: (pack, load = async () => pack) =>
      discoverSources(platform, storage, errors, {
        version: '0.27.5',
        deployment: load,
      }),
  };
}

test('the same build starts on each client without a catalog, cache or saved install', async () => {
  const pack = deployment({});
  const approvals = new Set();
  for (const client of clients) {
    const d = await device(client);
    const original = d.data.keys().map(k => [k, d.data.getItem(k)]);
    const { sources, server } = await d.start(pack);
    assert.deepEqual(d.errors, []);
    assert.equal(server, undefined);
    assert.equal(sources.length, 1);
    const [source] = sources;
    assert.equal(source.installed, true);
    assert.equal(source.deployment, true);
    assert.equal(source.enabled, true);
    assert.equal(source.verifyFiles, undefined);
    assert.equal(source.checkOffline, undefined);
    assert.equal(source.approval, source.savedApproval);
    assert.match(source.approval, /^sha256:[a-f0-9]{64}$/);
    approvals.add(source.approval);
    const { signal } = new AbortController();
    await source.prepare(signal);
    assert.equal(source.css, '.deployed{color:inherit}');
    await source.preload(signal);
    await source.checkImport();
    await source.checkSession();
    source.checkApproval();
    assert.deepEqual(
      d.requests,
      ['web', 'mobile'].includes(client)
        ? Array.from({ length: 4 }, () => '/api/auth/session')
        : []
    );
    assert.deepEqual(
      d.data.keys().map(k => [k, d.data.getItem(k)]),
      original
    );
    assert.deepEqual(
      d.storage.keys().filter(key => key.startsWith('enabled:')),
      ['enabled:' + id]
    );
    assert.equal(d.storage.getItem('enabled:' + id), source.approval);
    assert.equal(d.storage.getItem('enabled:org.example.old'), null);
    assert.throws(
      () => d.storage.removeItem('enabled:' + id),
      /supplied by this build/
    );
    assert.throws(
      () => d.storage.setItem('enabled:' + id, 'other'),
      /supplied by this build/
    );
    assert.throws(() => d.storage.useDeployment([]), /already loaded/);
    d.storage.setItem('grant', 'one');
    d.storage.setAccount('different');
    assert.equal(d.storage.getItem('grant'), null);
    assert.equal(d.storage.getItem('enabled:' + id), source.approval);
  }
  assert.equal(approvals.size, 1);
});

test('disabled, incompatible, ambiguous and withdrawn packages cannot displace a valid one', async () => {
  const pack = deployment(
    {},
    { id: id + '.disabled' },
    { id: id + '.web', platforms: ['web'] },
    { id: id + '.twice' },
    { id: id + '.twice' },
    { id: id + '.withdrawn' }
  );
  pack.entries[1].enabled = false;
  pack.entries[5].revoked = [pack.entries[5].files[meta]];
  const d = await device('android');
  const { sources } = await d.start(pack);
  assert.deepEqual(
    sources.map(s => s.manifest.id),
    [id]
  );
  assert.equal(d.errors.length, 2);
  assert.match(d.errors.join(' '), /one descriptor/);
  assert.match(d.errors.join(' '), /Revoked deployment/);
  assert.deepEqual(d.requests, []);
});

for (const file of [meta, main, css]) {
  test(
    'tampered ' +
      file +
      ' fails before use without falling back to the network',
    async () => {
      const pack = deployment({});
      pack.files[pack.entries[0].files[file]] =
        Buffer.from('changed').toString('base64');
      const d = await device('desktop');
      const { sources } = await d.start(pack);
      if (file === meta) {
        assert.deepEqual(sources, []);
        assert.match(d.errors.join(' '), /integrity mismatch/);
      } else {
        const { signal } = new AbortController();
        const [source] = sources;
        await assert.rejects(
          file === main ? source.preload(signal) : source.prepare(signal),
          /integrity mismatch/
        );
      }
      assert.deepEqual(d.requests, []);
    }
  );
}

test('a broken or absent deployment cannot silently fall back to a saved catalog', async () => {
  for (const pack of [undefined, { entries: [], files: [] }, { files: {} }]) {
    const d = await device('ios');
    await assert.rejects(d.start(pack), /Invalid deployment catalog/);
    assert.deepEqual(d.requests, []);
  }
  const d = await device('desktop');
  const { sources } = await d.start(deployment());
  assert.deepEqual(sources, []);
  assert.equal(d.storage.getItem('enabled:org.example.old'), null);
  assert.deepEqual(d.requests, []);
});

test('changing accounts while fetching the bundle cannot approve any deployed source', async () => {
  const d = await device('web', 'alice');
  await assert.rejects(
    d.start(null, async () => {
      d.signIn('bob');
      return deployment({});
    }),
    /Session changed/
  );
  assert.equal(d.storage.getItem('enabled:' + id), 'denied');
});

test('session checks during import and activation are independent of discovery', async () => {
  const d = await device('mobile', 'alice');
  const {
    sources: [source],
  } = await d.start(deployment({}));
  d.signIn('bob');
  await assert.rejects(source.checkImport(), /Session changed/);
  await assert.rejects(source.checkSession(), /Session changed/);
  assert.equal(d.requests.length, 4);
});

test('deployment consent is separate from same-ID manual installs and revocations persist across restarts', async () => {
  const storage = memory();
  const open = async deployed => {
    const host = createHost({ storage });
    const source = fixture(id, {
      sdkVersion: '1.1.0',
      capabilities: [],
      optionalCapabilities: ['notes.read'],
    });
    if (deployed) {
      source.deployment = true;
      source.approval = 'sha256:deployed';
    }
    await host.load([source]);
    const entry = host.entries.get(id);
    assert(entry, host.errors.join(' '));
    return {
      allowed: () => host.grants.has(entry, 'notes.read'),
      decide: value => host.grants.set(entry, ['notes.read'], value),
      folders: () => host.grants.folderEpoch(id, true),
      drafts: () => host.grants.draftEpoch(id, true),
    };
  };
  const manual = await open(false);
  manual.decide(true);
  assert(manual.allowed());
  const deployed = await open(true);
  assert.equal(deployed.allowed(), false);
  assert.notEqual(deployed.folders(), manual.folders());
  assert.notEqual(deployed.drafts(), manual.drafts());
  deployed.decide(true);
  const reopened = await open(true);
  assert(reopened.allowed());
  assert.equal(reopened.folders(), deployed.folders());
  assert.equal(reopened.drafts(), deployed.drafts());
  reopened.decide(false);
  assert.equal((await open(true)).allowed(), false);
  assert(manual.allowed());
});

test('revocations survive a broader deployment and changes from optional to required', async () => {
  const storage = memory();
  const open = async (version, broader) => {
    const host = createHost({ storage });
    const source = fixture(id, {
      sdkVersion: '1.1.0',
      version,
      capabilities: broader
        ? ['notes.read', 'workspace.write', 'net', 'storage']
        : ['notes.read', 'net'],
      optionalCapabilities: broader
        ? ['comments.read', 'ai.generate']
        : ['workspace.write', 'ai.generate'],
      hosts: broader ? ['previous.example.org', 'new.example.org'] : ['*'],
    });
    source.deployment = true;
    source.approval = 'sha256:deployed-' + version;
    await host.load([source]);
    const entry = host.entries.get(id);
    assert(entry, host.errors.join(' '));
    return {
      allowed: name => host.grants.has(entry, name),
      decide: (name, value) => host.grants.set(entry, [name], value),
      list: () => host.grants.list(entry).map(({ permission }) => permission),
      signal: name => host.grants.signal(entry, name),
    };
  };
  const old = await open('1.0.0', false);
  old.decide('notes.read', false);
  old.decide('workspace.write', false);
  old.decide('net:previous.example.org', false);
  old.decide('ai.generate', true);
  const updated = await open('1.1.0', true);
  assert.equal(updated.allowed('notes.read'), false);
  assert.equal(updated.allowed('workspace.write'), false);
  assert.equal(updated.allowed('ai.generate'), false);
  assert.equal(updated.allowed('net:previous.example.org'), false);
  const site = new URL('https://new.example.org/');
  assert(updated.allowed(site));
  for (const name of ['net', 'storage', 'workspace.write', 'notes.read'])
    assert(updated.list().includes(name), name);
  const signal = updated.signal(site);
  updated.decide('net', false);
  assert.equal(signal.aborted, true);
  assert.equal(updated.allowed(site), false);
  updated.decide('storage', false);
  const next = await open('1.2.0', true);
  for (const name of ['storage', 'net', site, 'workspace.write', 'notes.read'])
    assert.equal(next.allowed(name), false);
  next.decide('notes.read', true);
  assert(next.allowed('notes.read'));
});

test('a server prompt cannot reinstate network access after it is revoked', async () => {
  const storage = memory();
  const shown = Promise.withResolvers();
  const answer = Promise.withResolvers();
  let asked = 0;
  async function open() {
    const host = createHost({
      storage,
      askPermission: async () => {
        asked++;
        shown.resolve();
        return answer.promise;
      },
    });
    const source = fixture(id, { capabilities: ['net'], hosts: ['*'] });
    source.deployment = true;
    await host.load([source]);
    const entry = host.entries.get(id);
    return {
      ask: name => host.grants.request(entry, name, true),
      has: name => host.grants.has(entry, name),
      check: name => host.grants.check(entry, name),
      signal: name => host.grants.signal(entry, name),
      decide: (name, value) => host.grants.set(entry, [name], value),
    };
  }
  const first = await open();
  const other = await open();
  const a = 'net:one.example.org';
  const b = 'net:two.example.org';
  first.decide(a, true);
  assert(first.has(a));
  const previous = first.signal(a);
  const pending = first.ask(b);
  await shown.promise;
  other.decide('net', false);
  answer.resolve(true);
  assert.equal(await pending, false);
  assert.equal(await first.ask(b), false);
  assert.equal(asked, 1);
  assert.equal(first.has('net'), false);
  assert.equal(first.has(a), false);
  assert.equal(first.has(b), false);
  assert.throws(() => first.decide(b, true), { code: 'permission_denied' });
  other.decide('net', true);
  first.check(a);
  assert.equal(previous.aborted, true);
  assert.equal(first.has(a), true);
  assert.equal(first.has(b), false);
  assert(await first.ask(b));
  assert.equal(asked, 2);
});

test('an unknown web account never loads the bundle', async () => {
  const d = await device('web', false);
  const { sources } = await d.start(null, async () =>
    assert.fail('bundle loaded')
  );
  assert.deepEqual(sources, []);
  assert.match(d.errors.join(' '), /session unavailable/);
});
