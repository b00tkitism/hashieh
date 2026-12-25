// Plugins that break the app, and people who close it, in real Electron:
//   xvfb-run -a node test/recovery-desktop.mjs
// The windows open and close as in the app's main process. The page has the
// real host, and the main process the real module that talks to it.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const id = 'org.example.broken';
const healthy = 'org.example.healthy';
/** How long after its start a plugin can be at fault. */
const settleMs = 10_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

if (process.versions.electron) {
  // Electron is not ready before this module has finished.
  void main(JSON.parse(process.env.RECOVERY));
} else {
  await launch();
}

/** One start of the app in the page, which is shown once it is ready. */
async function boot({ ids, phase, action }) {
  const { Host, reportPageWork } = await import('/host.js');
  const prefix = 'extensions:local:';
  const storage = {
    getItem: key => localStorage.getItem(prefix + key),
    setItem: (key, value) => localStorage.setItem(prefix + key, value),
    removeItem: key => localStorage.removeItem(prefix + key),
    keys: () =>
      Object.keys(localStorage)
        .filter(key => key.startsWith(prefix))
        .map(key => key.slice(prefix.length)),
  };
  const host = new Host({
    version: '0.27.5',
    platform: 'desktop',
    modules: {},
    storage,
    watchPage: page => window.__apis.watchPage(page),
  });
  host.unsavedWork.connectDesktop(reportPageWork);
  const report = () => {
    const { failed, suspects } = host.guard.state;
    window.test.status({
      visibility: document.visibilityState,
      statuses: Object.fromEntries(
        [...host.entries].map(([id, { status }]) => [id, status])
      ),
      failed,
      blamed: Object.keys(suspects),
    });
  };
  report();
  setInterval(report, 100);
  const run = {
    loop() {
      for (;;);
    },
    // Long enough for the main process to see that the page runs or not.
    'loop later': () =>
      void setTimeout(() => {
        for (;;);
      }, 1000),
    crash: () => window.test.crash(),
    'crash later': () => void setTimeout(() => window.test.crash(), 1000),
    'reload later': () => void setTimeout(() => location.reload(), 1000),
    wait: () => new Promise(resolve => setTimeout(resolve, 1500)),
    none() {},
  }[action];
  ids.forEach(id => storage.setItem(`enabled:${id}`, 'sha256:fixture'));
  const source = (id, phase, run) => ({
    installed: true,
    enabled: true,
    approval: 'sha256:fixture',
    assets: new Map(),
    base: `https://example.test/plugins/${id}/`,
    manifest: {
      id,
      version: '1.0.0',
      name: id,
      main: 'dist/renderer.js',
      tier: 'internals',
      engines: { affine: '^0.27' },
      platforms: ['desktop'],
      sdkVersion: '1.0.0',
      activation: ['onStartup'],
    },
    async load() {
      if (phase === 'load') {
        await run();
      }
      return phase === 'load' ? {} : { [phase]: run };
    },
  });
  await host.load(
    ids.map((id, index) => source(id, phase, index ? () => {} : run))
  );
  await host.start();
  // The app says so after its first layout.
  window.test.ready();
}

