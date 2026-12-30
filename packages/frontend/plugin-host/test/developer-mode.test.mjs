import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { Window } from 'happy-dom';

import { catalogEntry } from './catalog-fixture.mjs';
import { createDevice } from './device-fixture.mjs';
import { id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { until } from './until.mjs';

const root = 'https://developer.test/web/plugins/';
const devRoot = 'http://127.0.0.1:8791/token/';
const developerKey = 'extensions:alice:developer';
const other = 'org.example.other';

const files = (version, changes = {}) => ({
  'affine-plugin.json': JSON.stringify({
    id,
    version,
    name: 'Developed',
    sdkVersion: '1.0.0',
    tier: 'stable',
    platforms: ['web'],
    main: 'dist/renderer.js',
    activation: ['onStartup'],
    ...changes,
  }),
  'dist/renderer.js': `export const version = '${version}'`,
});

const watchers = [];
// Also after a failure, or their timers keep the process running.
afterEach(() => watchers.splice(0).forEach(watcher => watcher.dispose()));

/**
 * A device with version 1.0.0 approved from its catalog, and a developer server
 * on the same device.
 */
async function setup({ plugin = {} } = {}) {
  const window = new Window();
  const device = createDevice(root, {
    BUILD_CONFIG: { debug: false },
    document: window.document,
    window,
    getComputedStyle: window.getComputedStyle.bind(window),
    MutationObserver: window.MutationObserver,
    HTMLElement: window.HTMLElement,
    // Read by a drag library that the host now bundles.
    Image: window.Image,
  });
  const dev = { builds: {}, time: 0, down: false, requests: [] };
  dev.publish = (version, changes) => {
    dev.builds[id] = files(version, changes);
    dev.time++;
  };
  /** A second plugin, as `dev --serve --with` adds one. */
  dev.publishOther = (version, changes) => {
    dev.builds[other] = files(version, {
      id: other,
      name: 'Other',
      ...changes,
    });
    dev.time++;
  };
  device.respond = url => {
    if (!url.startsWith('http:')) {
      return null;
    }
    dev.requests.push(url);
    if (dev.down) {
      throw new TypeError('Failed to fetch');
    }
    const { pathname } = new URL(url);
    if (pathname === '/token/index.json') {
      return Response.json(
        Object.entries(dev.builds).map(entry => catalogEntry(...entry))
      );
    }
    if (pathname === '/token/revision.json') {
      return Response.json({ time: dev.time, id });
    }
    const [, , plugin, ...path] = pathname.split('/');
    const file = dev.builds[plugin]?.[path.join('/')];
    return file === undefined
      ? new Response(null, { status: 404 })
      : new Response(file);
  };

  const log = [];
  const module = {
    activate() {
      log.push('activate');
    },
    ...plugin,
  };
  const mocks = { 'data:text/javascript,export {}': module };
  // The renderer that the fake server serves cannot be imported in Node.
  const load = path =>
    loadModule(path, device.globals, mocks, {
      supported: { 'dynamic-import': false },
    });
  const api = await load('../src/startup.ts');
  const developer = await load('../src/dev-mode.ts');
  const { Host } = await load('../src/host.ts');

  device.publish(id, '1.0.0');
  device.release(id, '1.0.0', { activation: ['onStartup'] });
  device.select(root);
  const installed = () => device.approved(id);

  async function start() {
    const storage = api.accountStorage();
    storage.setAccount('alice');
    const host = new Host({
      version: '0.27.5',
      platform: 'web',
      page: (await import('./host-fixture.mjs')).page(),
      modules: {},
      storage,
      setEnabled: async (pluginId, enabled, source) =>
        api.setSourceEnabled(storage, pluginId, enabled, source),
    });
    const found = await developer.withDeveloper(
      await api.discoverSources('web', storage, host.errors, {
        version: '0.27.5',
      }),
      storage,
      host.errors
    );
    host.account = found.account;
    host.server = found.server;
    await host.load(found.sources, found.withdrawn);
    await host.start();
    await host.maintained;
    host.guard.leave();
    return { host, developer: found.developer, entry: host.entries.get(id) };
  }

  /** Approve the installed version, as the user does in Settings. */
  async function install() {
    const { host } = await start();
    await host.enable(id, true);
    log.length = 0;
  }

  /** Connect to the developer server and approve everything it lists. */
  async function connect(host, answer = sources => sources) {
    const shown = [];
    const connected = await developer.connectDeveloper(
      host,
      devRoot,
      async (_, __, sources) => {
        shown.push(sources.map(source => source.manifest.version));
        return answer(sources.map(source => source.manifest.id));
      }
    );
    return { connected, shown };
  }

  return {
    window,
    device,
    dev,
    developer,
    log,
    start,
    install,
    connect,
    installed,
  };
}

function runs({ host }, version) {
  const { manifest, status } = host.entries.get(id);
  return manifest.version === version && status === 'active';
}

/**
 * Run the watcher of one start, and count the reloads it asks for. With `keep`,
 * the user chooses to keep unsaved work.
 */
function watch(context, { host, developer }) {
  let reloads = 0;
  const answer = { keep: false };
  host.unsavedWork.reload = async () => {
    reloads++;
    return !answer.keep;
  };
  const watcher = context.developer.watchDeveloper(
    host,
    host.storage,
    developer,
    { interval: 5 }
  );
  watchers.push(watcher);
  return {
    answer,
    reloads: () => reloads,
    banner: () =>
      context.window.document.querySelector('.ext-developer [role=status]')
        ?.textContent,
  };
}

test('only addresses on this device are developer servers', async () => {
  const { loopbackRoot } = await loadModule('../src/dev-mode.ts', {});
  for (const [address, expected] of [
    ['http://localhost:8791', 'http://localhost:8791/'],
    ['http://127.0.0.1:8791/token/', 'http://127.0.0.1:8791/token/'],
    ['http://127.0.0.1:8791/token/index.json', 'http://127.0.0.1:8791/token/'],
    ['http://[::1]:8791/a', 'http://[::1]:8791/a/'],
    ['HTTP://LocalHost/a', 'http://localhost/a/'],
  ]) {
    assert.equal(loopbackRoot(address), expected, address);
  }
  for (const address of [
    'http://192.168.1.10:8791/',
    'http://10.0.2.2/',
    'http://0.0.0.0/',
    'http://localhost.example.com/',
    'http://127.0.0.1.example.com/',
    'http://127.0.0.1@example.com/',
    'http://user@localhost/',
    'http://example.com/#@localhost',
    'http://example.com\\@localhost/',
    'http://2130706433/',
    'http://127.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://localhost/?key=1',
    'https://localhost/',
    'file:///tmp/plugins/',
    'localhost:8791',
    '',
  ]) {
    assert.equal(loopbackRoot(address), undefined, address);
  }
});

test('without developer mode nothing is asked of this device', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  // A saved address elsewhere is ignored, however it got there.
  context.device.globals.localStorage.setItem(
    developerKey,
    JSON.stringify({ root: 'http://192.168.1.10/', plugins: {} })
  );
  const { entry, developer } = await context.start();
  assert.equal(entry.manifest.version, '1.0.0');
  assert.equal(developer, undefined);
  assert.deepEqual(context.dev.requests, []);
});

