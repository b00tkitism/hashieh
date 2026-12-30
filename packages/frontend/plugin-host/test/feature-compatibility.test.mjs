import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { catalogEntry } from './catalog-fixture.mjs';
import { createDevice } from './device-fixture.mjs';
import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const root = 'https://compatibility.test/plugins/';
const needs = { sdkVersion: '1.1.0', requiredFeatures: ['rich-tables'] };
const consumer = { activate: ctx => ctx };
const absent = { unsupportedFeatures: new Set(['rich-tables']) };

test('a missing feature prevents imports, configuration, migration, activation and dependent code while leaving other extensions usable', async t => {
  const storage = memory();
  const key = `plugin:${id}:device`;
  const raw = JSON.stringify({ settings: { size: '14' }, unrelated: 'kept' });
  storage.setItem(key, raw);
  const calls = [];
  const other = 'org.example.other';
  const provider = () => ({
    ...fixture(id, {
      ...needs,
      settingsVersion: 2,
      contributes: { settings: { $ref: './settings.json' } },
    }),
    schema: {
      type: 'object',
      properties: { size: { type: 'number', default: 1 } },
    },
    async load() {
      calls.push('import');
      return {
        configure() {
          calls.push('configure');
        },
        migrateSettings(values) {
          calls.push('migrate');
          return { size: Number(values.size) };
        },
        activate() {
          calls.push('activate');
        },
      };
    },
  });
  const blocked = createHost({ storage, ...absent });
  t.after(() => blocked.guard.leave());
  await blocked.load([
    provider(),
    fixture(
      dependencyId,
      { dependencies: { [id]: '*' } },
      {
        activate() {
          calls.push('dependent');
        },
      }
    ),
    fixture(other, {}, consumer),
  ]);
  await blocked.start();
  for (const name of [id, dependencyId]) {
    assert(blocked.enableIssues().has(name));
    await assert.rejects(blocked.activate(name), { code: 'unavailable' });
  }
  assert.match(blocked.enableIssues().get(id), /rich-tables/);
  assert.match(blocked.checkChanges([id]).issues.join(), /rich-tables/);
  const otherContext = await blocked.activate(other);
  assert.equal(otherContext.plugin.id, other);
  assert.deepEqual(calls, []);
  assert.equal(storage.getItem(key), raw);
  assert.equal(blocked.entries.get(id).failures, 0);

  const restored = createHost({ storage });
  t.after(() => restored.guard.leave());
  await restored.load([provider()]);
  await restored.start();
  await restored.activate(id);
  assert.equal(restored.settings(id).size, 14);
  assert.deepEqual(calls.toSorted(), [
    'activate',
    'configure',
    'import',
    'migrate',
  ]);
  assert.equal(storage.getItem(key), raw);
});

test('optional checks distinguish unsupported APIs, other platforms, unavailable device services and current support', async t => {
  const host = createHost({ platform: 'desktop', ...absent });
  t.after(() => host.guard.leave());
  await host.load([
    fixture(id, { platforms: ['desktop'], sdkVersion: '1.1.0' }, consumer),
  ]);
  await host.start();
  const { env } = await host.activate(id);
  assert(env.supports('capability-compatibility'));
  assert(!env.supports('rich-tables'));
  assert(env.supports('native-actions'));
  const check = env.compatibility;
  for (const request of [[], ['settings-pages', 'capability-compatibility']]) {
    assert.deepEqual(check(request), {
      supported: true,
      missing: [],
      recovery: 'none',
    });
  }
  assert.deepEqual(check(['settings-pages', 'mobile-actions']), {
    supported: false,
    missing: ['mobile-actions'],
    recovery: 'switch-platform',
  });
  assert.deepEqual(check(['native-actions', 'system-shortcuts']), {
    supported: false,
    missing: ['native-actions', 'system-shortcuts'],
    recovery: 'check-runtime',
  });
  const request = [
    'mobile-actions',
    'rich-tables',
    'unknown-client-feature',
    'native-actions',
  ];
  const state = check(request);
  assert.deepEqual(state, {
    supported: false,
    missing: request,
    recovery: 'update-client',
  });
  state.missing.length = 0;
  assert.equal(check(request).missing.length, 4);
  for (const invalid of [
    null,
    {},
    'rich-tables',
    ['a', 'a'],
    ['a.b'],
    ['a-'],
    ['a'.repeat(65)],
    Array.from({ length: 129 }, (_, i) => 'f' + i),
  ])
    assert.throws(() => check(invalid), { code: 'invalid' });
  await host.disable(host.entries.get(id));
  assert.throws(() => check([]), { code: 'disposed' });
});

