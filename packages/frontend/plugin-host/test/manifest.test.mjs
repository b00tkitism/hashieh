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
import { product } from './product.mjs';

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
  assert.match(issues.get('a.future'), new RegExp(`Requires ${product}`));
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

const graphCommand = {
  commands: [{ id: 'graph.open', title: 'Open graph' }],
};

test('a plugin that cannot load leaves its IDs to the next one that claims them', async () => {
  for (const order of [rivals, rivals.toReversed()]) {
    const [owner, other] = order;
    const child = 'org.example.child';
    const storage = memory();
    const start = async (broken, awaitingFiles) => {
      const runtime = createHost({ storage });
      await runtime.load([
        {
          ...rival(owner, [], graphCommand),
          awaitingFiles: () => awaitingFiles,
          ...(broken && {
            load: async () => {
              throw new Error('Offline');
            },
          }),
        },
        fixture(child, { dependencies: { [other]: '^1' } }),
        rival(other, [], graphCommand),
      ]);
      await runtime.start();
      const status = id => runtime.entries.get(id).status;
      return { runtime, status };
    };
    // A missing download is never counted, so this can repeat for ever.
    for (let i = 0; i < 5; i++) {
      const { runtime, status } = await start(true, true);
      assert.equal(status(owner), 'failed');
      assert.equal(status(other), 'active');
      assert.equal(status(child), 'configured');
      for (const id of [other, child]) {
        assert.equal(runtime.entries.get(id).reason, undefined);
      }
      assert.equal(await runtime.execute('graph.open'), other);
      // The running plugin can still be changed, and the other one names it.
      const issues = runtime.enableIssues();
      assert.equal(issues.has(other), false);
      assert(issues.get(owner).includes(other));
    }
    const { runtime, status } = await start(false);
    assert.equal(status(other), 'disabled');
    assert.equal(await runtime.execute('graph.open'), owner);
    assert.match(runtime.entries.get(child).reason, /graph\.open/);
  }
});

test('a plugin that takes over does not displace one that is already running', async () => {
  const ids = ['com.first.graph', 'org.second.graph', 'net.third.graph'];
  const contributes = [['a'], ['a', 'b'], ['b']].map(names => ({
    commands: names.map(name => ({ id: `graph.${name}`, title: name })),
  }));
  const runtime = createHost();
  await runtime.load(
    ids.map((pluginId, index) => ({
      ...fixture(pluginId, { contributes: contributes[index] }),
      ...(index === 0 && {
        load: async () => {
          throw new Error('Broken');
        },
      }),
    }))
  );
  const [first, second, third] = ids.map(key => runtime.entries.get(key));
  assert.equal(first.status, 'failed');
  assert.equal(second.status, 'disabled');
  assert.match(second.reason, /net\.third\.graph.*graph\.b/);
  assert.equal(third.status, 'configured');
});