test('connecting needs a loopback address and the approval of the user', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  const { host } = await context.start();

  await assert.rejects(
    context.developer.connectDeveloper(host, 'http://192.168.1.10:8791/'),
    /localhost|developer\.invalid/
  );
  assert.deepEqual(context.dev.requests, []);

  const declined = await context.connect(host, () => undefined);
  assert.deepEqual(declined, { connected: false, shown: [['2.0.0']] });
  assert.equal(host.storage.getItem('developer'), null);
  assert.equal((await context.start()).entry.manifest.version, '1.0.0');
});

test('a server that does not answer is named', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  const { host } = await context.start();
  context.dev.down = true;
  await assert.rejects(
    context.connect(host),
    /developer\.unreachable|Could not reach/
  );
  assert.equal(host.storage.getItem('developer'), null);
});

test('a developer build replaces the installed one and leaves no trace', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  const approval = context.installed();
  const saved = await context.device.keys('');

  assert.equal(
    (await context.connect((await context.start()).host)).connected,
    true
  );
  const { entry, host } = await context.start();
  assert.equal(entry.manifest.version, '2.0.0');
  assert.equal(entry.status, 'active');
  assert.equal(entry.source.development, true);
  assert.equal(context.installed(), approval);
  assert.deepEqual(await context.device.keys('http:'), []);
  await assert.rejects(host.removeCatalogPlugin(id), /developer mode/i);

  // Turning it off concerns the developer build only.
  await host.enable(id, false);
  assert.equal(context.installed(), approval);
  assert.equal((await context.start()).entry.status, 'disabled');
  await host.enable(id, true);
  assert.equal(context.installed(), approval);

  context.developer.writeDeveloper(host.storage);
  const after = await context.start();
  assert.equal(after.entry.manifest.version, '1.0.0');
  assert.equal(after.entry.status, 'active');
  assert.equal(context.installed(), approval);
  assert.deepEqual((await context.device.keys('')).sort(), saved.sort());
});