test('startup checks masked and physical capabilities before running a deferred activation', async t => {
  for (const [platform, required, allowed] of [
    ['web', 'desktop-backups', false],
    ['android', 'mobile-actions', true],
    ['ios', 'native-actions', false],
    ['desktop', 'system-shortcuts', false],
  ]) {
    const host = createHost({ platform });
    t.after(() => host.guard.leave());
    let activated = 0;
    await host.load([
      fixture(
        id,
        { ...needs, platforms: [platform], requiredFeatures: [required] },
        {
          activate() {
            activated++;
          },
        }
      ),
    ]);
    await host.start();
    if (allowed) await host.activate(id);
    else await assert.rejects(host.activate(id), { code: 'unavailable' });
    assert.equal(activated, Number(allowed));
  }
});

test('lost API at the boundary between setup and activation cannot run extension callbacks', async t => {
  const host = createHost();
  t.after(() => host.guard.leave());
  let activated = 0;
  await host.load([
    fixture(id, needs, {
      activate() {
        activated++;
      },
    }),
  ]);
  host.featureOverrides.unsupported.add('rich-tables');
  await host.start();
  await assert.rejects(host.activate(id), { code: 'unavailable' });
  assert.equal(activated, 0);
});

test('a client with an incompatible release cannot approve it, while its neighbors can still be approved', async () => {
  const device = createDevice(root);
  device.release(id, '1.2.0', {
    ...needs,
    requiredFeatures: ['new-editor-2028'],
  });
  device.publish(dependencyId, '1.0.0');
  const { host } = await device.start();
  assert.match(host.enableIssues().get(id), /new-editor-2028/);
  await assert.rejects(host.applyChanges([id]), /new-editor-2028/);
  assert.equal(device.approved(id), null);
  await host.applyChanges([dependencyId]);
  assert(device.approved(dependencyId));
});

test('retained catalog ranks a compatible release first and verifies that the metadata agrees with the manifest', async () => {
  const device = createDevice(root);
  const byHash = new Map();
  function release(version, names) {
    const requirements = {
      version,
      sdkVersion: '1.1.0',
      platforms: ['web'],
      requiredFeatures: names,
    };
    const contents = {
      'affine-plugin.json': JSON.stringify({
        ...fixture(id).manifest,
        ...requirements,
      }),
      'dist/renderer.js': `export const version = '${version}'`,
    };
    const listed = catalogEntry(id, contents);
    for (const [file, hash] of Object.entries(listed.files))
      byHash.set(hash, contents[file]);
    return { ...listed, ...requirements };
  }
  const current = release('2.0.0', ['future-text-editor']);
  const descriptor = {
    ...current,
    releases: [release('1.0.0', ['rich-tables'])],
  };
  device.respond = url => {
    const location = new URL(url);
    if (location.pathname.endsWith('/index.json'))
      return Response.json([descriptor]);
    const file = byHash.get(location.searchParams.get('sha256'));
    return file === undefined
      ? new Response(null, { status: 404 })
      : new Response(file);
  };
  const first = await device.start();
  assert.equal(
    first.host.entries.get(id)?.manifest.version,
    '1.0.0',
    first.errors.join()
  );
  assert.equal(first.host.enableIssues().get(id), undefined);
  descriptor.requiredFeatures = ['rich-tables'];
  const lying = await device.start();
  assert(
    lying.errors.some(error => error.includes('disagree')),
    lying.errors.join()
  );
  assert.notEqual(lying.host.entries.get(id)?.manifest.version, '2.0.0');
});

test('a later incompatible revision cannot replace an approved cached release', async () => {
  const device = createDevice(root);
  device.release(id, '1.0.0', needs);
  await (await device.start()).host.applyChanges([id]);
  const approval = device.approved(id);
  device.release(id, '2.0.0', {
    ...needs,
    requiredFeatures: ['new-editor-2028'],
  });
  const { host } = await device.start();
  const installed = host.entries.get(id);
  assert.equal(installed.manifest.version, '1.0.0');
  assert.equal(installed.source.approval, approval);
  assert.equal(device.approved(id), approval);
  assert.match(installed.source.alternate.issue, /new-editor-2028/);
});

test('Extensions settings render localized fallback and recovery even with no working extension code', async () => {
  const React = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const device = createDevice(root);
  device.release(id, '2.0.0', {
    ...needs,
    requiredFeatures: ['new-editor-2028'],
  });
  const { host } = await device.start();
  for (const language of ['en', 'fa']) {
    const strings = JSON.parse(
      readFileSync(
        new URL(`../../i18n/src/resources/${language}.json`, import.meta.url),
        'utf8'
      )
    );
    const I18n = new Proxy(
      {},
      {
        get: (_, key) => values => {
          assert(key in strings, String(key));
          return strings[key].replace(
            /\{\{(\w+)\}\}/g,
            (_, name) => values[name]
          );
        },
      }
    );
    const { PluginRow } = await loadModule(
      '../src/plugin-row.tsx',
      { React },
      {
        react: React,
        '@affine/i18n': { I18n, useI18n: () => I18n },
        './runtime': { host, usePluginRevision: () => 0 },
      }
    );
    const row = renderToStaticMarkup(
      React.createElement(PluginRow, {
        entry: host.entries.get(id),
        blocked: host.enableIssues().get(id),
        runtime: host,
      })
    );
    assert.match(row, /data-compatibility-fallback="update-client"/);
    assert.match(row, /<bdi dir="ltr">new-editor-2028<\/bdi>/);
    for (const key of ['title', 'missing', 'content', 'update'])
      assert(
        row.includes(strings['com.affine.plugins.compatibility.' + key]),
        key
      );
  }
});

