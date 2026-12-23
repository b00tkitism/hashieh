import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createHost,
  dependencyId,
  fixture,
  id,
  memory,
} from './host-fixture.mjs';

const onStartup = { activation: ['onStartup'] };
const requires = { dependencies: { [dependencyId]: '^1' } };
const strikes = (storage, plugin) =>
  Number(storage.getItem(`plugin:${plugin}:failures`));

async function launch(storage, sources, options) {
  const runtime = createHost({ storage, ...options });
  await runtime.load(sources);
  await runtime.start();
  return runtime;
}

const hostError = (code, name = 'PluginError') =>
  Object.assign(new Error(code), { name, code });

/** What a failure wrote to the console, without printing it. */
function captureErrors(t) {
  return t.mock.method(console, 'error', () => {}).mock;
}

test('a provider that fails three times leaves its dependents without a strike', async t => {
  captureErrors(t);
  const storage = memory();
  const setEnabled = async (key, enabled, source) =>
    storage.setItem(`enabled:${key}`, enabled ? source.approval : 'disabled');
  let broken = true;
  const provider = () =>
    fixture(dependencyId, onStartup, {
      activate() {
        if (broken) {
          throw new Error('provider is broken');
        }
        return { answer: 42 };
      },
    });
  const seen = [];
  const dependent = () =>
    fixture(
      id,
      { ...onStartup, ...requires },
      { activate: ctx => seen.push(ctx.plugins.exports(dependencyId).answer) }
    );
  const nested = 'org.example.nested';
  const sources = () => [
    fixture(nested, { dependencies: { [id]: '^1' } }),
    dependent(),
    provider(),
  ];
  for (let start = 1; start <= 3; start++) {
    const runtime = await launch(storage, sources());
    assert.equal(strikes(storage, dependencyId), start);
    assert.equal(runtime.entries.get(dependencyId).status, 'failed');
    for (const key of [id, nested]) {
      assert.equal(strikes(storage, key), 0);
      const entry = runtime.entries.get(key);
      assert.equal(entry.status, 'blocked');
      assert.equal(entry.failures, 0);
      assert.match(entry.reason, new RegExp(dependencyId));
    }
  }
  // The provider is off now. Its dependents still say why they do not run.
  const runtime = await launch(storage, sources(), { setEnabled });
  assert.equal(runtime.entries.get(dependencyId).status, 'disabled');
  assert.equal(runtime.entries.get(id).status, 'blocked');
  assert.match(runtime.entries.get(id).reason, new RegExp(dependencyId));
  broken = false;
  await runtime.enable(dependencyId, true);
  assert.equal(runtime.entries.get(dependencyId).status, 'active');
  assert.equal(runtime.entries.get(id).status, 'active');
  assert.equal(runtime.entries.get(id).reason, undefined);
  assert.equal(runtime.entries.get(nested).status, 'configured');
  assert.deepEqual(seen, [42]);
});

test('a blocked dependent stays off if the user disabled it in the meantime', async t => {
  captureErrors(t);
  const storage = memory();
  let broken = true;
  const runtime = await launch(storage, [
    fixture(id, requires),
    fixture(dependencyId, onStartup, {
      activate() {
        if (broken) {
          throw new Error('broken');
        }
      },
    }),
  ]);
  assert.equal(runtime.entries.get(id).status, 'blocked');
  await runtime.enable(id, false);
  assert.equal(runtime.entries.get(id).status, 'disabled');
  broken = false;
  await runtime.enable(dependencyId, true);
  assert.equal(runtime.entries.get(id).status, 'disabled');
});

test('errors that are not the fault of the plugin leave no strike', async t => {
  captureErrors(t);
  const abort = () => new DOMException('Superseded', 'AbortError');
  for (const failure of [
    () => hostError('offline'),
    () => hostError('unavailable'),
    () => new Error('Wrapped', { cause: hostError('closed') }),
    abort,
  ]) {
    const storage = memory();
    const source = () =>
      fixture(id, onStartup, {
        activate() {
          throw failure();
        },
      });
    for (let start = 0; start < 4; start++) {
      const runtime = await launch(storage, [source()]);
      assert.equal(runtime.entries.get(id).status, 'failed');
    }
    assert.equal(strikes(storage, id), 0);
  }
});

