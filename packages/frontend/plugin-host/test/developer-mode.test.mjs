import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { Window } from 'happy-dom';

import { catalogEntry } from './catalog-fixture.mjs';
import { createDevice } from './device-fixture.mjs';
import { id } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const root = 'https://developer.test/web/plugins/';
const devRoot = 'http://127.0.0.1:8791/token/';
const developerKey = 'extensions:alice:developer';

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

async function until(check) {
  for (let i = 0; i < 400; i++) {
    if (await check()) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail('timed out');
}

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
  });
  const dev = { build: undefined, time: 0, down: false, requests: [] };
  dev.publish = (version, changes) => {
    dev.build = files(version, changes);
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
      return Response.json([catalogEntry(id, dev.build)]);
    }
    if (pathname === '/token/revision.json') {
      return Response.json({ time: dev.time, id });
    }
    const file = dev.build[pathname.slice(`/token/${id}/`.length)];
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

/** Run the watcher of one start, and count the reloads it asks for. */
function watch(context, { host, developer }) {
  let reloads = 0;
  host.unsavedWork.reload = async () => void reloads++;
  const watcher = context.developer.watchDeveloper(
    host,
    host.storage,
    developer,
    { interval: 5 }
  );
  watchers.push(watcher);
  return {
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
  const button = label =>
    [...context.window.document.querySelectorAll('button')].find(node =>
      label.test(node.textContent)
    );
  await until(() => button(/developer\.review$|^Review$/));
  button(/developer\.review$|^Review$/).click();
  await until(() => button(/developer\.load$|^Load$/));
  button(/developer\.load$|^Load$/).click();
  await until(() => started.host.entries.get(id).manifest.version === '2.1.0');
  assert.equal(started.host.entries.get(id).status, 'active');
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