test('native directory, worker and clipboard prerequisites are tested without touching user data or prompting', async t => {
  const touched = [];
  const denied = () => {
    throw new DOMException('Denied', 'SecurityError');
  };
  const exposed = {
    showDirectoryPicker: () => touched.push('picker'),
    navigator: { clipboard: { write: () => touched.push('write') } },
  };
  const supported = {
    globalThis: Object.assign(Object.create(globalThis), {
      showDirectoryPicker: exposed.showDirectoryPicker,
    }),
    Worker: class {
      constructor() {
        touched.push('worker');
      }
    },
    ClipboardItem: { supports: () => true },
    indexedDB: { open: () => touched.push('open') },
    IDBKeyRange: {},
  };
  Object.defineProperty(supported.globalThis, 'navigator', {
    value: exposed.navigator,
  });
  const requirements = [
    'directories',
    'local-collections',
    'worker-calls',
    'clipboard-transfer',
  ];
  for (const [changes, missing] of [
    [{}, []],
    [
      {
        globalThis: Object.create(globalThis, {
          navigator: { value: exposed.navigator },
          showDirectoryPicker: { value: undefined },
        }),
      },
      ['directories'],
    ],
    [
      {
        globalThis: Object.create(globalThis, {
          navigator: { value: exposed.navigator },
          showDirectoryPicker: { get: denied },
        }),
      },
      ['directories'],
    ],
    [{ indexedDB: undefined }, ['directories', 'local-collections']],
    [{ Worker: undefined }, ['worker-calls']],
    [{ ClipboardItem: { supports: () => false } }, ['clipboard-transfer']],
  ]) {
    const { Host } = await loadModule('../src/host.ts', {
      ...supported,
      ...changes,
    });
    const host = createHost({}, Host);
    t.after(() => host.guard.leave());
    let imports = 0;
    await host.load([
      {
        ...fixture(id, { ...needs, requiredFeatures: requirements }),
        async load() {
          imports++;
          return consumer;
        },
      },
      fixture(dependencyId, {}, consumer),
    ]);
    await host.start();
    const { env } = await host.activate(dependencyId);
    assert.deepEqual(env.compatibility(requirements), {
      supported: !missing.length,
      missing,
      recovery: missing.length ? 'check-runtime' : 'none',
    });
    if (missing.length)
      await assert.rejects(host.activate(id), { code: 'unavailable' });
    else await host.activate(id);
    assert.equal(imports, Number(!missing.length));
    assert.deepEqual(touched, []);
  }
});

test('a development reload stops the previous instance and blocks a build with new unsatisfied requirements before import', async t => {
  const host = createHost(absent);
  t.after(() => host.guard.leave());
  const old = { ...fixture(id, {}, consumer), development: true };
  await host.load([old]);
  await host.start();
  const prior = await host.activate(id);
  let imports = 0;
  const next = {
    ...fixture(id, { ...needs, version: '2.0.0' }),
    development: true,
    async load() {
      imports++;
      return consumer;
    },
  };
  assert.equal(await host.reloadDevelopment(next), true);
  assert(prior.signal.aborted);
  assert.match(host.enableIssues().get(id), /rich-tables/);
  await assert.rejects(host.activate(id), { code: 'unavailable' });
  assert.equal(imports, 0);
  assert.equal(await host.reloadDevelopment(old), true);
  assert.equal((await host.activate(id)).plugin.version, '1.0.0');
});

test('a temporarily incompatible device leaves a saved approval untouched across restarts', async () => {
  const unsupportedFeatures = new Set();
  const device = createDevice(root, {}, { unsupportedFeatures });
  device.release(id, '1.0.0', needs);
  await (await device.start()).host.applyChanges([id]);
  const approval = device.approved(id);
  assert(approval);
  unsupportedFeatures.add('rich-tables');
  const { host } = await device.start();
  assert.equal(host.entries.get(id)?.status, 'disabled');
  assert.match(host.enableIssues().get(id), /rich-tables/);
  await assert.rejects(host.activate(id), { code: 'unavailable' });
  assert.equal(device.approved(id), approval);
  unsupportedFeatures.clear();
  const recovered = await device.start();
  assert.equal(recovered.host.enableIssues().has(id), false);
  assert(recovered.host.isOn(recovered.host.entries.get(id)));
  assert.equal(device.approved(id), approval);
});
