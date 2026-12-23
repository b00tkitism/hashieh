import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Window } from 'happy-dom';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

test('only the exact SDK contract is loadable and old entries never import', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const input = fixture(id).manifest;
  assert.equal(manifest.parse(input).sdkVersion, '1.0.0');
  for (const fields of [
    { sdkVersion: undefined, apiVersion: '1.0.0' },
    { sdkVersion: undefined, apiVersion: '^1.4.0' },
    { sdkVersion: '^1.0.0' },
    { apiVersion: '^1' },
    { node: 'dist/node.js' },
    { capabilities: ['node'] },
  ]) {
    assert(!manifest.safeParse({ ...input, ...fields }).success);
  }
  const runtime = createHost();
  let imported = false;
  await runtime.load([
    {
      ...fixture(id, { sdkVersion: '1.4.0' }),
      load: async () => {
        imported = true;
        return {};
      },
    },
  ]);
  assert(!imported);
  assert.match(runtime.entries.get(id).reason, /Requires SDK 1.4.0/);
});

test('invalid manifests, incompatible plugins, cycles and missing versions are isolated before import', async () => {
  const runtime = createHost();
  let loaded = 0;
  const input = [
    fixture('invalid'),
    fixture(id, { dependencies: { [dependencyId]: '^1' } }),
    fixture(dependencyId, { dependencies: { [id]: '*' } }),
    fixture('a.missing', { dependencies: { 'b.c': '^2' } }),
    fixture('b.c', { sdkVersion: '2.0.0' }),
    fixture('a.desktop', { platforms: ['desktop'] }),
    fixture('a.internal', { tier: 'internals' }),
    fixture('a.bad', { main: '../renderer.js' }),
    fixture('org.good'),
  ];
  await runtime.load(
    input.map(f => ({
      ...f,
      load: async () => {
        loaded++;
        return {};
      },
    }))
  );
  assert.equal(loaded, 1);
  assert.equal(runtime.errors.length, 3);
  assert.match(runtime.entries.get(id).reason, /cycle/);
  assert.match(runtime.entries.get('a.missing').reason, /Requires/);
});

test('catalog eligibility tracks enabled dependencies before approval and is checked again on enable', async () => {
  const saved = [];
  const runtime = createHost({
    setEnabled: async (id, enabled) => {
      saved.push([id, enabled]);
    },
  });
  let imports = 0;
  await runtime.load(
    [
      fixture(id, { dependencies: { [dependencyId]: '^1' } }),
      fixture(dependencyId),
      fixture('a.desktop', { platforms: ['desktop'] }),
      fixture('a.child', { dependencies: { 'a.desktop': '^1' } }),
      fixture('a.old', { sdkVersion: '2.0.0' }),
      fixture('a.future', { engines: { affine: '>=1' } }),
      fixture('a.missing', { dependencies: { 'a.absent': '*' } }),
    ].map(source => ({
      ...source,
      enabled: false,
      approval: 'sha256:example',
      load: async () => {
        imports++;
        return {};
      },
    }))
  );
  const issues = runtime.enableIssues();
  assert.equal(issues.has(dependencyId), false);
  assert.match(issues.get(id), /org.example.dependency/);
  assert.match(issues.get('a.desktop'), /Unsupported platform: web/);
  assert.match(issues.get('a.child'), /a.desktop.*Unsupported platform/);
  assert.match(issues.get('a.old'), /Requires SDK 2.0.0/);
  assert.match(issues.get('a.future'), /Requires AFFiNE/);
  assert.match(issues.get('a.missing'), /a.absent/);
  for (const [key, reason] of issues) {
    await assert.rejects(runtime.enable(key, true), { message: reason });
  }
  assert.deepEqual(saved, []);
  assert.equal(imports, 0);
  await runtime.enable(dependencyId, true);
  assert.equal(runtime.enableIssues().has(id), false);
  const disable = runtime.enable(dependencyId, false);
  const enable = runtime.enable(id, true);
  await disable;
  await assert.rejects(enable, /org.example.dependency/);
  assert.deepEqual(saved, [
    [dependencyId, true],
    [dependencyId, false],
  ]);
  assert.equal(imports, 1);
});

test('mobile plugins remain eligible on Android, Android-only plugins stay native', async () => {
  for (const platform of ['web', 'desktop', 'mobile', 'android']) {
    const runtime = createHost({ platform });
    await runtime.load([
      { ...fixture(id, { platforms: ['mobile'] }), enabled: false },
      { ...fixture(dependencyId, { platforms: ['android'] }), enabled: false },
    ]);
    const issues = runtime.enableIssues();
    assert.equal(issues.has(id), !['mobile', 'android'].includes(platform));
    assert.equal(issues.has(dependencyId), platform !== 'android');
  }
});