test('a new build replaces the running one without a reload or a question', async () => {
  const context = await setup();
  context.dev.publish('2.0.0', { capabilities: ['storage'] });
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads, banner } = watch(context, started);
  assert.match(banner(), /developer\.banner|Developed/);
  const before = started.entry.source.approval;
  context.log.length = 0;

  context.dev.publish('2.0.1', { capabilities: ['storage'] });
  await until(() => context.log.includes('activate'));
  const entry = started.host.entries.get(id);
  assert.equal(entry.manifest.version, '2.0.1');
  assert.notEqual(entry.source.approval, before);
  assert.equal(entry.status, 'active');

  // Less access needs no question either.
  context.dev.publish('2.0.2');
  await until(() => started.host.entries.get(id).manifest.version === '2.0.2');
  assert.equal(reloads(), 0);
});

test('more access waits for the user', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);

  context.dev.publish('2.1.0', {
    capabilities: ['net'],
    hosts: ['api.example.com'],
  });
  await until(
    () =>
      context.window.document.body.textContent.includes('developer.access') ||
      context.window.document.body.textContent.includes('more access')
  );
  assert.equal(started.host.entries.get(id).manifest.version, '2.0.0');
  assert.equal(reloads(), 0);
  watchers.pop().dispose();

  // The next start does not run it either.
  const next = await context.start();
  assert.equal(next.entry.manifest.version, '2.1.0');
  assert.equal(next.entry.status, 'disabled');
  assert.equal(next.entry.source.installed, false);

  await next.host.enable(id, true);
  assert.equal(next.entry.status, 'active');
  assert.equal((await context.start()).entry.status, 'active');
});

test('a new plugin on the server is offered, not loaded or reloaded for', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);
  // As if the server had not listed it when the page started.
  started.host.entries.delete(id);
  const decisions = JSON.parse(
    context.device.globals.localStorage.getItem(developerKey)
  );
  context.device.globals.localStorage.setItem(
    developerKey,
    JSON.stringify({ ...decisions, plugins: {} })
  );
  context.log.length = 0;
  context.dev.publish('2.0.1');
  await until(() =>
    /developer\.access|more access/.test(
      context.window.document.body.textContent
    )
  );
  assert.equal(reloads(), 0);
  assert.deepEqual(context.log, []);
});

test('approving more access in the notice replaces the running build', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);

  context.dev.publish('2.1.0', { capabilities: ['storage'] });
  await loadFromNotice(context);
  await until(() => runs(started, '2.1.0'));
  assert.equal(reloads(), 0);
});

