import assert from 'node:assert/strict';
import { test } from 'node:test';

import { memory, page as createPage } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const { BootGuard, maxCrashes, maxInterrupted } = await loadModule(
  '../src/boot-guard.ts'
);

/*
 * Every way in which a start can end, what the next start can know about it,
 * and what follows if it happens again and again.
 *
 * `on`: the plugin starts. `off`: it is switched off, because it did this.
 * `ask`: the app starts without it, and the user decides.
 */
const desktop = { crashes: {} };
const web = {};
const never = ['on', Infinity];
/** Not before the app has failed to start this often in a row. */
const backstop = ['ask', maxInterrupted];
const table = [
  // The app was ended from outside.
  [
    'desktop: power failure, or the app was killed',
    { ...desktop, seen: 'running' },
    backstop,
    backstop,
  ],
  [
    'desktop: the same while plugin code was running',
    { ...desktop, seen: 'running', marker: { onStack: true } },
    backstop,
    backstop,
  ],
  [
    'desktop: the page was killed first, by a shutdown',
    { ...desktop, seen: 'running', marker: { late: true } },
    backstop,
    backstop,
  ],
  [
    'desktop: power failure before anything was saved',
    { ...desktop },
    ['ask', 4],
    ['ask', 4],
  ],
  [
    'desktop: only the page was killed, as without memory',
    { crashes: 'killed', seen: 'running' },
    ['ask', 4],
    ['ask', 4],
  ],
  // The user or the app closed the page, and it could say so.
  ['closed, hidden or left', { markers: null }, never, never],
  // The storage on the disk can be a minute old when a browser is killed.
  [
    'killed after the start was over',
    { ...web, seen: 'idle', marker: { late: true } },
    never,
    never,
  ],
  [
    'web: a freeze in an editor setup after it',
    { ...web, seen: 'idle', marker: { onStack: true } },
    ['off', 2],
    ['off', 2],
  ],
  // Something in the page went wrong. Of several plugins, nobody knows which.
  [
    'desktop: a freeze, then killed',
    { ...desktop, seen: 'frozen' },
    ['off', 2],
    ['ask', 4],
  ],
  [
    'desktop: a freeze in plugin code, then killed',
    { ...desktop, seen: 'frozen', marker: { onStack: true } },
    ['off', 2],
    ['off', 2],
  ],
  [
    'desktop: a freeze of a moment, then killed',
    { ...desktop, seen: 'quiet' },
    ['ask', 4],
    ['ask', 4],
  ],
  [
    'desktop: the page crashed',
    { crashes: 'crashed', seen: 'running' },
    ['off', 2],
    ['ask', 4],
  ],
  [
    'desktop: the page crashed long after its start',
    { crashes: 'crashed', seen: 'running', marker: { late: true } },
    ['off', 2],
    ['ask', 4],
  ],
  [
    'web: a freeze, then the tab was closed',
    { ...web, seen: 'frozen' },
    ['off', 2],
    ['ask', 4],
  ],
  [
    'web: a freeze or crash, then the tab was loaded again',
    { ...web, seen: 'running', sameTab: true },
    ['off', 2],
    ['ask', 4],
  ],
  [
    'a plugin loaded the page again',
    { ...web, seen: 'running', marker: { reloaded: true } },
    ['off', 2],
    ['off', 2],
  ],
  // A browser does not say which of these it was.
  [
    'web: a crash, then another tab',
    { ...web, seen: 'running' },
    ['ask', 4],
    ['ask', 4],
  ],
  [
    'web: the browser was killed',
    { ...web, seen: 'running', marker: { late: true } },
    ['ask', 4],
    ['ask', 4],
  ],
  // Private windows and old browsers have no witness.
  [
    'no witness: a freeze in plugin code',
    { ...web, marker: { onStack: true } },
    ['off', 2],
    ['off', 2],
  ],
  [
    'no witness: a freeze after it',
    { ...web, marker: { late: true } },
    ['ask', 4],
    ['ask', 4],
  ],
];