test('manifest rejects invalid, conflicting or unprivileged action placements', async () => {
  for (const editor of [
    { surfaces: ['toolbar', 'more'] },
    { surfaces: ['slash', 'slash'] },
    { surfaces: ['unknown'] },
    { surfaces: [] },
    { surfaces: ['mobile'], write: true },
  ]) {
    const runtime = createHost();
    await runtime.load([
      fixture(id, {
        contributes: {
          commands: [{ id: 'test.probe', title: 'Probe', editor }],
        },
      }),
    ]);
    assert.equal(runtime.actions.has('test.probe'), false);
    assert.ok(runtime.errors.length);
  }
});

const rivals = ['com.first.graph', 'org.second.graph'];
const rival = (pluginId, seen, contributes = {}) =>
  fixture(
    pluginId,
    {
      name: pluginId === rivals[0] ? 'First' : 'Second',
      activation: ['onStartup'],
      contributes: {
        slots: [{ id: 'graph.panel', slot: 'app.sidebar', title: 'Graph' }],
        ...contributes,
      },
    },
    {
      activate(ctx) {
        seen.push(pluginId);
        const slot = ctx.ui.slots.register('graph.panel', () => ({
          dispose() {},
        }));
        if (contributes.commands) {
          ctx.commands.register('graph.open', () => pluginId);
        }
        return slot;
      },
    }
  );

test('plugins that chose the same slot ID mount side by side in either load order', async () => {
  for (const order of [rivals, rivals.toReversed()]) {
    const runtime = createHost();
    await runtime.load(order.map(pluginId => rival(pluginId, [])));
    await runtime.start();
    const owners = () =>
      [...runtime.slots.values()].map(slot => slot.owner.manifest.id);
    assert.deepEqual(owners(), order);
    const slot = await runtime.activate(order[0]);
    slot.dispose();
    assert.deepEqual(owners(), [order[1]]);
    await runtime.enable(order[1], false);
    assert.deepEqual(owners(), []);
  }
});

test('a command ID claimed twice is a compatibility issue, never a failed start', async () => {
  const commands = [{ id: 'graph.open', title: 'Open graph' }];
  for (const order of [rivals, rivals.toReversed()]) {
    const storage = memory();
    const [winner, loser] = order;
    const names = { [rivals[0]]: 'First', [rivals[1]]: 'Second' };
    const start = async (...ids) => {
      const seen = [];
      const runtime = createHost({ storage });
      await runtime.load(
        ids.map(pluginId => ({
          ...rival(pluginId, seen, { commands }),
          enabled: storage.getItem(`off:${pluginId}`) === null,
        }))
      );
      await runtime.start();
      return { runtime, seen };
    };
    // More starts than the limit that disables a failing plugin.
    for (let i = 0; i < 4; i++) {
      const { runtime, seen } = await start(...order);
      assert.deepEqual(seen, [winner]);
      assert.equal(await runtime.execute('graph.open'), winner);
      const { status, reason, failures } = runtime.entries.get(loser);
      assert.equal(status, 'disabled');
      assert.equal(failures, 0);
      assert(reason.includes(winner), reason);
      assert(reason.includes(names[winner]) && reason.includes('graph.open'));
      assert.equal(runtime.entries.get(winner).reason, undefined);
    }
    // Disabling the other plugin frees the ID at once, and removing it
    // brings this one back at the next start.
    const { runtime } = await start(...order);
    assert.match(runtime.enableIssues().get(loser), /graph\.open/);
    await assert.rejects(runtime.enable(loser, true), /graph\.open/);
    await runtime.enable(winner, false);
    assert.equal(runtime.enableIssues().has(loser), false);
    await runtime.enable(loser, true);
    assert.equal(await runtime.execute('graph.open'), loser);
    assert.match(runtime.enableIssues().get(winner), /graph\.open/);
    const { seen } = await start(loser);
    assert.deepEqual(seen, [loser]);
  }
});

test('an update cannot claim a command that an enabled plugin provides', async () => {
  const commands = [{ id: 'graph.open', title: 'Open graph' }];
  const [first, second] = rivals;
  const runtime = createHost();
  const old = rival(second, []);
  const next = rival(second, [], { commands });
  const { manifest } = await loadModule('../src/manifest.ts');
  let applied = false;
  await runtime.load([
    rival(first, [], { commands }),
    {
      ...old,
      alternate: {
        action: 'Update',
        manifest: manifest.parse(next.manifest),
        approval: 'sha256:next',
        apply: async validate => {
          validate();
          applied = true;
        },
      },
    },
  ]);
  await assert.rejects(runtime.changeRevision(second), /First.*graph\.open/);
  assert.equal(applied, false);
  await runtime.enable(first, false);
  await runtime.changeRevision(second);
  assert.equal(applied, true);
});

