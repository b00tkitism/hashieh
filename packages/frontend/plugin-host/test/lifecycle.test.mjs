import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';

test('activation events before first render are deferred and onSlot honours the declared slot id', async () => {
  const runtime = createHost();
  const seen = [];
  await runtime.load([
    fixture(
      id,
      { activation: ['onBlock:org.example:block'] },
      { activate: () => seen.push('block') }
    ),
    fixture(
      dependencyId,
      {
        activation: ['onSlot:example.panel'],
        contributes: {
          slots: [{ slot: 'doc.sidebar', id: 'example.panel', title: 'Panel' }],
        },
      },
      { activate: () => seen.push('slot') }
    ),
  ]);
  await runtime.fire('onBlock:org.example:block');
  assert.deepEqual(seen, []);
  await runtime.start();
  assert.deepEqual(seen, ['block']);
  await runtime.fire('onSlot:doc.sidebar');
  await runtime.fire('onSlot:doc.sidebar');
  assert.deepEqual(seen, ['block', 'slot']);
});

test('onCommand listeners activate once alongside a different command owner', async () => {
  const runtime = createHost();
  const seen = [];
  await runtime.load([
    fixture(
      id,
      { activation: ['onCommand:example.run'] },
      {
        activate: () => seen.push('observer'),
      }
    ),
    fixture(
      dependencyId,
      {
        activation: ['onCommand:example.run'],
        contributes: {
          commands: [{ id: 'example.run', title: 'Run' }],
        },
      },
      {
        activate(ctx) {
          seen.push('owner');
          ctx.commands.register('example.run', () => 42);
        },
      }
    ),
  ]);
  await runtime.start();
  assert.deepEqual(seen, []);
  assert.equal(await runtime.execute('example.run'), 42);
  assert.equal(await runtime.execute('example.run'), 42);
  assert.deepEqual(seen.sort(), ['observer', 'owner']);
});

test('enabling a block listener replays currently mounted blocks only', async () => {
  const runtime = createHost();
  let activations = 0;
  await runtime.load([
    {
      ...fixture(
        id,
        { activation: ['onBlock:affine:image'] },
        {
          activate() {
            activations++;
          },
        }
      ),
      enabled: false,
    },
  ]);
  await runtime.start();
  let pending;
  const unsubscribe = runtime.replayBlocks.subscribe(() => {
    pending = runtime.fire('onBlock:affine:image');
  });
  await runtime.enable(id, true);
  await pending;
  assert.equal(activations, 1);
  await runtime.enable(id, false);
  unsubscribe();
  await runtime.enable(id, true);
  assert.equal(runtime.entries.get(id).status, 'configured');
  assert.equal(activations, 1);
});

test('concurrent toggles keep a single activation and dispose it exactly once', async () => {
  const saved = [];
  const events = [];
  const runtime = createHost({
    setEnabled: async (_, enabled) => saved.push(enabled),
  });
  await runtime.load([
    {
      ...fixture(
        id,
        { activation: ['onStartup'] },
        {
          activate(ctx) {
            events.push('start');
            ctx.onDispose(() => events.push('stop'));
          },
        }
      ),
      enabled: false,
    },
  ]);
  await runtime.start();
  await assert.rejects(runtime.enable('missing.plugin', true), /Unknown/);
  await Promise.all([
    runtime.enable(id, true),
    runtime.enable(id, true),
    runtime.enable(id, false),
    runtime.enable(id, true),
  ]);
  assert.deepEqual(events, ['start', 'stop', 'start']);
  assert.deepEqual(saved, [true, false, true]);
  assert.equal(runtime.entries.get(id).status, 'active');
});

test('concurrent first commands share activation; dependencies activate first and dispose last', async () => {
  const runtime = createHost();
  const events = [];
  await runtime.load([
    fixture(
      id,
      {
        dependencies: { [dependencyId]: '^1' },
        contributes: { commands: [{ id: 'run', title: 'Run' }] },
      },
      {
        activate(ctx) {
          events.push('main');
          ctx.onDispose(() => events.push('first'));
          ctx.onDispose(() => events.push('last'));
          ctx.commands.register('run', x =>
            ctx.plugins.exports(dependencyId).double(x)
          );
        },
      }
    ),
    fixture(
      dependencyId,
      {},
      {
        activate(ctx) {
          events.push('dep');
          ctx.onDispose(() => events.push('end'));
          return { double: x => 2 * x };
        },
      }
    ),
  ]);
  await runtime.start();
  assert.deepEqual(events, []);
  assert.deepEqual(
    await Promise.all([runtime.execute('run', 4), runtime.execute('run', 7)]),
    [8, 14]
  );
  await runtime.enable(dependencyId, false);
  assert.deepEqual(events, ['dep', 'main', 'last', 'first', 'end']);
  await assert.rejects(runtime.execute('run'), /Unknown/);
});

test('timeouts revoke late registration and three failed starts require manual recovery', async () => {
  const storage = memory();
  let ctx;
  const source = fixture(
    id,
    { activation: ['onStartup'] },
    {
      activate(c) {
        ctx = c;
        return new Promise(() => {});
      },
    }
  );
  for (let i = 0; i < 3; i++) {
    const runtime = createHost({ storage, timeout: 15 });
    await runtime.load([source]);
    await runtime.start();
    assert.equal(runtime.entries.get(id).status, 'failed');
    assert.throws(() => ctx.commands.register('oops', () => {}), /disposed/);
  }
  const runtime = createHost({ storage });
  await runtime.load([fixture(id, { activation: ['onStartup'] })]);
  await runtime.start();
  assert.equal(runtime.entries.get(id).status, 'disabled');
  await runtime.enable(id, true);
  assert.equal(runtime.entries.get(id).status, 'active');
});