test('leaving in the banner or in another window reloads', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);

  const here = watch(context, await context.start());
  context.window.document.querySelector('.ext-developer button').click();
  await until(() => here.reloads() === 1);
  assert.equal(context.device.globals.localStorage.getItem(developerKey), null);

  await context.connect((await context.start()).host);
  const other = watch(context, await context.start());
  context.device.globals.localStorage.removeItem(developerKey);
  await until(() => other.reloads() === 1);
});

test('without the server the installed version runs until it answers', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  context.dev.down = true;

  const started = await context.start();
  assert.equal(started.entry.manifest.version, '1.0.0');
  assert.equal(started.entry.status, 'active');
  assert.ok(
    started.host.errors.some(error => /nothing was loaded/.test(error))
  );
  const { reloads, banner } = watch(context, started);
  assert.match(banner(), /developer\.offline|does not answer/);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(reloads(), 0);
  context.dev.down = false;
  await until(() => reloads() === 1);
});

test('a failing developer build is never switched off for good', async () => {
  let broken = false;
  const context = await setup({
    plugin: {
      activate() {
        if (broken) {
          throw new Error('broken build');
        }
      },
    },
  });
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  broken = true;
  for (let start = 0; start < 4; start++) {
    assert.equal((await context.start()).entry.status, 'failed');
  }
  broken = false;
  const { entry, host } = await context.start();
  assert.equal(entry.status, 'active');
  // What the catalog lists says nothing about a developer build.
  await host.checkForUpdates();
  assert.equal(host.published.size, 0);
});

test('a fixed build restarts a plugin that had failed', async () => {
  let broken = true;
  const context = await setup({
    plugin: {
      activate() {
        if (broken) {
          throw new Error('broken build');
        }
      },
    },
  });
  broken = false;
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  broken = true;
  const started = await context.start();
  assert.equal(started.entry.status, 'failed');
  const { reloads } = watch(context, started);
  broken = false;
  context.dev.publish('2.0.1');
  await until(() => started.host.entries.get(id).status === 'active');
  assert.equal(reloads(), 0);
});

test('a build that holds on to the editor reloads the page', async () => {
  const context = await setup({ plugin: { configure() {} } });
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);
  context.dev.publish('2.0.1');
  await until(() => reloads() === 1);
  assert.equal(started.host.entries.get(id).manifest.version, '2.0.0');
});

const button = (context, label) =>
  [...context.window.document.querySelectorAll('button')].find(node =>
    label.test(node.textContent)
  );

// The screen reader's copy of a notice stays after the notice is gone.
const offered = context =>
  /developer\.access|more access/.test(
    context.window.document.querySelector('.ext-toast-list')?.textContent ?? ''
  );

async function loadFromNotice(context) {
  const review = /developer\.review$|^Review$/;
  const load = /developer\.load$|^Load$/;
  await until(() => button(context, review));
  button(context, review).click();
  await until(() => button(context, load));
  button(context, load).click();
}

/** For a watcher that stopped, or is about to. */
const pause = () => new Promise(resolve => setTimeout(resolve, 40));

/** Wait until the watcher has followed the server for two whole rounds. */
async function rounds({ dev }) {
  const asked = () =>
    dev.requests.filter(url => url.endsWith('/revision.json')).length;
  // One can be under way now, and the last one only shows that two are over.
  const end = asked() + 4;
  await until(() => asked() >= end);
}

test('advice for the author is given once, and in developer mode only', async t => {
  const context = await setup();
  context.dev.publish('2.0.0');
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host, () => [other]);
  const { entry, host } = await context.start();
  const warn = t.mock.method(console, 'warn', () => {});
  for (const { lifetime } of [entry, host.entries.get(other)]) {
    lifetime.advise('Give the list `refresh`.');
    lifetime.advise('Give the list `refresh`.');
  }
  assert.deepEqual(
    warn.mock.calls.map(call => call.arguments),
    [[`[${other} 1.0.0] Give the list \`refresh\`.`]]
  );
});