test('a command that AFFiNE already uses does not count as a failed start', async () => {
  const storage = memory();
  // The host recognises only the error class from its own bundle.
  const PluginError = await createHost()
    .execute('missing')
    .catch(error => error.constructor);
  for (let i = 0; i < 4; i++) {
    const runtime = createHost({
      storage,
      palette: command => {
        throw new PluginError('conflict', `Command collision: ${command.id}`);
      },
    });
    await runtime.load([
      rival(rivals[0], [], { commands: [{ id: 'graph.open', title: 'Open' }] }),
    ]);
    const entry = runtime.entries.get(rivals[0]);
    assert.equal(entry.status, 'failed');
    assert.match(entry.reason, /collision/);
    assert.equal(entry.failures, 0);
  }
});

test('plugins cannot share an inline attribute, but views and tools stay separate', async () => {
  const { findConflict, manifest } = await loadModule('../src/manifest.ts');
  const make = (pluginId, contributes) =>
    manifest.parse(fixture(pluginId, { contributes }).manifest);
  const separate = {
    views: [{ id: 'graph.main', title: 'Graph' }],
    slots: [{ id: 'graph.panel', slot: 'settings', title: 'Graph' }],
    aiTools: [{ id: 'graph.find', description: 'Find', kind: 'read' }],
  };
  const [first, second] = rivals.map(key => make(key, separate));
  assert.equal(findConflict(first, [first, second]), undefined);
  const inline = rivals.map(key =>
    make(key, { inlineAttributes: ['graphRef'] })
  );
  assert.match(findConflict(inline[0], inline), /org\.second\.graph.*graphRef/);
});

test('a structured changelog reads newest first and can start after the approved version', async () => {
  const { changelogText } = await loadModule('../src/changelog.ts');
  const changelog = [
    { version: '1.2.0', notes: 'Old.' },
    { version: '1.10.0', date: '2026-01-02', notes: 'New.', breaking: true },
    { version: '1.3.0', notes: 'Middle.' },
  ];
  assert.equal(
    changelogText({ changelog }, '1.2.0'),
    '1.10.0 (2026-01-02): Breaking. New.\n1.3.0: Middle.'
  );
  assert.match(changelogText({ changelog }), /1\.2\.0: Old\.$/);
  assert.equal(changelogText({ changelog }, '2.0.0'), '');
  assert.equal(changelogText({ changelog: 'Text.' }, '2.0.0'), 'Text.');
  assert.equal(changelogText({}), '');
});

test('each rendered slot mounts only its own registrations, for every plugin', async () => {
  const window = new Window();
  const globals = { window, document: window.document };
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const runtime = createHost();
  const ids = [...rivals, 'org.third.notes'];
  await runtime.load(
    ids.map(pluginId => {
      const last = pluginId.split('.').at(-1);
      return fixture(
        pluginId,
        {
          activation: ['onStartup'],
          contributes: {
            slots: ['app.sidebar', 'doc.sidebar'].map((slot, index) => ({
              id: `${last}.${index}`,
              slot,
              title: slot,
            })),
          },
        },
        {
          activate(ctx) {
            for (const index of [0, 1]) {
              ctx.ui.slots.register(`${last}.${index}`, (el, props) => {
                el.textContent = `${pluginId}:${index}:${props.docId ?? ''}`;
                return { dispose() {} };
              });
            }
          },
        }
      );
    })
  );
  await runtime.start();
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
  };
  Object.assign(globalThis, globals);
  try {
    const { createRoot } = await import('react-dom/client');
    const React = await import('react');
    const { PluginSlot } = await loadModule(
      '../src/slots.tsx',
      { ...globals, React },
      {
        react: React,
        './runtime': {
          host: runtime,
          usePluginRevision: () => runtime.revision,
        },
      }
    );
    const { act, createElement } = React;
    const el = window.document.createElement('div');
    const root = createRoot(el);
    const render = async props => {
      await act(async () => root.render(createElement(PluginSlot, props)));
      return [...el.children].map(child => child.textContent);
    };
    assert.deepEqual(
      await render({ id: 'doc.sidebar', docId: 'note' }),
      ids.map(pluginId => `${pluginId}:1:note`)
    );
    assert.deepEqual(await render({ id: 'app.sidebar', owner: ids[1] }), [
      `${ids[1]}:0:`,
    ]);
    await runtime.enable(ids[0], false);
    assert.deepEqual(
      await render({ id: 'app.sidebar' }),
      ids.slice(1).map(pluginId => `${pluginId}:0:`)
    );
    await act(async () => root.unmount());
  } finally {
    Object.assign(globalThis, previous);
    window.close();
  }
});