/** Renders the plugin rows of the settings and presses their buttons. */
async function showRows(t, runtime) {
  const window = new Window();
  const globals = {
    window,
    document: window.document,
    confirm: () => true,
    location: { reload() {} },
  };
  const previous = { window: globalThis.window, document: globalThis.document };
  Object.assign(globalThis, {
    IS_REACT_ACT_ENVIRONMENT: true,
    window,
    document: window.document,
  });
  let root;
  t.after(async () => {
    try {
      await React.act(async () => root?.unmount());
    } finally {
      Object.assign(globalThis, previous);
      window.close();
    }
  });
  const { createRoot } = await import('react-dom/client');
  const React = await import('react');
  const labels = new Proxy(
    {},
    { get: (_, key) => () => String(key).split('.').at(-1) }
  );
  const { PluginRow } = await loadModule(
    '../src/plugin-row.tsx',
    { ...globals, React },
    {
      react: React,
      '@affine/i18n': { useI18n: () => labels, I18n: labels },
      './runtime': { host: runtime, usePluginRevision: () => 0 },
    }
  );
  const { act, createElement } = React;
  const el = window.document.createElement('div');
  window.document.body.append(el);
  root = createRoot(el);
  let operation;
  const row = async pluginId => {
    const issues = runtime.enableIssues();
    await act(async () =>
      root.render(
        [...runtime.entries.values()].map(entry =>
          createElement(PluginRow, {
            key: entry.manifest.id,
            entry,
            blocked: issues.get(entry.manifest.id),
            runtime,
            busy: false,
            open: false,
            toggle() {},
            perform(run) {
              operation = run();
            },
          })
        )
      )
    );
    return el.querySelector(`[data-plugin="${pluginId}"]`);
  };
  const press = async (pluginId, label) => {
    // Names of actions on a plugin include the plugin.
    const button = [...(await row(pluginId)).querySelectorAll('button')].find(
      item =>
        (item.title || item.getAttribute('aria-label') || item.textContent)
          .split(/:? /)
          .at(0) === label
    );
    assert(button, `${pluginId} has no ${label} button`);
    if (button.disabled) {
      return false;
    }
    await act(async () => button.click());
    // Approving a plugin asks in a dialog of the host.
    window.document.querySelector('dialog .ext-accept')?.click();
    await operation;
    return true;
  };
  return { row, press };
}

test('the settings let a user disable a failed plugin and then install its rival', async t => {
  const [first, second] = rivals;
  const saved = [];
  const runtime = createHost({
    setEnabled: async (...change) => {
      saved.push(change.slice(0, 2));
    },
  });
  await runtime.load([
    {
      ...rival(first, [], graphCommand),
      load: async () => ({
        activate() {
          throw new Error('Broken');
        },
      }),
    },
    {
      ...rival(second, [], graphCommand),
      installed: false,
      enabled: false,
    },
  ]);
  await runtime.start();
  assert.equal(runtime.entries.get(first).status, 'failed');
  const { press } = await showRows(t, runtime);
  assert.equal(await press(second, 'install'), false);
  assert.equal(await press(first, 'leave-off'), true);
  assert.deepEqual(saved, [[first, false]]);
  const { status, reason } = runtime.entries.get(first);
  assert.deepEqual(
    { status, reason },
    { status: 'disabled', reason: undefined }
  );
  assert.equal(await press(second, 'install'), true);
  assert.equal(await runtime.execute('graph.open'), second);
});

test('settling a conflict in the settings removes the request to settle it', async t => {
  const [first, second] = rivals;
  const runtime = createHost();
  await runtime.load(rivals.map(pluginId => rival(pluginId, [], graphCommand)));
  await runtime.start();
  const { row, press } = await showRows(t, runtime);
  assert.match((await row(second)).textContent, /Disable First/);
  assert.equal(await press(first, 'Disable'), true);
  const settled = await row(second);
  assert.doesNotMatch(settled.textContent, /Disable First/);
  assert.equal(settled.querySelector('[role="alert"]'), null);
  assert.equal(await press(second, 'Enable'), true);
  assert.equal(await runtime.execute('graph.open'), second);
});

