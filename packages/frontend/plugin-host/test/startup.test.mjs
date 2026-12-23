import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { createDevice } from './device-fixture.mjs';
import { createHost, fixture, memory } from './host-fixture.mjs';

const name = index => `org.example.p${index}`;
const command = index => ({
  contributes: { commands: [{ id: `p${index}.run`, title: 'Run' }] },
});

/**
 * A source that records what the host asks of it. `gate` holds back its files,
 * as a slow disk or server would.
 */
function source(log, id, manifest = {}, plugin = {}, { gate, ...more } = {}) {
  return {
    ...fixture(id, manifest),
    async preload(signal) {
      log.push(`read ${id}`);
      await gate?.(signal);
      log.push(`got ${id}`);
    },
    async load() {
      log.push(`import ${id}`);
      return plugin;
    },
    ...more,
  };
}

const commandPlugin = (ran, id, index) => ({
  activate(ctx) {
    ctx.commands.register(`p${index}.run`, () => ran.push(id));
  },
});

async function start(storage, sources, options = {}) {
  const runtime = createHost({ storage, ...options });
  await runtime.load(sources);
  await runtime.start();
  return runtime;
}

test('files of all plugins are read at once and code runs in dependency order', async () => {
  const log = [];
  const gates = Array.from({ length: 7 }, () => Promise.withResolvers());
  // Every plugin needs the next one, so the last has to run first.
  const sources = gates.map((gate, index) =>
    source(
      log,
      name(index),
      index < 6 ? { dependencies: { [name(index + 1)]: '^1' } } : {},
      {},
      { gate: () => gate.promise }
    )
  );
  const runtime = createHost();
  const loaded = runtime.load(sources);
  await delay(20);
  assert.equal(log.filter(line => line.startsWith('read ')).length, 7);
  assert.equal(log.filter(line => line.startsWith('import ')).length, 0);
  // The first plugin that needs no other arrives last.
  gates.forEach(gate => gate.resolve());
  await loaded;
  assert.deepEqual(
    log.filter(line => line.startsWith('import ')),
    [6, 5, 4, 3, 2, 1, 0].map(index => `import ${name(index)}`)
  );
});

test('a plugin that only has commands is not read or imported until one runs', async () => {
  const storage = memory();
  const ran = [];
  const log = [];
  const sources = () => [
    source(log, name(0), command(0), commandPlugin(ran, name(0), 0)),
  ];
  // The first start on this device learns what the plugin exports.
  await start(storage, sources());
  assert.deepEqual(log, [
    `read ${name(0)}`,
    `got ${name(0)}`,
    `import ${name(0)}`,
  ]);
  log.length = 0;
  const runtime = await start(storage, sources());
  assert.deepEqual(log, []);
  const entry = runtime.entries.get(name(0));
  assert.equal(entry.status, 'configured');
  assert.equal(entry.plugin, undefined);
  await Promise.all([
    runtime.execute('p0.run'),
    runtime.execute('p0.run'),
    runtime.activate(name(0)),
  ]);
  assert.deepEqual(log, [
    `read ${name(0)}`,
    `got ${name(0)}`,
    `import ${name(0)}`,
  ]);
  assert.deepEqual(ran, [name(0), name(0)]);
  assert.equal(entry.status, 'active');
});

test('setup before the app, another revision and no trigger all load as before', async () => {
  const cases = {
    'a configure export': { plugin: { configure() {} } },
    'a settings migration': { plugin: { migrateSettings: values => values } },
    'no way to activate it': { manifest: {} },
    'another revision': { approval: 'sha256:next' },
  };
  for (const [label, { manifest, plugin, approval }] of Object.entries(cases)) {
    const storage = memory();
    const log = [];
    const sources = revision => [
      source(log, name(0), manifest ?? command(0), plugin, {
        approval: revision ?? 'sha256:fixture',
      }),
    ];
    await start(storage, sources());
    log.length = 0;
    await start(storage, sources(approval));
    assert(log.includes(`import ${name(0)}`), label);
  }
});