test('an installed plugin that the user left out keeps running', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host, () => [other]);

  const started = await context.start();
  assert.equal(started.entry.manifest.version, '1.0.0');
  assert.equal(started.entry.status, 'active');
  assert.ok(!started.entry.source.development);
  assert.equal(started.host.entries.get(other).source.development, true);
  assert.equal(started.host.entries.get(other).status, 'active');

  const { reloads } = watch(context, started);
  context.dev.publish('2.0.1');
  context.dev.publishOther('1.0.1');
  await until(
    () => started.host.entries.get(other).manifest.version === '1.0.1'
  );
  await rounds(context);
  assert.equal(started.host.entries.get(id).manifest.version, '1.0.0');
  assert.equal(started.host.entries.get(id).status, 'active');
  assert.equal(reloads(), 0);
  assert.equal(offered(context), false);
});

test('an installed plugin that the server adds later runs until it is loaded', async () => {
  const context = await setup();
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const before = watch(context, await context.start());
  context.dev.publish('5.0.0');
  await until(() => offered(context));
  await rounds(context);
  assert.equal(before.reloads(), 0);
  watchers.pop().dispose();
  context.window.document.body.replaceChildren();

  // The next start offers it too, and the installed version runs.
  const started = await context.start();
  assert.equal(started.entry.manifest.version, '1.0.0');
  assert.equal(started.entry.status, 'active');
  const { reloads } = watch(context, started);
  await until(() => offered(context));
  assert.equal(reloads(), 0);

  await loadFromNotice(context);
  await until(() => reloads() === 1);
  const next = await context.start();
  assert.equal(next.entry.manifest.version, '5.0.0');
  assert.equal(next.entry.status, 'active');
});

test('a build that waits for review at the start says so', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  context.dev.publish('2.1.0', { capabilities: ['storage'] });

  const started = await context.start();
  assert.equal(started.entry.status, 'disabled');
  const { reloads, banner } = watch(context, started);
  await until(() => offered(context));
  assert.doesNotMatch(banner(), /developer\.banner|Developed/);

  await loadFromNotice(context);
  await until(() => runs(started, '2.1.0'));
  assert.equal(reloads(), 0);
  await until(() => /developer\.banner|Developed/.test(banner()));
});

test('keeping unsaved work does not end the dev loop', async () => {
  const context = await setup({ plugin: { configure() {} } });
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const { answer, reloads } = watch(context, await context.start());
  answer.keep = true;
  context.dev.publish('2.0.1');
  await until(() => reloads() === 1);
  await rounds(context);
  // Asked once for each build, not once a round.
  assert.equal(reloads(), 1);
  answer.keep = false;
  context.dev.publish('2.0.2');
  await until(() => reloads() === 2);
});

test('keeping unsaved work when the server returns asks again later', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  context.dev.down = true;
  const { answer, reloads } = watch(context, await context.start());
  answer.keep = true;
  context.dev.down = false;
  await until(() => reloads() === 1);
  await rounds(context);
  assert.equal(reloads(), 1);
  context.dev.publish('2.0.1');
  await until(() => reloads() === 2);
});

test('keeping unsaved work on leaving asks once and leaves a way out', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const { answer, reloads } = watch(context, await context.start());
  answer.keep = true;
  context.window.document.querySelector('.ext-developer button').click();
  await until(() => reloads() === 1);
  await pause();
  assert.equal(reloads(), 1);
  context.window.document.querySelector('.ext-developer button').click();
  await until(() => reloads() === 2);
});

/**
 * A plugin that the user left out keeps the installed version running, so
 * loading it later takes a new page.
 */
async function leftOut() {
  const context = await setup();
  context.dev.publish('2.0.0');
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host, () => [other]);
  const started = await context.start();
  return { context, started, ...watch(context, started) };
}