test('why a plugin was kept out follows every later change', async () => {
  const [first, second] = rivals;
  const child = 'org.example.child';
  const start = async () => {
    const storage = memory();
    const runtime = createHost({
      storage,
      setEnabled: async (key, enabled, { approval }) =>
        storage.setItem(
          `enabled:${key}`,
          enabled ? approval : `disabled:${approval}`
        ),
    });
    const sources = [
      rival(first, [], graphCommand),
      rival(second, [], graphCommand),
      fixture(child, { dependencies: { [second]: '^1' } }),
    ];
    for (const source of sources) {
      source.savedApproval = source.approval;
      storage.setItem(`enabled:${source.manifest.id}`, source.approval);
    }
    await runtime.load(sources);
    await runtime.start();
    const reason = key => runtime.entries.get(key).reason;
    assert.match(reason(second), /Disable First/);
    assert.match(reason(child), /Disable First/);
    return { runtime, reason };
  };
  const settle = {
    disabled: runtime => runtime.enable(first, false),
    removed: runtime => runtime.removeCatalogPlugin(first),
    'disabled in another window': runtime => {
      const { approval } = runtime.entries.get(first).source;
      runtime.storage.setItem(`enabled:${first}`, `disabled:${approval}`);
      runtime.reconcile();
    },
  };
  for (const [name, change] of Object.entries(settle)) {
    const { runtime, reason } = await start();
    await change(runtime);
    assert.equal(reason(second), undefined, name);
    // It needs the second one, and nothing else any more.
    assert.match(reason(child), /^Enable Second/, name);
  }

  const { runtime, reason } = await start();
  // Unrelated changes keep the explanation, and a choice of the user has none.
  await runtime.enable(child, false);
  assert.equal(reason(child), undefined);
  assert.match(reason(second), /Disable First/);
  await runtime.enable(first, false);
  await runtime.enable(second, true);
  assert.equal(reason(second), undefined);
  assert.equal(reason(child), undefined);
});

/**
 * The base does not load, so the second plugin takes over the command of the
 * first. The base works again when the user enables it.
 */
async function startWithoutBase(others, options) {
  const base = 'org.base';
  let offline = true;
  const runtime = createHost(options);
  await runtime.load([
    {
      ...fixture(base, { name: 'Base' }),
      load: async () => {
        if (offline) {
          throw new Error('Offline');
        }
        return {};
      },
    },
    ...others,
  ]);
  await runtime.start();
  offline = false;
  assert.equal(runtime.entries.get(base).status, 'failed');
  return { runtime, base, entry: key => runtime.entries.get(key) };
}

const needs = (source, ...ids) => {
  source.manifest.dependencies = Object.fromEntries(
    ids.map(key => [key, '^1'])
  );
  return source;
};

test('a plugin whose dependency works again names the rival that took over', async t => {
  const [first, second] = rivals;
  const { runtime, base, entry } = await startWithoutBase([
    needs(rival(first, [], graphCommand), 'org.base'),
    needs(fixture('org.example.child'), first),
    rival(second, [], graphCommand),
  ]);
  const { row, press } = await showRows(t, runtime);
  assert.equal(entry(first).status, 'blocked');
  assert.equal(entry(second).status, 'active');

  assert.equal(await press(base, 'Enable'), true);
  assert.equal(entry(base).status, 'configured');
  const waiting = '.ext-note, [role="alert"]';
  assert.match(
    (await row(first)).querySelector(waiting).textContent,
    /^Disable Second .*graph\.open/
  );
  // It waited for the first one, which does not start in this session.
  assert.match(
    (await row('org.example.child')).querySelector(waiting).textContent,
    /Disable Second .*graph\.open/
  );

  assert.equal(await press(second, 'Disable'), true);
  assert.equal((await row(first)).querySelector(waiting), null);
  assert.equal(await press(first, 'Enable'), true);
  assert.equal(await runtime.execute('graph.open'), first);
  assert.equal(await press('org.example.child', 'Enable'), true);
  assert.equal(entry('org.example.child').status, 'configured');
});

test('a plugin that waits for several others names one that does not run', async () => {
  const other = 'org.other';
  const child = 'org.example.child';
  const nested = 'org.example.nested';
  let broken = true;
  const { runtime, base, entry } = await startWithoutBase([
    {
      ...fixture(other),
      load: async () => {
        if (broken) {
          throw new Error('Offline');
        }
        return {};
      },
    },
    needs(fixture(child), 'org.base', other),
    needs(fixture(nested), child),
  ]);
  await runtime.enable(base, true);
  for (const key of [child, nested]) {
    assert.equal(entry(key).status, 'blocked');
    assert.match(entry(key).reason, /org\.other/);
  }
  broken = false;
  await runtime.enable(other, true);
  for (const key of [child, nested]) {
    assert.equal(entry(key).status, 'configured');
    assert.equal(entry(key).reason, undefined);
  }
});

