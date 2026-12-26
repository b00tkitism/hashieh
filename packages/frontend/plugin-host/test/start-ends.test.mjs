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
/** The app failed to start this often in a row. Nobody is to wait longer. */
const interrupted = ['ask', 8];
/** It did so visibly, which people do not do. */
const broken = ['ask', 4];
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
  for (let start = 1; start <= 10; start++) {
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

test('two tabs preserve state.counted and keep left marks while an OPFS file is open', async () => {
  // 1. state.counted is retained while an already-counted OPFS file is still present.
  {
    const files = disk();
    const [one] = plugins;
    const frozen = { ...start({ onStack: true }, [one]), frozen: 20 };
    files.files.set('tab-a', { start: frozen, open: true });
    // Tab B counts stuck tab-a; its OPFS file stays because open is true.
    await open(files, { window: 'tab-b' });
    assert.equal(files.saved.state.failed, 2);
    assert.deepEqual(files.saved.state.counted, ['tab-a']);
    // Tab C sees tab-a still open and not frozen (not in Tab C's done list).
    files.files.set('tab-a', {
      start: start({ onStack: true }, [one]),
      open: true,
    });
    await open(files, { window: 'tab-c' });
    assert.deepEqual(files.saved.state.counted, ['tab-a']);
    // Tab A finally closes with frozen: 20; Tab D must not double-count or accuse it.
    files.files.set('tab-a', { start: frozen, open: false });
    const { guard } = await open(files, { window: 'tab-d' });
    assert.equal(files.saved.state.failed, 2);
    assert.equal(guard.keepsOff(one, 'sha256:one'), undefined);
  }

  // 2. left:<name> is kept while its OPFS handle is open and removed once closed.
  {
    const storage = memory();
    const files = disk();
    const [one] = plugins;
    storage.setItem('left:tab-a', 'closed');
    files.files.set('tab-a', { start: start({}, [one]), open: true });
    // Tab B replaces tab-a while tab-a's worker still holds its OPFS file open.
    await open(
      files,
      { window: 'tab-b', previous: 'tab-a', reloaded: true },
      storage
    );
    assert.equal(files.saved.state.failed, 0);
    assert.equal(storage.getItem('left:tab-a'), 'closed');
    // Once tab-a closes its OPFS handle, the next start removes left:tab-a.
    files.files.set('tab-a', { start: start({}, [one]), open: false });
    await open(files, { window: 'tab-c' }, storage);
    assert.equal(storage.getItem('left:tab-a'), null);
  }

  // 3. A concurrent tab writing left:tab1 during witness.change() is NOT swept as an orphan.
  {
    const storage = memory();
    const files = disk();
    storage.setItem('left:old-orphan', 'closed');
    const baseWitness = files.witness('tab-b');
    const racingWitness = () => {
      const inner = baseWitness();
      return {
        ...inner,
        async change(cb) {
          // Concurrent tab closes and writes its mark while tab-b is inside change().
          storage.setItem('left:tab1', 'closed');
          return inner.change(cb);
        },
      };
    };
    await open(files, { window: 'tab-b', witness: racingWitness }, storage);
    assert.equal(storage.getItem('left:old-orphan'), null);
    assert.equal(storage.getItem('left:tab1'), 'closed');
  }
});

test('a failing witness.change after judging does not double-increment failed', async t => {
  t.mock.method(console, 'warn', () => {});
  const storage = memory();
  const files = disk();
  const [one] = plugins;
  files.files.set('prev', {
    start: { ...start({ onStack: true }, [one]), frozen: 20 },
    open: false,
  });
  const failingWitness = () => ({
    note() {},
    written: async () => {},
    async change(cb) {
      // Runs judge() callback (which produces failed: 2), then fails flushing state.json.
      cb(undefined, new Map(files.files));
      throw new Error('disk flush failed');
    },
  });
  await open(files, { window: 'w-fail', witness: failingWitness }, storage);
  // Only blind +1 should be recorded, NOT judged +2 plus blind +1 (= 3).
  assert.equal(JSON.parse(storage.getItem('starts')).failed, 1);
});

test('clock-free orphan left:* sweep removes stale marks without touching active or own marks', async () => {
  const storage = memory();
  const files = disk();
  const [one] = plugins;
  storage.setItem('left:orphan-closed', 'closed');
  storage.setItem('left:orphan-host', 'host');
  storage.setItem('left:still-open', 'closed');
  storage.setItem('left:self', 'host');
  storage.setItem(`enabled:${one}`, '1');
  files.files.set('still-open', { start: start({}, [one]), open: true });
  await open(files, { window: 'self' }, storage);
  assert.equal(storage.getItem('left:orphan-closed'), null);
  assert.equal(storage.getItem('left:orphan-host'), null);
  assert.equal(storage.getItem('left:still-open'), 'closed');
  assert.equal(storage.getItem('left:self'), 'host');
  assert.equal(storage.getItem(`enabled:${one}`), '1');
});

test('sequential unconsumed dead starts progress suspect to accused via clock-free causality', async () => {
  const [one] = plugins;

  // 1. Same-tab sequential unconsumed dead starts (inserted out of order).
  {
    const files = disk();
    const frozen = { ...start({ onStack: true }, [one]), frozen: 20 };
    files.files.set('w2', {
      start: { ...frozen, previous: 'w1' },
      open: false,
    });
    files.files.set('w1', { start: frozen, open: false });
    const { guard } = await open(files);
    assert.equal(guard.keepsOff(one, 'sha256:one'), 'accused');
    assert.equal(files.saved.state.failed, 0);
  }

  // 2. Cross-window sequential freezes linked by clock-free OPFS `after` causality,
  // even when wall-clock time jumps backward by an hour.
  {
    const realNow = Date.now;
    let fakeNow = 10_000_000;
    Date.now = () => fakeNow;
    try {
      const files = disk();
      files.files.set('boot2', {
        start: {
          ...start({ onStack: true }, [one]),
          frozen: 20,
          after: ['boot1'],
        },
        open: false,
      });
      fakeNow -= 3_600_000;
      files.files.set('boot1', {
        start: {
          ...start({ onStack: true }, [one]),
          frozen: 20,
        },
        open: false,
      });
      const { guard } = await open(files);
      assert.equal(guard.keepsOff(one, 'sha256:one'), 'accused');
      assert.equal(files.saved.state.failed, 0);
    } finally {
      Date.now = realNow;
    }
  }

  // 3. Three sequential unconsumed dead starts do not re-suspect after accusing.
  {
    const files = disk();
    const frozen = { ...start({ onStack: true }, [one]), frozen: 20 };
    files.files.set('w1', { start: frozen, open: false });
    files.files.set('w2', { start: { ...frozen, after: ['w1'] }, open: false });
    files.files.set('w3', {
      start: { ...frozen, after: ['w1', 'w2'] },
      open: false,
    });
    const { guard } = await open(files);
    assert.equal(guard.keepsOff(one, 'sha256:one'), 'accused');
    assert.deepEqual(files.saved.state.suspects, {});
    assert.equal(files.saved.state.failed, 0);
  }

  // 4. Concurrent frozen windows (no previous / after link) still count once even under forward clock jump.
  {
    const realNow = Date.now;
    let fakeNow = 10_000_000;
    Date.now = () => fakeNow;
    try {
      const files = disk();
      files.files.set('win1', {
        start: { ...start({ onStack: true }, [one]), frozen: 20 },
        open: false,
      });
      fakeNow += 3_600_000;
      files.files.set('win2', {
        start: { ...start({ onStack: true }, [one]), frozen: 20 },
        open: false,
      });
      const { guard } = await open(files);
      assert.equal(guard.keepsOff(one, 'sha256:one'), undefined);
      assert.equal(files.saved.state.failed, 2);
    } finally {
      Date.now = realNow;
    }
  }
});
