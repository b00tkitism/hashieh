import assert from 'node:assert/strict';
import { test } from 'node:test';

import { disk, memory, page as createPage } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const { BootGuard, maxFailed } = await loadModule('../src/boot-guard.ts');

/*
 * Every way in which a start can end, what the next start can know about it,
 * and what follows if it happens again and again.
 *
 * `on`: the plugin starts. `off`: it is switched off, because it did this.
 * `ask`: the app opens without plugins, and the user decides.
 */
const never = ['on', Infinity];
/** The app failed to start this often in a row. */
const interrupted = ['ask', maxFailed];
/** It did so visibly, which people do not do. */
const broken = ['ask', maxFailed / 2];
const off = ['off', 2];
const onStack = { onStack: true };
const over = { over: true };
const table = [
  // The app was ended from outside, and the page ran until then.
  ['power failure, or the app was killed', {}, interrupted, interrupted],
  ['the same in plugin code', { phase: onStack }, interrupted, interrupted],
  ['the same after the phases', { phase: over }, interrupted, interrupted],
  ['the page did not answer for a moment', {}, interrupted, interrupted],
  [
    'desktop: only the page was killed, as without memory',
    { crash: 'killed' },
    broken,
    broken,
  ],
  // The user, the host or the system ended it, and the page could say so.
  ['the page was closed', { left: 'closed' }, never, never],
  ['the app was put away', { left: 'hidden' }, never, never],
  ['put away, and frozen there', { left: 'hidden', frozen: 20 }, never, never],
  ['the host loaded it again', { left: 'host', sameTab: true }, never, never],
  ['the start was over', { plugins: {} }, never, never],
  // Without evidence, or with evidence that was used before.
  ['the record is missing', { missing: true }, never, never],
  ['the record is damaged', { damaged: true }, never, never],
  [
    'an old record that cannot be deleted',
    { frozen: 20, phase: onStack, old: true },
    never,
    never,
  ],
  // Something in the page went wrong. Of several plugins, nobody knows which.
  ['a freeze', { frozen: 20 }, off, broken],
  ['a freeze of some seconds', { frozen: 8 }, ['off', 3], broken],
  ['a freeze in plugin code', { frozen: 8, phase: onStack }, off, off],
  [
    'the same, each time after an update',
    { frozen: 20, updates: true },
    broken,
    broken,
  ],
  ['desktop: the page crashed', { crash: 'crashed' }, off, broken],
  [
    'desktop: the page crashed after the phases',
    { crash: 'crashed', phase: over },
    off,
    broken,
  ],
  [
    'a freeze or crash, then the tab was loaded again',
    { sameTab: true },
    off,
    broken,
  ],
  ['code loaded the page again', { phase: { reloaded: true } }, off, off],
  [
    'the same without news of it, or the user did',
    { left: 'closed', sameTab: true, seesReloads: false },
    interrupted,
    interrupted,
  ],
  // A browser does not say that a tab crashed.
  ['web: a crash, then another tab', {}, interrupted, interrupted],
  // Each start counts as failed until it is over.
  [
    'no place for records, as in private windows',
    { blind: true },
    interrupted,
    interrupted,
  ],
];

const plugins = ['org.example.one', 'org.example.two', 'org.example.three'];

/** End the start of these plugins that way, and look what the next does. */
async function launches(ids, how) {
  const storage = memory();
  const files = disk();
  const result = [];
  for (let start = 1; start <= maxFailed + 2; start++) {
    const window = `w${start}`;
    const previous = start > 1 ? `w${start - 1}` : undefined;
    const approval = `sha256:${how.updates ? start : 'one'}`;
    const guard = new BootGuard({
      storage,
      page: createPage({
        files,
        window,
        previous: how.sameTab ? previous : undefined,
        reloaded: !!how.sameTab,
        seesReloads: how.seesReloads ?? true,
        crashes: async () => (how.crash ? { [previous]: how.crash } : {}),
        ...(how.blind ? { witness: undefined } : {}),
      }),
    });
    await guard.open(ids);
    const kept = ids.map(id => guard.keepsOff(id, approval));
    result.push(kept);
    // This start ends as well, while those that are on begin.
    const phases = ids
      .filter((_, index) => !kept[index])
      .map((id, index) => [
        id,
        {
          phase: 'activate',
          approval,
          // Only one can run at a time, or ask for another page.
          ...(index ? {} : how.phase),
          ...(how.phase?.over ? over : {}),
        },
      ]);
    if (how.missing || how.blind || (how.old && start > 1)) {
      continue;
    }
    files.files.set(window, {
      // A file that stays is still listed at the next start.
      open: !!how.old,
      start: how.damaged
        ? undefined
        : {
            plugins: how.plugins ?? Object.fromEntries(phases),
            left: how.left,
            frozen: how.frozen,
          },
    });
  }
  return result;
}

const meanings = { undefined: 'on', accused: 'off', held: 'ask' };

for (const [name, how, alone, among] of table) {
  test(`start ends: ${name}`, async t => {
    t.mock.method(console, 'warn', () => {});
    for (const [ids, [state, after]] of [
      [plugins.slice(0, 1), alone],
      [plugins, among],
    ]) {
      const seen = (await launches(ids, how)).map(kept => meanings[kept[0]]);
      const expected = seen.map((_, index) => (index < after ? 'on' : state));
      assert.deepEqual(seen, expected, `${ids.length} plugins`);
    }
  });
}