test('a dependent activates a provider whose code was left for later', async () => {
  const storage = memory();
  const log = [];
  const sources = () => [
    source(log, name(0), { activation: ['onStartup'] }, { activate() {} }),
    source(
      log,
      name(1),
      { ...command(1), dependencies: { [name(0)]: '^1' } },
      {
        configure() {},
        activate(ctx) {
          ctx.commands.register('p1.run', () => {});
        },
      }
    ),
  ];
  await start(storage, sources());
  log.length = 0;
  const runtime = createHost({ storage });
  await runtime.load(sources());
  // Only the dependent sets something up before the app.
  assert.deepEqual(
    log.filter(line => line.startsWith('import ')),
    [`import ${name(1)}`]
  );
  await runtime.start();
  await runtime.execute('p1.run');
  assert.equal(runtime.entries.get(name(0)).status, 'active');
});

test('plugins that are not ready in time wait for a reload, without a strike', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  const storage = memory();
  const log = [];
  let signal;
  const gate = Promise.withResolvers();
  const runtime = createHost({ storage, bootTimeout: 100 });
  const slow = source(
    log,
    name(0),
    {},
    {},
    {
      gate(value) {
        signal = value;
        return gate.promise;
      },
    }
  );
  const started = performance.now();
  await runtime.load([
    slow,
    source(log, name(1), { dependencies: { [name(0)]: '^1' } }),
    source(log, name(2), { activation: ['onStartup'] }),
  ]);
  assert(performance.now() - started < 5000);
  await runtime.start();
  const entry = key => runtime.entries.get(name(key));
  assert.deepEqual(
    [0, 1, 2].map(key => entry(key).status),
    ['pending reload', 'pending reload', 'active']
  );
  assert.match(entry(0).reason, new RegExp(name(0)));
  assert(
    warnings.mock.calls.some(({ arguments: [text] }) =>
      String(text).includes(name(1))
    ),
    'the user is told which plugins are missing'
  );
  // The download goes on, so that the next start has the files.
  assert.equal(signal.aborted, false);
  gate.resolve();
  await delay(10);
  assert(log.includes(`got ${name(0)}`));
  assert(!log.includes(`import ${name(0)}`));
  assert.equal(entry(0).failures, 0);
  assert.equal(storage.getItem(`plugin:${name(0)}:failures`), null);
});

test('the budget covers what the catalog used, but leaves the files a moment', async () => {
  const log = [];
  const runtime = createHost({ bootTimeout: 500 });
  await runtime.load(
    [source(log, name(0), {}, {}, { gate: () => delay(20) })],
    [],
    performance.now() - 60_000
  );
  assert.equal(runtime.entries.get(name(0)).status, 'configured');
});

test('a file that cannot be read on demand leaves the plugin ready to try again', async () => {
  const storage = memory();
  const ran = [];
  let offline = false;
  let waiting = false;
  const sources = () => [
    source([], name(0), command(0), commandPlugin(ran, name(0), 0), {
      awaitingFiles: () => waiting,
      async gate() {
        waiting = offline;
        if (offline) {
          throw new Error('Failed to fetch');
        }
      },
    }),
  ];
  await start(storage, sources());
  const runtime = await start(storage, sources());
  offline = true;
  await assert.rejects(runtime.execute('p0.run'), /Failed to fetch/);
  const entry = runtime.entries.get(name(0));
  assert.equal(entry.status, 'configured');
  assert.equal(entry.failures, 0);
  offline = false;
  await runtime.execute('p0.run');
  assert.deepEqual(ran, [name(0)]);
});

test('a disabled plugin whose code never loaded needs no reload', async () => {
  const storage = memory();
  const log = [];
  const sources = () => [source(log, name(0), command(0))];
  await start(storage, sources());
  const runtime = await start(storage, sources(), {
    setEnabled: async () => {},
  });
  await runtime.enable(name(0), false);
  assert.equal(runtime.entries.get(name(0)).status, 'disabled');
  await assert.rejects(runtime.execute('p0.run'), { code: 'not_found' });
});

