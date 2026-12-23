import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as Y from 'yjs';

import { createDevice } from './device-fixture.mjs';
import { createHost, fixture, id, memory } from './host-fixture.mjs';

const settingsSchema = {
  type: 'object',
  properties: {
    size: { type: 'number', default: 12 },
    color: { type: 'string', default: 'red' },
    'a/b': { type: 'boolean', default: true },
    nested: {
      type: 'object',
      properties: { deep: { type: 'number' } },
      default: { deep: 1 },
    },
  },
  additionalProperties: false,
};

/** Starts one version after another on the same device. */
function installation(storage = memory(), dataStorage) {
  return async (version, plugin = {}, changes = {}) => {
    const host = createHost({ storage, dataStorage });
    let info;
    let context;
    await host.load([
      {
        ...fixture(
          id,
          {
            version,
            contributes: { settings: { $ref: './settings.json' } },
            ...changes,
          },
          {
            ...plugin,
            activate(ctx) {
              info = ctx.plugin;
              context = ctx;
              return plugin.activate?.(ctx);
            },
          }
        ),
        schema: settingsSchema,
        approval: `sha256:${plugin.approval ?? version}`,
      },
    ]);
    await host.start();
    await host.activate(id).catch(() => {});
    const entry = host.entries.get(id);
    return {
      host,
      entry,
      info,
      ctx: context,
      read: workspace => host.settings(id, workspace),
      save: (values, workspace) => host.save(id, values, workspace),
    };
  };
}

test('a plugin learns why it starts, once for each revision that works', async () => {
  const start = installation();
  const reason = async (...release) => {
    const { info } = await start(...release);
    assert(Object.isFrozen(info));
    return [info.activationReason, info.previousVersion];
  };
  const broken = {
    activate() {
      throw new Error('Broken');
    },
  };
  assert.deepEqual(await reason('1.0.0', broken), ['install', undefined]);
  assert.deepEqual(await reason('1.0.0'), ['install', undefined]);
  assert.deepEqual(await reason('1.0.0'), ['startup', undefined]);
  // A failed activation leaves something to do for the next start.
  assert.deepEqual(await reason('2.0.0', broken), ['update', '1.0.0']);
  assert.deepEqual(await reason('2.0.0', broken), ['update', '1.0.0']);
  assert.deepEqual(await reason('2.0.0'), ['update', '1.0.0']);
  assert.deepEqual(await reason('2.0.0'), ['startup', undefined]);
  // The same version from other files is an update as well.
  assert.deepEqual(await reason('2.0.0', { approval: 'other' }), [
    'update',
    '2.0.0',
  ]);
  assert.deepEqual(await reason('1.0.0'), ['rollback', '2.0.0']);
  assert.deepEqual(await reason('1.0.0'), ['startup', undefined]);
});

test('removing the data of a plugin makes the next start an installation', async () => {
  const start = installation();
  const { host } = await start('1.0.0');
  host.preferences.clearDeviceData(id);
  assert.equal((await start('1.0.0')).info.activationReason, 'install');
});

test('a saved setting of the wrong type reads as its default and stays saved', async () => {
  const storage = memory();
  const start = installation(storage);
  const saved = () => JSON.parse(storage.getItem(`plugin:${id}:device`));
  const old = {
    size: 'large',
    color: 'blue',
    'a/b': 'yes',
    nested: { deep: 'x' },
    gone: 1,
  };
  storage.setItem(`plugin:${id}:device`, JSON.stringify({ settings: old }));
  const { read, save } = await start('2.0.0');
  assert.deepEqual(read(), {
    size: 12,
    color: 'blue',
    'a/b': true,
    nested: { deep: 1 },
  });
  assert.deepEqual(saved().settings, old);
  // Another setting changes. What was not touched is still the original.
  save({ ...read(), color: 'green' });
  assert.deepEqual(saved().settings, { ...old, color: 'green' });
  assert.equal(read().color, 'green');
  assert.equal(read().size, 12);
  save({ ...read(), size: 14 });
  assert.equal(saved().settings.size, 14);
  assert.equal(read().size, 14);
  assert.throws(() => save({ size: 'huge' }), { code: 'invalid' });
  // The older version finds what it left.
  assert.equal(saved().settings.nested.deep, 'x');
});