test('a plugin is not blamed for what its neighbour does', async () => {
  // Until the first one is off.
  const how = { frozen: 8, phase: onStack };
  const starts = (await launches(plugins, how)).slice(0, 3);
  assert.deepEqual(
    starts.map(([, two, three]) => [two, three]),
    starts.map(() => [undefined, undefined])
  );
});

/** The guard of a page that starts now, with these files. */
async function open(files, changes = {}, storage = memory()) {
  const page = createPage({ files, ...changes });
  const guard = new BootGuard({ storage, page });
  await guard.open(plugins);
  return { guard, window: page.window };
}
const start = (phase = {}, ids = plugins) => ({
  plugins: Object.fromEntries(
    ids.map(id => [id, { phase: 'activate', approval: 'sha256:one', ...phase }])
  ),
});
const settle = () => new Promise(resolve => setTimeout(resolve, 10));

test('a start that ended while the app ran well makes no suspects', async () => {
  const files = disk();
  for (let count = 1; count < maxFailed; count++) {
    const { guard, window } = await open(files);
    assert.deepEqual(
      plugins.map(id => guard.isSuspect(id)),
      [false, false, false]
    );
    files.files.set(window, { start: start(), open: false });
  }
});

test('a start that settles ends the row of failed ones', async () => {
  const files = disk();
  for (let round = 0; round < 3; round++) {
    for (let count = 1; count < maxFailed; count++) {
      const { window } = await open(files);
      files.files.set(window, { start: start(), open: false });
    }
    const { guard, window } = await open(files);
    assert.equal(guard.keepsOff(plugins[0], 'sha256:one'), undefined);
    await guard.run(plugins[0], 'sha256:one', 'load', async () => {});
    await settle();
    assert.equal(files.saved.state.failed, 0);
    files.end(window);
  }
});

test('one failed start counts once, however many windows it had', async () => {
  const files = disk();
  const frozen = {
    ...start({ onStack: true }, plugins.slice(0, 1)),
    frozen: 8,
  };
  files.files.set('one', { start: frozen, open: false });
  files.files.set('two', { start: frozen, open: false });
  const { guard } = await open(files);
  assert.equal(guard.keepsOff(plugins[0], 'sha256:one'), undefined);
  assert.equal(files.saved.state.failed, 2);
  // Nor does another window count it again.
  await open(files);
  assert.equal(files.saved.state.failed, 2);
});

test('a window that still runs is left alone, and a stuck one is not', async () => {
  const files = disk();
  const [one] = plugins;
  const busy = { ...start({}, [one]), frozen: 8 };
  files.files.set('other', { start: busy, open: true });
  await open(files);
  assert.equal(files.saved.state.failed, 0);
  // The user opens another window, because this one does not answer.
  files.files.set('other', { start: { ...busy, frozen: 20 }, open: true });
  const { guard } = await open(files);
  assert.equal(guard.isSuspect(one), true);
  await open(files);
  assert.equal(files.saved.state.failed, 2);
});

test('a suspect that is alone in two short freezes is the one', async () => {
  const files = disk();
  const [one] = plugins;
  for (const [ids, alone] of [
    [plugins, undefined],
    [[one], true],
  ]) {
    const name = `w${ids.length}`;
    files.files.set(name, { start: { ...start({}, ids), frozen: 8 } });
    await open(files);
    assert.deepEqual(files.saved.state.accused, {});
    assert.equal(files.saved.state.suspects[one].alone, alone);
  }
  files.files.set('last', { start: { ...start({}, [one]), frozen: 8 } });
  await open(files);
  assert.deepEqual(files.saved.state.accused, { [one]: 'sha256:one' });
  assert.deepEqual(files.saved.state.suspects, {});
});

test('of several plugins, the one whose code was being loaded is meant', async () => {
  const files = disk();
  const [one, two, three] = plugins;
  const loading = { phase: 'load', approval: 'sha256:one' };
  for (let count = 0; count < 2; count++) {
    const phases = {
      [one]: { ...loading, over: true },
      [two]: loading,
      [three]: { ...loading, over: true },
    };
    const name = `w${count}`;
    files.files.set(name, {
      start: { plugins: phases, frozen: 20 },
      open: false,
    });
    await open(files);
  }
  assert.deepEqual(files.saved.state.accused, { [two]: 'sha256:one' });
});

test('what the user decides, an update and the first look are remembered', async () => {
  const files = disk();
  const [one, two] = plugins;
  files.saved.state = { held: [two], accused: { [one]: 'sha256:one' } };
  const { guard } = await open(files);
  assert.equal(guard.keepsOff(one, 'sha256:one'), 'accused');
  assert.equal(guard.keepsOff(one, 'sha256:two'), undefined);
  assert.equal(guard.keepsOff(two, 'sha256:two'), 'held');
  assert.equal(guard.isNews, true);
  await guard.told();
  assert.equal((await open(files)).guard.isNews, false);
  await guard.forget(one, two);
  const next = await open(files);
  assert.equal(next.guard.keepsOff(one, 'sha256:one'), undefined);
  assert.equal(next.guard.keepsOff(two, 'sha256:one'), undefined);
});

test('a start whose worker is late knows what the last one knew', async t => {
  t.mock.method(console, 'warn', () => {});
  const storage = memory();
  const files = disk();
  const [one] = plugins;
  files.saved.state = { accused: { [one]: 'sha256:one' } };
  await open(files, {}, storage);
  const late = { witness: () => ({ change: () => new Promise(() => {}) }) };
  const { guard } = await open(files, late, storage);
  assert.equal(guard.keepsOff(one, 'sha256:one'), 'accused');
});