test('a plugin that hangs in one phase delays no plugin of another', async () => {
  const hang = Promise.withResolvers();
  const active = [];
  const plugin = (id, wait) => ({
    async activate() {
      await wait;
      active.push(id);
    },
  });
  const runtime = createHost({ timeout: 20_000 });
  await runtime.load([
    source([], name(0), { activation: ['onStartup'] }, plugin(0, hang.promise)),
    source([], name(1), { activation: ['onDoc'] }, plugin(1)),
    source([], name(2), { activation: ['onWorkspace'] }, plugin(2)),
    source(
      [],
      name(3),
      { activation: ['onDoc'], dependencies: { [name(0)]: '^1' } },
      plugin(3)
    ),
  ]);
  // A note is open already.
  runtime.binding.activeDocId = 'doc';
  Object.defineProperty(runtime.binding, 'current', {
    get: () => ({ id: 'workspace', activeDocId: 'doc' }),
  });
  let started = false;
  const start = runtime.start().then(() => (started = true));
  await delay(50);
  assert.deepEqual(active.sort(), [1, 2], 'its dependent waits for it');
  assert.equal(started, false, 'start() still says when all are done');
  hang.resolve();
  await start;
  assert.deepEqual(active, [1, 2, 0, 3]);
});

test('a catalog that never answers costs one bounded wait before the saved one', async t => {
  t.mock.method(console, 'warn', () => {});
  const root = 'https://plugins.example.test/';
  const device = createDevice(root);
  device.publish(name(0), '1.0.0');
  device.approve(name(0), '1.0.0');
  await device.start();
  device.respond = (url, { signal }) =>
    url.endsWith('index.json')
      ? new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        )
      : null;
  const started = performance.now();
  const { host, errors } = await device.start();
  // It ends at all, long before a fetch without a limit would.
  assert(performance.now() - started < 30_000);
  assert.equal(host.entries.get(name(0)).status, 'configured');
  assert.match(errors[0], /Using the saved plugin catalog/);
});

test('a dependent is not failed when the code of its provider cannot be read', async () => {
  const storage = memory();
  let offline = false;
  let waiting = false;
  const sources = () => [
    source([], name(0), command(0), commandPlugin([], name(0), 0), {
      awaitingFiles: () => waiting,
      async gate() {
        waiting = offline;
        if (offline) {
          throw new Error('Failed to fetch');
        }
      },
    }),
    source(
      [],
      name(1),
      { ...command(1), dependencies: { [name(0)]: '^1' } },
      commandPlugin([], name(1), 1)
    ),
  ];
  await start(storage, sources());
  const runtime = await start(storage, sources());
  offline = true;
  await assert.rejects(runtime.activate(name(1)), /Failed to fetch/);
  const statuses = () =>
    [0, 1].map(index => runtime.entries.get(name(index)).status);
  assert.deepEqual(statuses(), ['configured', 'configured']);
  offline = false;
  await runtime.activate(name(1));
  assert.deepEqual(statuses(), ['active', 'active']);
});

test('code that was left for later and cannot be read is shown and tried again', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const root = 'https://plugins.example.test/';
  const id = 'org.example.silent';
  for (const activation of [['onStartup'], ['onWorkspace'], []]) {
    const label = activation[0] ?? 'a view';
    warnings.mock.resetCalls();
    const device = createDevice(
      root,
      {},
      { retryDelays: Array.from({ length: 500 }, () => 20) }
    );
    device.release(id, '1.0.0', {
      activation,
      contributes: { views: [{ id: 'silent.main', title: 'Main' }] },
    });
    const installing = await device.start();
    await installing.host.enable(id, true);
    await device.start();
    await device.forget(key => key.includes('renderer.js'));
    device.respond = url =>
      url.includes('renderer.js') ? new Response(null, { status: 503 }) : null;
    const { host } = await device.start();
    await host.fire(`onView:${id}/silent.main`);
    const entry = host.entries.get(id);
    const view = () => host.views.find(id, 'silent.main');
    // Ready to start, but it says why it does not run.
    assert.equal(entry.status, 'configured', label);
    assert.equal(entry.failures, 0, label);
    assert.match(entry.reason ?? '', /HTTP 503/, label);
    assert.equal(view().problem, 'failed', label);
    assert.match(view().reason, /HTTP 503/, label);
    assert.equal(typeof view().retry, 'function', label);
    assert.deepEqual(
      entry.problems.records.map(record => record.phase),
      ['load'],
      label
    );
    await delay(100);
    await host.fire(`onView:${id}/silent.main`);
    assert.equal(
      warnings.mock.calls.filter(({ arguments: [text] }) =>
        String(text).startsWith(`${id}: `)
      ).length,
      1,
      `${label}: said once, however often it is tried`
    );
    // No event comes again, but the host does.
    device.respond = null;
    for (let tries = 0; tries < 100 && entry.status !== 'active'; tries++) {
      await delay(20);
    }
    assert.equal(entry.status, 'active', label);
    assert.equal(entry.reason, undefined, label);
    assert.notEqual(view().problem, 'failed', label);
  }
});