test('a request without a connection leaves no strike', async t => {
  captureErrors(t);
  const { navigator } = globalThis;
  Object.defineProperty(navigator, 'onLine', {
    value: false,
    configurable: true,
  });
  t.after(() => delete navigator.onLine);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
  const storage = memory();
  const source = () =>
    fixture(
      id,
      { ...onStartup, capabilities: ['net'] },
      { activate: ctx => ctx.net.fetch('https://example.test/') }
    );
  for (let start = 0; start < 3; start++) {
    await launch(storage, [source()]);
  }
  assert.equal(strikes(storage, id), 0);
  const runtime = await launch(storage, [fixture(id, onStartup)]);
  assert.equal(runtime.entries.get(id).status, 'active');
});

test('a plugin that throws while it starts is still disabled after three starts', async t => {
  captureErrors(t);
  const storage = memory();
  const source = () =>
    fixture(id, onStartup, {
      activate() {
        throw new TypeError('x is not a function');
      },
    });
  for (let start = 1; start <= 3; start++) {
    await launch(storage, [source()]);
    assert.equal(strikes(storage, id), start);
  }
  const runtime = await launch(storage, [source()]);
  assert.equal(runtime.entries.get(id).status, 'disabled');
});

test('a chat tool that ignores its cancellation stops the plugin without a strike', async t => {
  captureErrors(t);
  const storage = memory();
  const runtime = await launch(storage, [
    fixture(id, requires),
    fixture(dependencyId),
  ]);
  runtime.fail(
    runtime.entries.get(dependencyId),
    hostError('tool_failed', 'AIError'),
    'ai-tool'
  );
  assert.equal(runtime.entries.get(dependencyId).status, 'failed');
  assert.equal(runtime.entries.get(id).status, 'blocked');
  assert.equal(strikes(storage, dependencyId), 0);
  assert.equal(strikes(storage, id), 0);
});

test('each phase logs the original error once and keeps it for the settings', async t => {
  const console = captureErrors(t);
  const tier = { tier: 'internals', engines: { affine: '~0.27.5' } };
  const command = 'org.example.test.run';
  const withCommand = {
    ...onStartup,
    contributes: { commands: [{ id: command, title: 'Run' }] },
  };
  let error;
  const fail = () => {
    throw error;
  };
  let palette;
  const options = {
    palette(_, run) {
      palette = run;
      return () => {};
    },
  };
  const cases = {
    load: [{ ...fixture(id), load: fail }],
    configure: [fixture(id, tier, { configure: fail })],
    activate: [fixture(id, onStartup, { activate: fail })],
    command: [
      fixture(id, withCommand, {
        activate: ctx => ctx.commands.register(command, fail),
      }),
      () => palette(),
    ],
    cleanup: [
      fixture(id, onStartup, { activate: ctx => ctx.onDispose(fail) }),
      runtime => runtime.enable(id, false),
    ],
    'event:selection': [
      fixture(id, onStartup, {
        activate: ctx => ctx.selection.onDidChange(fail),
      }),
      runtime => runtime.actions.selectionChanged.emit(),
    ],
    'task:index': [
      fixture(id, onStartup, {
        activate(ctx) {
          ctx.tasks.run('index', fail).catch(() => {});
        },
      }),
      () => new Promise(resolve => setTimeout(resolve, 20)),
    ],
  };
  for (const [phase, [source, act]] of Object.entries(cases)) {
    console.resetCalls();
    error = new TypeError(`${phase} failed`);
    const runtime = await launch(memory(), [source], options);
    await act?.(runtime);
    const { problems } = runtime.entries.get(id);
    assert.equal(problems.records.length, 1, phase);
    assert.equal(problems.records[0].error, error);
    assert(problems.records[0].phase.startsWith(phase), phase);
    const lines = console.calls
      .map(call => call.arguments)
      .filter(args => args.includes(error));
    assert.equal(lines.length, 1, phase);
    assert.match(lines[0][0], /org\.example\.test 1\.0\.0/);
  }
});

test('only the last 50 errors of a plugin are kept', async t => {
  captureErrors(t);
  const runtime = createHost();
  await runtime.load([fixture(id)]);
  const { problems } = runtime.entries.get(id);
  for (let index = 0; index < 60; index++) {
    problems.report('command:run', new Error(String(index)));
  }
  assert.equal(problems.records.length, 50);
  assert.equal(problems.records[0].error.message, '10');
  assert.match(problems.text(), /command:run/);
});