async function launch() {
  const { build } = await import('esbuild');
  const root = await mkdtemp(join(tmpdir(), 'plugin-recovery-desktop-'));
  const path = name => fileURLToPath(new URL(name, import.meta.url));
  const define = {
    'process.env.NODE_ENV': '"production"',
    BUILD_CONFIG: '{}',
  };
  const { outputFiles } = await build({
    stdin: {
      contents: `export { Host } from './host';
        export { reportPageWork } from './desktop-bridge';`,
      resolveDir: path('../src'),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    define,
  });
  const server = createServer((request, response) => {
    const script = request.url === '/host.js';
    response.setHeader(
      'content-type',
      script ? 'text/javascript' : 'text/html'
    );
    response.end(
      script
        ? outputFiles[0].text
        : `<!doctype html><title>Host</title><body><script type="module">
            (${boot})(await window.test.config());
          </script>`
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const electron = createRequire(import.meta.url)('electron');
  let profiles = 0;

  /** A person who starts the app on one device, again and again. */
  const device = () => {
    const data = join(root, `data-${++profiles}`);
    return async config => {
      const child = spawn(
        electron,
        ['--no-sandbox', '--disable-gpu', `--user-data-dir=${data}`, root],
        {
          stdio: ['ignore', 'pipe', 'inherit'],
          timeout: 60_000,
          // Its own group, so that all its processes can end at once.
          detached: true,
          env: { ...process.env, RECOVERY: JSON.stringify({ url, ...config }) },
        }
      );
      let output = '';
      child.stdout.on('data', data => {
        output += data;
        if (config.end === 'kill' && /^RESULT .*$/m.test(output)) {
          process.kill(-child.pid, 'SIGKILL');
        }
      });
      const [code, signal] = await once(child, 'close');
      if (config.end === 'kill') {
        assert.equal(signal, 'SIGKILL', output);
      } else {
        assert.equal(code, 0, output);
      }
      return JSON.parse(output.match(/^RESULT (.*)$/m)[1]);
    };
  };

  async function freezes(phase) {
    const start = device();
    const config = { ids: [id, healthy], phase, action: 'loop' };
    for (let launch = 1; launch <= 2; launch++) {
      const { frozen, visibility } = await start(config);
      assert(frozen, `${phase}: launch ${launch}`);
      // The guard once ignored pages in the background, which this one is. At
      // its second launch, a suspect only activates once the app is there.
      if (phase !== 'activate' || launch === 1) {
        assert.equal(visibility, 'hidden');
      }
    }
    const { frozen, statuses } = await start(config);
    assert.equal(frozen, false, phase);
    assert.equal(statuses[id], 'disabled', phase);
    assert.equal(statuses[healthy], 'active', phase);
    console.log(`a loop in ${phase} is off at launch 3`);
  }

  const three = [id, healthy, 'org.example.second'];
  /** Everything ends at once, as when the power fails, while all is well. */
  async function kills(after) {
    const start = device();
    const config = { ids: three, phase: 'activate', action: 'none' };
    for (let launch = 1; launch <= 8; launch++) {
      const { blamed } = await start({ ...config, end: 'kill', after });
      assert.deepEqual(blamed, [], `${after} ms: launch ${launch}`);
    }
    // Nobody knows why it always ended before the plugins were through.
    const isUnclear = after < settleMs;
    const { statuses } = await start(config);
    const expected = three.map(() => (isUnclear ? 'disabled' : 'active'));
    assert.equal(
      Object.values(statuses).join(),
      expected.join(),
      `${after} ms`
    );
    console.log(`8 kills ${after} ms after the start accuse nobody`);
  }

  /** The app breaks, the user ends it by force, and starts it again. */
  async function breaks(action, phase = 'activate', expected = 'active') {
    const start = device();
    const config = { ids: three, phase, action, end: 'kill' };
    // A page that loads itself again ends its search within one launch.
    const patience = settleMs * (action === 'reload later' ? 3 : 1.3);
    let launch = 0;
    let found;
    do {
      found = await start({ ...config, patience });
      // A page that crashes at once has not reported its plugins yet.
    } while (++launch < 6 && found.statuses[id] !== 'disabled');
    const name = `${action} in ${phase}: launch ${launch}`;
    assert.equal(found.statuses[id], 'disabled', name);
    assert(launch <= 5, name);
    // Only that one, unless it cannot be told from the others.
    for (const key of three.slice(1)) {
      assert.equal(found.statuses[key], expected, name);
    }
    console.log(`${name} starts without it`);
  }

  async function closes(how, config, ids = [healthy]) {
    const start = device();
    for (let launch = 1; launch <= 5; launch++) {
      const { statuses, failed, blamed } = await start({
        ids,
        phase: 'activate',
        action: 'none',
        end: how,
        ...config,
      });
      for (const key of ids) {
        const name = `${how} ${JSON.stringify(config)}: launch ${launch}`;
        assert.deepEqual([failed, blamed], [0, []], name);
        assert.notEqual(statuses[key], 'disabled', name);
        if (!config) {
          assert.equal(statuses[key], 'active', name);
        }
      }
    }
    console.log(`${how} ${JSON.stringify(config ?? {})} is no crash`);
  }

  try {
    await build({
      entryPoints: [
        path('../../apps/electron/src/main/windows-manager/unsaved-work.ts'),
      ],
      outfile: join(root, 'unsaved-work.cjs'),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
      define,
    });
    await build({
      entryPoints: [path('../src/desktop-crashes.ts')],
      outfile: join(root, 'crashes.cjs'),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      external: ['electron'],
    });
    await copyFile(path('recovery-desktop.mjs'), join(root, 'main.mjs'));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'plugin-recovery-desktop', main: 'main.mjs' })
    );
    await writeFile(
      join(root, 'preload.cjs'),
      `const { contextBridge, ipcRenderer } = require('electron');
      contextBridge.exposeInMainWorld('__apis', {
        ui: { setUnsavedWork: work => ipcRenderer.invoke('work', work) },
        watchPage: page => ipcRenderer.invoke('watch', page),
      });
      contextBridge.exposeInMainWorld('test', {
        config: () => ipcRenderer.invoke('config'),
        ready: () => ipcRenderer.send('ready'),
        crash: () => process.crash(),
        status: status => ipcRenderer.send('status', status),
      });`
    );
    const results = await Promise.allSettled([
      freezes('load').then(() => freezes('configure')),
      freezes('activate'),
      closes('close the window').then(() =>
        closes('quit', undefined, [healthy, 'org.example.second'])
      ),
      closes('close the window', { phase: 'load', action: 'wait' }).then(() =>
        closes('close the tab')
      ),
    ]);
    results.push(
      ...(await Promise.allSettled([
        kills(500),
        kills(2500),
        // All is over, but the browser has not saved that yet.
        kills(settleMs + 2000),
        breaks('loop later'),
        breaks('loop later', 'configure', 'disabled'),
        breaks('crash'),
        breaks('crash later'),
        breaks('reload later'),
      ]))
    );
    const failed = results.filter(({ status }) => status === 'rejected');
    failed.forEach(({ reason }) => console.error(reason));
    assert.equal(failed.length, 0);
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function main({ url, end, after, patience, ...config }) {
  const { app, ipcMain, BrowserWindow, WebContentsView } =
    await import('electron');
  const work = (await import('./unsaved-work.cjs')).default;
  const { watchPageCrashes } = (await import('./crashes.cjs')).default;
  let last;
  let heard;
  let isReady = false;
  let isGone = false;
  ipcMain.handle('config', () => config);
  ipcMain.handle('work', (event, value) =>
    work.setUnsavedWork(event.sender, value)
  );
  ipcMain.handle('watch', (event, page) =>
    watchPageCrashes(event.sender, page)
  );
  ipcMain.on('status', (_, status) => {
    last = status;
    heard = Date.now();
  });
  await app.whenReady();
  const window = new BrowserWindow({ width: 600, height: 400 });
  const view = new WebContentsView({
    webPreferences: { preload: join(import.meta.dirname, 'preload.cjs') },
  });
  work.guardUnsavedWork(view.webContents);
  // As in tab-views.ts, which adds the view when its layout is ready.
  ipcMain.on('ready', () => {
    isReady = true;
    window.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 600, height: 400 });
  });
  // As in main-window.ts, where destroy() raises no event in any page.
  const destroy = () =>
    BrowserWindow.getAllWindows().forEach(window => window.destroy());
  window.on('close', event => {
    event.preventDefault();
    const saving = work.flushPluginWork();
    if (saving) {
      void saving.then(destroy);
    } else {
      destroy();
    }
  });
  // As in cleanup.ts.
  app.on('before-quit', event => {
    const saving = work.flushPluginWork();
    if (saving) {
      event.preventDefault();
      void saving.then(() => app.quit());
      return;
    }
    destroy();
  });
  view.webContents.on('console-message', ({ level, message }) => {
    if (level === 'error') {
      console.error(message);
    }
  });
  view.webContents.on('render-process-gone', () => {
    isGone = true;
  });
  view.webContents.on('preload-error', (_, path, error) =>
    console.error(path, error)
  );
  view.webContents.loadURL(url).catch(() => {});

  // The page reports before it loads a plugin.
  const isFrozen = () => !!heard && Date.now() - heard > 3000;
  const { ids, action } = config;
  const isSettled = () => {
    const found = ids.map(id => last?.statuses[id]);
    return action === 'wait'
      ? !!found[0]
      : isReady && found.every(one => one === 'active' || one === 'disabled');
  };
  while (!isFrozen() && !isGone && !isSettled()) {
    await wait(20);
  }
  if (after !== undefined) {
    await wait(after);
    console.log('RESULT ' + JSON.stringify(last));
    return;
  }
  if (patience) {
    // The fault can come after the plugins have started. A person looks at
    // the frozen or empty window for a while and then ends the app.
    const until = Date.now() + patience;
    while (Date.now() < until) {
      await wait(20);
    }
    console.log('RESULT ' + JSON.stringify(last));
    return;
  }
  // Long before the plugins are out of suspicion.
  await wait(500);
  const frozen = isFrozen();
  console.log('RESULT ' + JSON.stringify({ frozen, ...last }));
  if (end === 'quit') {
    app.quit();
  } else if (end === 'close the tab') {
    // As in tab-views.ts.
    await work.flushPluginWork([view.webContents]);
    await wait(500);
    window.contentView.removeChildView(view);
    view.webContents.close({ waitForBeforeUnload: true });
    await wait(1000);
    app.quit();
  } else {
    window.close();
  }
}