test('a connection that comes back or the user starts what could not be read', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const listeners = [];
  const before = globalThis.addEventListener;
  globalThis.addEventListener = (type, listener) => {
    if (type === 'online') {
      listeners.push(listener);
    }
  };
  t.after(() => {
    globalThis.addEventListener = before;
  });
  const storage = memory();
  let offline = false;
  let waiting = false;
  const gate = async () => {
    waiting = offline;
    if (offline) {
      throw new Error('Failed to fetch');
    }
  };
  const view = index => ({
    contributes: { views: [{ id: `p${index}.main`, title: 'Main' }] },
  });
  const sources = () =>
    [0, 1].map(index =>
      source(
        [],
        name(index),
        view(index),
        {},
        {
          gate,
          awaitingFiles: () => waiting,
        }
      )
    );
  await start(storage, sources());
  offline = true;
  const runtime = await start(storage, sources(), { retryDelays: [] });
  const entry = index => runtime.entries.get(name(index));
  await runtime.fire(`onView:${name(0)}/p0.main`);
  await runtime.fire(`onView:${name(1)}/p1.main`);
  offline = false;
  await runtime.views.find(name(0), 'p0.main').retry();
  assert.equal(entry(0).status, 'active');
  assert.equal(entry(1).status, 'configured');
  listeners.forEach(listener => listener());
  await delay(20);
  assert.equal(entry(1).status, 'active');
  assert.equal(entry(1).reason, undefined);
});

test('a dependent says why it waits for a provider that cannot be read', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const storage = memory();
  const runs = new Map();
  let offline = false;
  let waiting = false;
  const sources = () => [
    source([], name(0), command(0), commandPlugin([], name(0), 0), {
      awaitingFiles: () => waiting,
      async gate() {
        waiting = offline;
        if (offline) {
          throw new Error('Failed to fetch');
        }
      },
    }),
    source(
      [],
      name(1),
      { activation: ['onStartup'], dependencies: { [name(0)]: '^1' } },
      { activate() {} }
    ),
    source([], name(2), command(2), commandPlugin([], name(2), 2), {
      awaitingFiles: () => waiting,
      async gate() {
        waiting = offline;
        if (offline) {
          throw new Error('Failed to fetch');
        }
      },
    }),
  ];
  const options = {
    retryDelays: Array.from({ length: 500 }, () => 20),
    palette: ({ id }, run) => {
      runs.set(id, run);
      return () => {};
    },
  };
  await start(storage, sources(), options);
  offline = true;
  const runtime = await start(storage, sources(), options);
  const entry = index => runtime.entries.get(name(index));
  const said = index =>
    warnings.mock.calls.filter(({ arguments: [text] }) =>
      String(text).startsWith(`${name(index)}: `)
    ).length;
  assert.match(entry(1).reason ?? '', /Failed to fetch/);
  assert.equal(said(0), 1, 'the plugin whose files are missing is named');
  // Each run of a command answers, the first one not twice.
  await runs.get('p2.run')();
  assert.equal(said(2), 1);
  await runs.get('p2.run')();
  assert.equal(said(2), 2);
  offline = false;
  await delay(100);
  assert.deepEqual(
    [0, 1, 2].map(index => entry(index).status),
    ['active', 'active', 'active']
  );
});