const saw = pages => () => ({
  earlier: Promise.resolve(new Map(pages)),
  watch() {},
  tidy() {},
});
const plugins = ['org.example.one', 'org.example.two', 'org.example.three'];

/** End the start of these plugins that way, and look what the next does. */
async function launches(ids, how) {
  const storage = memory();
  const result = [];
  let previous;
  for (let start = 1; start <= maxInterrupted + 2; start++) {
    const stateOf = (guard, id) =>
      guard.crashes(id, 'sha256:one') < maxCrashes
        ? 'on'
        : guard.isUnclear(id)
          ? 'ask'
          : 'off';
    const guard = new BootGuard({
      storage,
      page: createPage({
        window: `w${start}`,
        previous,
        reloaded: !!how.sameTab,
        lateMs: 0,
        crashes:
          how.crashes &&
          (async () =>
            typeof how.crashes === 'string'
              ? { [previous]: how.crashes }
              : how.crashes),
        witness: saw(how.seen ? [[previous, how.seen]] : []),
      }),
    });
    await guard.open();
    const states = ids.map(id => stateOf(guard, id));
    result.push(states);
    // This start ends as well, while those that are on begin.
    const starting = ids.filter((_, index) => states[index] === 'on');
    const markers = starting.map((id, index) => [
      id,
      {
        phase: 'activate',
        approval: 'sha256:one',
        at: Date.now() - 1000,
        // Only one can run at a time, or ask for another page.
        ...(index ? {} : how.marker),
        ...(how.marker?.late ? { late: true } : {}),
      },
    ]);
    if (how.markers !== null && markers.length) {
      storage.setItem(
        `starting:w${start}`,
        JSON.stringify(Object.fromEntries(markers))
      );
    }
    previous = `w${start}`;
  }
  return result;
}

for (const [name, how, alone, among] of table) {
  test(`start ends: ${name}`, async () => {
    for (const [ids, [state, after]] of [
      [plugins.slice(0, 1), alone],
      [plugins, among],
    ]) {
      const seen = (await launches(ids, how)).map(states => states[0]);
      const expected = seen.map((_, index) => (index < after ? 'on' : state));
      assert.deepEqual(seen, expected, `${ids.length} plugins`);
    }
  });
}

test('a plugin is not blamed for what its neighbour does', async () => {
  const how = { seen: 'frozen', marker: { onStack: true } };
  const last = (await launches(plugins, how)).slice(0, 4);
  assert.deepEqual(
    last.map(([, two, three]) => [two, three]),
    last.map(() => ['on', 'on'])
  );
});

test('a start that settles ends the row of interrupted ones', async () => {
  const storage = memory();
  const id = plugins[0];
  let last;
  const open = async () => {
    const window = crypto.randomUUID();
    const guard = new BootGuard({
      storage,
      page: createPage({
        window,
        crashes: async () => ({}),
        witness: saw([[last, 'running']]),
      }),
    });
    last = window;
    await guard.open();
    return guard;
  };
  for (let round = 0; round < 3; round++) {
    for (let start = 1; start < maxInterrupted; start++) {
      const guard = await open();
      assert.equal(guard.crashes(id, 'sha256:one'), 0);
      assert.equal(guard.isSuspect(id), false);
      const markers = {
        [id]: { phase: 'load', approval: 'sha256:one', at: 0 },
      };
      storage.setItem(`starting:${last}`, JSON.stringify(markers));
    }
    const guard = await open();
    await guard.run(id, 'sha256:one', 'load', async () => {});
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(storage.keys(), []);
});

test('a computer that slept during a start froze nothing', async () => {
  const storage = memory();
  const id = plugins[0];
  const markers = { [id]: { phase: 'load', approval: 'sha256:one', at: 1 } };
  storage.setItem('starting:other', JSON.stringify(markers));
  for (const [seen, crashes] of [
    ['running', 0],
    ['frozen', 1],
  ]) {
    const guard = new BootGuard({
      storage,
      page: createPage({
        others: async () => new Set(['other']),
        witness: saw([['other', seen]]),
      }),
    });
    await guard.open();
    assert.equal(guard.crashes(id, 'sha256:one'), crashes, seen);
  }
});
