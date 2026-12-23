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