test('imports that never settle share the budget instead of adding up', async t => {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const hang = () => new Promise(() => {});
  let late;
  let configured = 0;
  const runtime = createHost({ bootTimeout: 100, timeout: 2000 });
  const storage = runtime.options.storage;
  const started = performance.now();
  await runtime.load([
    source([], name(0), {}, {}, { load: hang }),
    source([], name(1), {}, {}, { load: hang }),
    source([], name(2), {}, {}, { load: hang }),
    source([], name(3), { activation: ['onStartup'] }, { activate() {} }),
    source([], name(4), { dependencies: { [name(0)]: '^1' } }),
    source(
      [],
      name(5),
      command(5),
      {},
      { load: () => (late = delay(300, {})) }
    ),
    source(
      [],
      name(6),
      {},
      {},
      {
        load: () => delay(300, { configure: () => configured++ }),
      }
    ),
  ]);
  assert(performance.now() - started < 1900, 'one budget, not one limit each');
  await runtime.start();
  const entry = index => runtime.entries.get(name(index));
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(index => entry(index).status),
    [
      'pending reload',
      'pending reload',
      'pending reload',
      'active',
      'pending reload',
      'pending reload',
      'pending reload',
    ]
  );
  assert.equal(entry(0).failures, 0);
  const strikes = index => storage.getItem(`plugin:${name(index)}:failures`);
  await late;
  await delay(20);
  // What arrives late is not set up any more, but the next start knows it.
  assert.equal(configured, 0);
  assert.equal(strikes(5), null);
  assert.equal(storage.getItem(`lazy:${name(5)}`), 'sha256:fixture');
  // One that never arrives has used its own time, so it still counts.
  await delay(2200);
  assert.deepEqual(
    [0, 1, 2, 4].map(index => entry(index).status),
    ['failed', 'failed', 'failed', 'blocked']
  );
  assert.equal(strikes(0), '1');
});

test('a slow session lookup does not use up the time an import gets', async t => {
  t.mock.method(console, 'warn', () => {});
  const root = 'https://plugins.example.test/';
  // The real catalog source, whose import asks about the session first.
  const device = createDevice(root, {}, { bootTimeout: 300 });
  device.publish(name(0), '1.0.0');
  device.approve(name(0), '1.0.0');
  await device.start();
  // The server answers, but later than the whole budget of a start.
  device.session = () => delay(900);
  const { host } = await device.start();
  const entry = host.entries.get(name(0));
  assert.equal(entry.status, 'configured', entry.reason);
  assert.equal(host.reloadNeeded, false);
});

test('a plugin that another window stops while the start waits for it stays stopped', async t => {
  const warnings = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const storage = memory();
  const never = () => new Promise(() => {});
  let runtime;
  const disable = index => {
    storage.setItem(`enabled:${name(index)}`, 'disabled:sha256:fixture');
    runtime.reconcile();
  };
  const approved = (index, more) => {
    storage.setItem(`enabled:${name(index)}`, 'sha256:fixture');
    return source(
      [],
      name(index),
      {},
      {},
      {
        savedApproval: 'sha256:fixture',
        ...more,
      }
    );
  };
  runtime = createHost({ storage, bootTimeout: 100, timeout: 2000 });
  await runtime.load([
    // Stopped while its files are read, and while its code is imported.
    approved(0, {
      preload() {
        setTimeout(disable, 20, 0);
        return never();
      },
    }),
    approved(1, {
      load() {
        setTimeout(disable, 20, 1);
        return never();
      },
    }),
    // Stopped after the start gave up on it, while the start still goes on.
    approved(2, { load: never }),
    approved(3, {
      load() {
        disable(2);
        return never();
      },
    }),
  ]);
  const entry = index => runtime.entries.get(name(index));
  assert.deepEqual(
    [0, 1, 2, 3].map(index => entry(index).status),
    ['disabled', 'disabled', 'disabled', 'pending reload']
  );
  assert.deepEqual(
    [0, 1, 2].map(index => entry(index).reason),
    [undefined, undefined, undefined]
  );
  const slow = warnings.mock.calls
    .map(({ arguments: [text] }) => String(text))
    .filter(text => text.startsWith('Not loaded in time'));
  assert.equal(slow.length, 1);
  assert.match(slow[0], new RegExp(name(3)));
  assert.doesNotMatch(slow[0], new RegExp(`${name(0)}|${name(1)}|${name(2)}`));
});
