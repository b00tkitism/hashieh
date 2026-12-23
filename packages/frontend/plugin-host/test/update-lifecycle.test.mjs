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
  storage.watch ??= changed => (storage.changed = changed);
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
      storage,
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
    assert(Object.hasOwn(info, 'previousVersion'));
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

const sharedWorkspace = (rootYDoc, id = 'shared') => ({
  id,
  flavour: 'local',
  rootYDoc,
  docCollection: {
    docs: new Map(),
    slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
  },
});

test('workspace settings are converted on each device and stay readable for others', async () => {
  const rootYDoc = new Y.Doc();
  const workspace = sharedWorkspace(rootYDoc);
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
  // The converted size is the same as before.
  assert.deepEqual(changes, []);
  assert.deepEqual(calls, ['1.0.0', '1.0.0']);
  current.save({ ...current.read(true), color: 'red' }, true);
  assert.equal(map.get(`${id}@version`), '2.0.0');
  assert.equal(current.read(true).size, 20);
  assert.equal(calls.length, 2);
  assert.equal(old.read(true).color, 'red');
});

for (const older of ['lower', 'higher'])
  test(`settings that two versions save while apart keep the version that saved them (${older} client ID)`, async () => {
    const convert = values => ({ ...values, size: values.size * 1000 });
    const member = async (version, clientID, migrateSettings) => {
      const doc = new Y.Doc();
      doc.clientID = clientID;
      const next = await installation()(
        version,
        { migrateSettings },
        { capabilities: ['workspace.write'] }
      );
      next.host.binding.set(sharedWorkspace(doc));
      return { ...next, doc };
    };
    const exchange = (a, b) => {
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    };
    const old = await member('1.0.0', older === 'lower' ? 1 : 9);
    const current = await member('2.0.0', 5, convert);
    old.save({ ...old.read(true), size: 3 }, true);
    exchange(old.doc, current.doc);
    assert.equal(current.read(true).size, 3000);
    // Neither of them sees what the other one saves.
    old.save({ ...old.read(true), size: 6 }, true);
    old.save({ ...old.read(true), size: 7 }, true);
    current.save({ ...current.read(true), color: 'blue' }, true);
    exchange(old.doc, current.doc);
    const map = current.doc.getMap('plugin-settings');
    const [version, size] = older === 'lower' ? ['2.0.0', 3000] : ['1.0.0', 7];
    assert.equal(map.get(id).size, size);
    assert.equal(map.get(`${id}@version`), version);
    // Whichever object wins, both changes are there.
    assert.equal(current.read(true).size, 7000);
    assert.equal(current.read(true).color, 'blue');
  });

for (const scope of ['user', 'workspace'])
  test(`a converted setting is reported only if its value changes (${scope})`, async () => {
    const workspace = scope === 'workspace';
    const next = await installation()(
      '2.0.0',
      {
        // Before a workspace is open, as in a plugin that starts early.
        activate(ctx) {
          ctx.settings.onDidChange('size', value => changes.push(value), scope);
        },
        migrateSettings: values =>
          values.color === 'green' ? { ...values, size: 99 } : values,
      },
      { capabilities: ['workspace.write'] }
    );
    const changes = [];
    const { host, save, read } = next;
    const doc = new Y.Doc();
    host.binding.set(sharedWorkspace(doc));
    const saveOld = values => {
      // As version 1.0.0 does, here or on another device.
      if (workspace) {
        doc.transact(() => {
          const map = doc.getMap('plugin-settings');
          map.set(id, values);
          map.set(`${id}@version`, '1.0.0');
        });
      } else {
        const key = `plugin:${id}:device`;
        const { storage } = next;
        const before = storage.getItem(key);
        const after = JSON.stringify({
          settings: values,
          settingsVersion: '1.0.0',
        });
        storage.setItem(key, after);
        storage.changed(key, before, after);
      }
    };
    save({ ...read(workspace), color: 'blue' }, workspace);
    assert.deepEqual(changes, []);
    save({ ...read(workspace), size: 13 }, workspace);
    assert.deepEqual(changes, [13]);
    // The conversion makes the size depend on the color.
    saveOld({ size: 13, color: 'green' });
    assert.deepEqual(changes, [13, 99]);
    if (workspace) {
      const other = new Y.Doc();
      other.getMap('plugin-settings').set(id, { size: 50, color: 'red' });
      host.binding.set(sharedWorkspace(other, 'other'));
      save({ ...read(true), color: 'blue' }, true);
      assert.deepEqual(changes, [13, 99]);
    }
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
  assert.deepEqual(reason(), {
    activationReason: 'install',
    previousVersion: undefined,
  });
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