test('a plugin that also lacks an unknown dependency says so once the known one runs', async () => {
  const child = 'org.example.child';
  const { runtime, base, entry } = await startWithoutBase([
    needs(fixture(child), 'org.base', 'org.missing'),
  ]);
  assert.match(entry(child).reason, /org\.base/);
  await runtime.enable(base, true);
  assert.match(entry(child).reason, /org\.missing/);
});

test('one of two rivals that waited for the same dependency starts with it', async () => {
  const [first, second] = rivals;
  const child = 'org.example.child';
  const { runtime, base, entry } = await startWithoutBase([
    needs(rival(first, [], graphCommand), 'org.base'),
    needs(rival(second, [], graphCommand), 'org.base'),
    needs(fixture(child), first),
  ]);
  for (const key of [first, second, child]) {
    assert.match(entry(key).reason, /org\.base/);
  }
  await runtime.enable(base, true);
  assert.equal(await runtime.execute('graph.open'), first);
  assert.equal(entry(child).status, 'configured');
  assert.match(entry(second).reason, /^Disable First/);
});

test('without plugins, a dependent stops waiting once its dependency is on', async () => {
  const storage = memory();
  const runtime = createHost({
    storage,
    managementOnly: true,
    setEnabled: async (key, enabled, { approval }) =>
      storage.setItem(
        `enabled:${key}`,
        enabled ? approval : `disabled:${approval}`
      ),
  });
  const sources = [fixture(dependencyId), needs(fixture(id), dependencyId)].map(
    source => ({ ...source, savedApproval: source.approval })
  );
  for (const { manifest, approval } of sources) {
    storage.setItem(`enabled:${manifest.id}`, approval);
  }
  await runtime.load(sources);
  storage.setItem(`enabled:${dependencyId}`, `disabled:${sources[0].approval}`);
  runtime.reconcile();
  const entry = runtime.entries.get(id);
  assert.equal(entry.status, 'blocked');
  await runtime.enable(dependencyId, true);
  assert.equal(entry.reason, undefined);
  assert.equal(runtime.isOn(entry), true);
});

test('settling a conflict keeps the message about a failed download', async () => {
  const [first, second] = rivals;
  const runtime = createHost();
  await runtime.load([
    rival(first, [], graphCommand),
    {
      ...rival(second, [], graphCommand),
      verifyFiles: async () => {
        throw new Error('Integrity mismatch');
      },
    },
    fixture(id),
  ]);
  await runtime.start();
  await runtime.enable(first, false);
  await runtime.enable(second, true);
  const { reason } = runtime.entries.get(second);
  assert.match(reason, /Integrity mismatch/);
  await runtime.enable(id, false);
  assert.equal(runtime.entries.get(second).reason, reason);
});

test('the update prompt names servers and optional capabilities', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const { changes } = await loadModule('../src/permissions.ts');
  const make = fields =>
    manifest.parse(fixture(id, { capabilities: ['net'], ...fields }).manifest);
  const next = make({
    hosts: ['api.example.org'],
    optionalCapabilities: ['ai.generate'],
  });
  assert.deepEqual(changes(make({}), next), [
    '+ ai.generate (optional)',
    '+ Server api.example.org',
  ]);
  assert.deepEqual(changes(next, make({})), [
    '− ai.generate (optional)',
    '− Server api.example.org',
  ]);
});

test('plugins cannot share an inline attribute, but views and tools stay separate', async () => {
  const { findConflict, manifest } = await loadModule('../src/manifest.ts');
  const make = (pluginId, contributes) =>
    manifest.parse(
      fixture(pluginId, { contributes, capabilities: ['ai.tools'] }).manifest
    );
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
      { ...globals, React, BUILD_CONFIG: { enablePlugins: true } },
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