test('keeping unsaved work after connecting again in Settings asks once', async () => {
  const { context, started, answer, reloads } = await leftOut();
  answer.keep = true;
  await context.connect(started.host);
  // As Settings does after a connection.
  await started.host.unsavedWork.reload();
  await rounds(context);
  assert.equal(reloads(), 1);
  // Another answer about the same builds is no reason to ask again.
  await started.host.enable(other, false);
  await rounds(context);
  assert.equal(reloads(), 1);
  context.dev.publish('2.0.1');
  await until(() => reloads() === 2);
});

test('an answer right after connecting again in Settings asks no second time', async () => {
  const { context, started, answer, reloads } = await leftOut();
  answer.keep = true;
  await context.connect(started.host);
  await started.host.unsavedWork.reload();
  // Before the watcher has seen the connection.
  await started.host.enable(other, false);
  await rounds(context);
  assert.equal(reloads(), 1);
  context.dev.publish('2.0.1');
  await until(() => reloads() === 2);
});

for (const [name, change] of [
  [
    'leaving in Settings',
    (context, host) => context.developer.leaveDeveloper(host),
  ],
  [
    'connecting to another server in Settings',
    (context, host) =>
      context.developer.connectDeveloper(
        host,
        'http://localhost:8791/token/',
        async (_, __, sources) => sources.map(source => source.manifest.id)
      ),
  ],
]) {
  test(`keeping unsaved work after ${name} asks once`, async () => {
    const { context, started, answer, reloads, banner } = await leftOut();
    answer.keep = true;
    await change(context, started.host);
    await started.host.unsavedWork.reload();
    await pause();
    assert.equal(reloads(), 1);
    // The old server is no longer followed.
    const shown = banner();
    context.dev.down = true;
    await pause();
    assert.equal(banner(), shown);
    // The way out stays.
    context.window.document.querySelector('.ext-developer button').click();
    await until(() => reloads() === 2);
  });
}

test('leaving or connecting in another window still asks about the page', async () => {
  const { context, started, reloads } = await leftOut();
  context.developer.writeDeveloper(started.host.storage);
  await until(() => reloads() === 1);
});

test('a build that needs the internals tier waits for a new page', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);
  context.log.length = 0;
  context.dev.publish('2.1.0', {
    tier: 'internals',
    engines: { affine: '>=0.27.0' },
  });
  await loadFromNotice(context);
  await until(() => reloads() === 1);
  assert.equal(started.host.entries.get(id).manifest.version, '2.0.0');
  assert.deepEqual(context.log, []);
});

const decline = /developer\.decline$|^Don't ask again$/;

async function answerNotice(context, label) {
  const review = /developer\.review$|^Review$/;
  await until(() => button(context, review));
  button(context, review).click();
  await until(() => button(context, label));
  button(context, label).click();
  await until(() => !button(context, label));
}

/** Forget the notices, so that only a new one counts. */
const clear = context => context.window.document.body.replaceChildren();

test('a new plugin that the user refuses is not offered again', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);
  context.dev.publishOther('1.0.0');

  // Closing the dialog answers nothing.
  await answerNotice(context, /^Cancel$/);
  context.dev.publishOther('1.0.1');
  await answerNotice(context, decline);
  await rounds(context);
  assert.equal(offered(context), false);
  context.dev.publishOther('1.0.2');
  context.dev.publish('2.0.1');
  await until(() => runs(started, '2.0.1'));
  await rounds(context);
  assert.equal(offered(context), false);
  assert.equal(reloads(), 0);
  watchers.pop().dispose();
  clear(context);

  const next = await context.start();
  watch(context, next);
  await rounds(context);
  assert.equal(offered(context), false);
  assert.notEqual(next.host.entries.get(other)?.status, 'active');
});