test('a newer version converts the settings of an older one', async () => {
  const storage = memory();
  const start = installation(storage);
  const saved = () => JSON.parse(storage.getItem(`plugin:${id}:device`));
  storage.setItem(
    `plugin:${id}:device`,
    JSON.stringify({ settings: { size: '14' }, other: 1 })
  );
  const calls = [];
  const migrateSettings = (values, previousVersion) => {
    calls.push([{ ...values }, previousVersion]);
    values.size = Number(values.size);
    return values;
  };
  const { read, save } = await start('2.0.0', { migrateSettings });
  assert.equal(read().size, 14);
  assert.equal(read().size, 14);
  // An older host did not say which version saved them.
  assert.deepEqual(calls, [[{ size: '14' }, '0.0.0']]);
  assert.equal(saved().settings.size, '14');
  save({ ...read(), color: 'blue' });
  assert.equal(saved().settings.size, 14);
  assert.equal(saved().settingsVersion, '2.0.0');
  assert.equal(saved().other, 1);
  assert.equal(read().size, 14);
  // Neither the version that saved them nor an older one converts anything.
  for (const version of ['2.0.0', '1.0.0']) {
    assert.equal((await start(version, { migrateSettings })).read().size, 14);
  }
  assert.equal(calls.length, 1);
  assert.equal((await start('2.1.0', { migrateSettings })).read().size, 14);
  assert.equal(calls.at(-1)[1], '2.0.0');
});

for (const [name, migrateSettings, message] of [
  [
    'throws',
    () => {
      throw new Error('Cannot convert');
    },
    /Cannot convert/,
  ],
  ['is async', async values => values, /must return an object/],
  ['returns nothing', () => undefined, /must return an object/],
])
  test(`settings survive a conversion that ${name}`, async () => {
    const storage = memory();
    storage.setItem(
      `plugin:${id}:device`,
      JSON.stringify({ settings: { size: 'x', color: 'blue' } })
    );
    const { entry, read } = await installation(storage)('2.0.0', {
      migrateSettings,
    });
    assert.equal(read().color, 'blue');
    assert.equal(read().size, 12);
    assert.equal(entry.status, 'active');
    const errors = entry.problems.records;
    assert.equal(errors.length, 1);
    assert.match(errors[0].error.message, message);
  });

test('workspace settings are converted on each device and stay readable for others', async () => {
  const rootYDoc = new Y.Doc();
  const workspace = {
    id: 'shared',
    flavour: 'local',
    rootYDoc,
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  };
  const start = async (version, migrateSettings) => {
    const next = await installation()(
      version,
      { migrateSettings },
      { capabilities: ['workspace.write'] }
    );
    next.host.binding.set(workspace);
    return next;
  };
  const old = await start('1.0.0');
  old.save({ ...old.read(true), color: 'blue' }, true);
  const map = rootYDoc.getMap('plugin-settings');
  const before = structuredClone(map.get(id));
  assert.equal(map.get(`${id}@version`), '1.0.0');
  const calls = [];
  const current = await start('2.0.0', (values, from) => {
    calls.push(from);
    return { ...values, size: 20 };
  });
  assert.equal(current.read(true).size, 20);
  assert.deepEqual(map.get(id), before);
  // The other device changes its settings, and those are converted again.
  const changes = [];
  current.ctx.settings.onDidChange(
    'size',
    value => changes.push(value),
    'workspace'
  );
  old.save({ ...old.read(true), color: 'green' }, true);
  assert.equal(current.read(true).color, 'green');
  assert.deepEqual(changes, [20]);
  assert.deepEqual(calls, ['1.0.0', '1.0.0']);
  current.save({ ...current.read(true), color: 'red' }, true);
  assert.equal(map.get(`${id}@version`), '2.0.0');
  assert.equal(current.read(true).size, 20);
  assert.equal(calls.length, 2);
  assert.equal(old.read(true).color, 'red');
});

test('a real update and rollback report their reasons', async () => {
  const device = createDevice('https://reasons.test/plugins/');
  device.publish(id, '1.0.0');
  const start = async () => {
    const { host } = await device.start();
    const entry = host.entries.get(id);
    return { host, entry, reason: () => host.preferences.activation(entry) };
  };
  let { host, entry, reason } = await start();
  await host.enable(id, true);
  assert.deepEqual(reason(), { activationReason: 'install' });
  host.preferences.recordActivation(entry);
  device.publish(id, '1.1.0');
  ({ host } = await start());
  await host.applyChanges([id]);
  ({ host, entry, reason } = await start());
  assert.deepEqual(reason(), {
    activationReason: 'update',
    previousVersion: '1.0.0',
  });
  host.preferences.recordActivation(entry);
  await host.changeRevision(id);
  ({ reason } = await start());
  assert.deepEqual(reason(), {
    activationReason: 'rollback',
    previousVersion: '1.1.0',
  });
});