test('refused access stays quiet until the build wants something else', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { reloads } = watch(context, started);

  context.dev.publish('2.1.0', { capabilities: ['storage'] });
  await answerNotice(context, decline);
  await rounds(context);
  context.dev.publish('2.1.1', { capabilities: ['storage'] });
  await rounds(context);
  assert.equal(offered(context), false);
  // The build that the user approved goes on.
  assert.ok(runs(started, '2.0.0'));
  assert.equal(reloads(), 0);

  context.dev.publish('2.2.0', {
    capabilities: ['storage', 'net'],
    hosts: ['api.example.com'],
  });
  await until(() => offered(context));
  await loadFromNotice(context);
  await until(() => runs(started, '2.2.0'));
});

test('a refused request brings the installed version back at the next start', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  watch(context, started);
  context.dev.publish('2.1.0', { capabilities: ['storage'] });
  await answerNotice(context, decline);
  watchers.pop().dispose();
  clear(context);

  // The server has no other build, so the approved one is gone with the page.
  const next = await context.start();
  assert.ok(runs(next, '1.0.0'));
  assert.ok(!next.entry.source.development);
  const { reloads, banner } = watch(context, next);
  await rounds(context);
  assert.equal(offered(context), false);
  assert.equal(reloads(), 0);
  assert.doesNotMatch(banner(), /developer\.banner|Developed/);

  // A build within what was approved comes back.
  context.dev.publish('2.1.1');
  await until(() => reloads() === 1);
  watchers.pop().dispose();
  const after = await context.start();
  assert.ok(runs(after, '2.1.1'));
  assert.equal(after.entry.source.development, true);
});

test('a plugin left unticked in a load is not refused', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  watch(context, started);
  context.dev.publish('2.1.0', { capabilities: ['storage'] });
  context.dev.publishOther('1.1.0', { capabilities: ['storage'] });

  const load = /developer\.load$|^Load$/;
  const both = () =>
    context.window.document.querySelectorAll('input[type=checkbox]');
  const review = /developer\.review$|^Review$/;
  await until(() => button(context, review));
  button(context, review).click();
  await until(() => both().length === 2);
  [...both()]
    .find(box => box.parentElement.textContent.includes('Developed'))
    .click();
  button(context, load).click();
  await until(
    () => started.host.entries.get(other).manifest.version === '1.1.0'
  );
  // Still undecided, so it is asked for again.
  await until(() => offered(context));
  watchers.pop().dispose();
  clear(context);

  const next = await context.start();
  watch(context, next);
  await until(() => offered(context));
  await loadFromNotice(context);
  await until(() => runs(next, '2.1.0'));
});

/** A pending build that asks for more, and the user's way to approve it. */
async function pending() {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  context.dev.publish('2.1.0', { capabilities: ['storage'] });
  return context;
}

test('approving in Settings withdraws the notice', async () => {
  const context = await pending();
  const started = await context.start();
  const { reloads } = watch(context, started);
  await until(() => offered(context));

  await started.host.enable(id, true);
  await until(() => !offered(context));
  assert.ok(runs(started, '2.1.0'));
  assert.equal(reloads(), 0);
});

test('a refusal from an older dialog does not undo an approval', async () => {
  const context = await pending();
  const started = await context.start();
  const { reloads } = watch(context, started);
  const review = /developer\.review$|^Review$/;
  await until(() => button(context, review));
  button(context, review).click();
  await until(() => button(context, decline));
  // Approved elsewhere, such as in another window, while the dialog is open.
  await started.host.enable(id, true);
  button(context, decline).click();
  context.dev.publish('2.1.1', { capabilities: ['storage'] });
  await until(() => runs(started, '2.1.1'));
  await rounds(context);
  assert.equal(reloads(), 0);
  watchers.pop().dispose();
  clear(context);

  const next = await context.start();
  assert.ok(runs(next, '2.1.1'));
  assert.equal(next.entry.source.development, true);
});

test('refusing a build that waited at the start brings the installed version back', async () => {
  const context = await pending();
  const started = await context.start();
  assert.equal(started.entry.status, 'disabled');
  const { answer, reloads } = watch(context, started);
  answer.keep = true;
  await answerNotice(context, decline);
  await until(() => reloads() === 1);
  await rounds(context);
  // Asked once. The next build asks again.
  assert.equal(reloads(), 1);
  answer.keep = false;
  context.dev.publish('2.1.1', { capabilities: ['storage'] });
  await until(() => reloads() === 2);
  watchers.pop().dispose();
  clear(context);

  const next = await context.start();
  assert.ok(runs(next, '1.0.0'));
  const after = watch(context, next);
  await rounds(context);
  assert.equal(after.reloads(), 0);
  assert.equal(offered(context), false);
});

test('a kept refusal is not asked about again at another setting', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  context.dev.publishOther('1.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  context.dev.publish('2.1.0', { capabilities: ['storage'] });

  const started = await context.start();
  const { answer, reloads } = watch(context, started);
  answer.keep = true;
  await answerNotice(context, decline);
  await until(() => reloads() === 1);
  await started.host.enable(other, false);
  await rounds(context);
  await started.host.enable(other, true);
  await rounds(context);
  assert.equal(reloads(), 1);
});

/** As Settings does it: off, then on again. */
async function turnOffAndOn(context, { host }, between) {
  await host.enable(id, false);
  await rounds(context);
  between?.();
  await host.applyChanges(
    host.proposeChanges([{ id, update: false, enable: true }])
  );
}

test('loading a build again after withdrawing it asks about the page again', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { answer, reloads } = watch(context, started);
  answer.keep = true;
  context.dev.publish('2.1.0', {
    tier: 'internals',
    engines: { affine: '>=0.27.0' },
  });
  await loadFromNotice(context);
  await until(() => reloads() === 1);
  // Turning it on approves only what the running build asks for.
  clear(context);
  await turnOffAndOn(context, started);
  await until(() => offered(context));
  assert.equal(reloads(), 1);
  answer.keep = false;
  await loadFromNotice(context);
  await until(() => reloads() === 2);
});

test('turning a plugin on again asks about the page again', async () => {
  const context = await setup();
  context.dev.publish('2.0.0');
  await context.install();
  await context.connect((await context.start()).host);
  const started = await context.start();
  const { answer, reloads } = watch(context, started);
  answer.keep = true;
  // New blocks need a new page, and no new access.
  context.dev.publish('2.1.0', {
    contributes: { blockFlavours: [`${id}:card`] },
  });
  await until(() => reloads() === 1);
  await turnOffAndOn(context, started, () => {
    // Turning it off is no reason to ask.
    assert.equal(reloads(), 1);
    answer.keep = false;
  });
  await until(() => reloads() === 2);
  await rounds(context);
  assert.equal(reloads(), 2);
});

const blocks = {
  contributes: { blockFlavours: [`${other}:card`] },
};

for (const [name, decision] of [
  ['left out', { access: [], left: true }],
  ['turned off', { access: [], off: true }],
]) {
  test(`a build of a ${name} plugin with blocks does not reload`, async () => {
    const context = await setup();
    context.dev.publish('2.0.0');
    context.dev.publishOther('1.0.0', blocks);
    await context.install();
    await context.connect((await context.start()).host);
    const saved = JSON.parse(
      context.device.globals.localStorage.getItem(developerKey)
    );
    saved.plugins[other] = decision;
    context.device.globals.localStorage.setItem(
      developerKey,
      JSON.stringify(saved)
    );

    const started = await context.start();
    assert.equal(started.host.entries.get(other).status, 'disabled');
    const { reloads } = watch(context, started);
    context.dev.publish('2.0.1');
    context.dev.publishOther('1.0.1', blocks);
    await until(
      () => started.host.entries.get(other).manifest.version === '1.0.1'
    );
    await until(() => runs(started, '2.0.1'));
    await rounds(context);
    assert.equal(started.host.entries.get(other).status, 'disabled');
    assert.equal(reloads(), 0);
  });
}
