import assert from 'node:assert/strict';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { _electron, chromium } from 'playwright';

import { savedApproval } from './catalog-fixture.mjs';
import { checkCatalog } from './catalog-ui.mjs';
import {
  checkActivation,
  checkEditing,
  checkOverlay,
  checkQuickPick,
  checkSettings,
  checkSidebars,
  checkWorkers,
} from './check-contributions.mjs';
import { installFixtures, matrixId } from './install-fixtures.mjs';
import {
  checkInactiveImport,
  receiveDocument,
  sendDocument,
} from './sync-fixture.mjs';

const root = resolve(import.meta.dirname, '../../../..');
const apps = join(root, 'packages/frontend/apps');
const desktop = process.argv.includes('--desktop');
const origin = 'https://localhost:33211';
const disabled = process.argv.includes('--disabled');
const dist = join(
  apps,
  desktop ? 'electron-renderer' : 'web',
  desktop ? 'dist' : (process.env.AFFINE_WEB_DIR ?? 'dist')
);
const home = await mkdtemp(join(apps, 'electron', 'e2e-ext-'));
const dir = join(home, 'user');
let app;
let browser;
let page;
let account = 'fixture-account';
const errors = [];
const catalogRequests = [];
const pageErrors = [];
const watch = candidate => {
  candidate.on('pageerror', err => pageErrors.push(err.message.slice(0, 250)));
  candidate.on('console', message => {
    if (
      ['warning', 'error'].includes(message.type()) &&
      /plugin|matrix|failed|cannot|error/i.test(message.text())
    ) {
      errors.push(message.text().slice(0, 260));
    }
  });
};

async function checkDisabled(page) {
  await checkInactiveImport(page);
  await page.getByTestId('settings-modal-trigger').first().click();
  await page.getByTestId('experimental-features-trigger').first().waitFor();
  assert.equal(await page.getByTestId('plugin-settings').count(), 0);
  assert.equal(
    await page.evaluate(() => typeof window.__AFFINE_EXT__),
    'undefined'
  );
  if (desktop) {
    assert.deepEqual(
      await page.evaluate(() => [
        typeof window.__apis.plugins,
        typeof window.__takePluginHost,
      ]),
      ['undefined', 'undefined']
    );
  }
  assert.deepEqual(catalogRequests, []);
  assert.deepEqual(pageErrors, []);
  console.log(
    'Disabled build: no plugin settings, shared modules or catalog requests'
  );
}

try {
  const catalog = await installFixtures(dir, apps);
  const approvals = catalog.map(entry => [
    entry.id,
    savedApproval(origin, entry),
  ]);
  if (desktop) {
    const electron = join(apps, 'electron');
    await mkdir(join(home, 'resources'));
    // Electron resolves the main module's real path before computing
    // __dirname. A symlink here would load the checkout's stale resources
    // instead of the renderer staged next to this disposable main process.
    await cp(join(electron, 'dist'), join(home, 'dist'), { recursive: true });
    await symlink(
      join(electron, 'resources/icons'),
      join(home, 'resources/icons'),
      'junction'
    );
    await symlink(dist, join(home, 'resources/web-static'), 'junction');
    await writeFile(
      join(home, 'package.json'),
      JSON.stringify({
        name: 'betteraffine-test',
        main: 'dist/main.js',
        version: JSON.parse(await readFile(join(electron, 'package.json')))
          .version,
      })
    );
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: home,
      SKIP_ONBOARDING: '1',
      AFFINE_E2E: '1',
    };
    delete env.DEV_SERVER_URL;
    delete env.ELECTRON_RUN_AS_NODE;
    app = await _electron.launch({
      args: [`--user-data-dir=${dir}`, '--disable-gpu', home],
      cwd: home,
      env,
      timeout: 150000,
    });
    app.context().on('page', watch);
    app.context().pages().forEach(watch);
    app.process().stderr.on('data', data => {
      if (/failed|error|plugin/i.test(String(data))) {
        errors.push(String(data).slice(0, 360));
      }
    });
    console.log(
      'Electron profile',
      await app.evaluate(({ app }) => app.getPath('userData'))
    );
    const end = Date.now() + 90000;
    while (!page && Date.now() < end) {
      for (const win of app.context().pages()) {
        if (
          await win.evaluate(() => !!window.currentWorkspace).catch(() => false)
        ) {
          page = win;
          break;
        }
      }
      if (!page) {
        await delay(200);
      }
    }
    if (!page) {
      console.error(
        await app.evaluate(({ webContents }) =>
          webContents.getAllWebContents().map(c => c.getURL())
        )
      );
      console.error(
        await Promise.all(
          app
            .context()
            .pages()
            .map(w =>
              w
                .evaluate(async () => [
                  location.href,
                  document.body.innerText.slice(0, 160),
                  window.__appInfo?.viewId,
                  typeof window.__takePluginHost,
                  [...(window.probeHooks ?? [])],
                ])
                .catch(String)
            )
        )
      );
      console.error(
        (
          await readFile(join(dir, 'logs/main.log'), 'utf8').catch(() => '')
        ).slice(-1800)
      );
      throw new Error('No active AFFiNE workspace tab');
    }
    // The old userData/plugins directory contains valid plugins. It must not
    // activate or shadow any entries subsequently installed from the server.
    assert.equal(
      await page.evaluate(() => typeof window.probeHooks),
      'undefined'
    );
    if (!disabled) {
      await checkCatalog(page, 'desktop');
      await page.route(origin + '/plugins/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const headers = { 'Access-Control-Allow-Origin': '*' };
        if (path === '/plugins/index.json') {
          return route.fulfill({ json: catalog, headers });
        }
        const file = resolve(dir, '.' + path);
        assert(file.startsWith(join(dir, 'plugins') + sep));
        assert(!path.endsWith('/node.js'));
        return route.fulfill({ path: file, headers });
      });
      await page.evaluate(
        ({ origin, approvals }) => {
          localStorage.setItem('affine:trusted-plugin-server', origin);
          for (const [id, approval] of approvals) {
            localStorage.setItem(`extensions:local:enabled:${id}`, approval);
          }
        },
        { origin, approvals }
      );
      await page.reload({ waitUntil: 'domcontentloaded' });
    }
  } else {
    browser = await chromium.launch();
    page = await browser.newPage();
    watch(page);
    await page.addInitScript(
      ({ approvals, matrixId, origin }) => {
        localStorage.setItem('disableSharedWorker', 'true');
        localStorage.setItem('app_config', '{"onBoarding":false}');
        for (const account of ['other-account', 'fixture-account']) {
          localStorage.setItem(
            `extensions:${account}:affine:trusted-plugin-server`,
            origin
          );
        }
        for (const [id, approval] of approvals) {
          localStorage.setItem(
            `extensions:other-account:enabled:${id}`,
            approval
          );
          if (id !== matrixId) {
            localStorage.setItem(
              `extensions:fixture-account:enabled:${id}`,
              approval
            );
          }
        }
      },
      { approvals, matrixId, origin }
    );
    await page.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      const pathname = url.pathname;
      if (disabled && pathname.startsWith('/plugins/')) {
        catalogRequests.push(pathname);
      }
      if (url.hostname !== 'localhost') {
        return route.abort();
      }
      if (pathname === '/api/auth/session') {
        if (account === undefined) {
          return route.fulfill({ status: 503 });
        }
        return route.fulfill({ json: { user: { id: account } } });
      }
      if (pathname.startsWith('/api/') || pathname === '/graphql') {
        return route.fulfill({ status: 404 });
      }
      if (pathname === '/plugins/index.json') {
        return route.fulfill({ json: [...catalog, 'invalid'] });
      }
      const base = pathname.startsWith('/plugins/') ? dir : dist;
      const file = resolve(
        base,
        '.' + (extname(pathname) ? pathname : '/index.html')
      );
      if (!file.startsWith(base + sep)) {
        return route.abort();
      }
      return route
        .fulfill({ path: file })
        .catch(() => route.fulfill({ status: 404 }));
    });
    const url = new URL('/?plugins=dev', origin);
    await page.goto(url.href, {
      waitUntil: 'domcontentloaded',
    });
    if (!disabled) {
      await checkConsent(page, origin, approvals[0][1]);
    }
  }

  if (disabled) {
    await checkDisabled(page);
  } else {
    await checkEnabled(page, approvals[0][1]);
  }
} catch (error) {
  console.error(
    pageErrors,
    errors.slice(-14),
    await page
      ?.evaluate(() => [
        document.body.innerText.slice(0, 300),
        [...(window.probeHooks ?? [])],
        window.viewMounts,
        window.probe?.workspaces.current,
        window.matrixEditor?.store.id,
      ])
      .catch(String)
  );
  throw error;
} finally {
  await app?.close();
  await browser?.close();
  await rm(home, { recursive: true, force: true, maxRetries: 4 });
}

function settingsDialog(page) {
  return page.getByRole('dialog', { name: 'Settings', exact: true });
}

/** The way to the plugins for somebody without a mouse. */
async function openByKeyboard(page) {
  const focused = () =>
    page.evaluate(() => document.activeElement?.dataset.testid);
  const settings = page.getByTestId('slider-bar-workspace-setting-button');
  await settings.waitFor();
  for (const key of ['Enter', 'Space']) {
    await settings.focus();
    await page.keyboard.press(key);
    await settingsDialog(page).waitFor();
    if (key === 'Enter') {
      await page.keyboard.press('Escape');
      await settingsDialog(page).waitFor({ state: 'detached' });
    }
  }
  let steps = 0;
  while ((await focused()) !== 'plugin-settings') {
    assert(++steps < 40, 'Tab never reaches the plugins');
    await page.keyboard.press('Tab');
  }
  await page.keyboard.press('Enter');
  await settingsDialog(page)
    .getByRole('heading', { name: 'Plugins', exact: true })
    .waitFor();
  console.log(`Enter, Space and ${steps} times Tab lead to the plugins`);
  // The other way round, the button that closes is on the other side.
  for (const dir of ['rtl', 'ltr']) {
    const [close, dialog] = await settingsDialog(page).evaluate((el, dir) => {
      document.documentElement.dir = dir;
      const button = el.querySelector('[data-testid="modal-close-button"]');
      return [button, el].map(e => {
        const { left, right, width } = e.getBoundingClientRect();
        return { left, right, width };
      });
    }, dir);
    assert(close.width < 50, `${dir}: the close button is ${close.width} wide`);
    assert(
      dir === 'rtl'
        ? close.left - dialog.left < 50
        : dialog.right - close.right < 50,
      `${dir}: the close button is on the wrong side`
    );
  }
}

async function checkConsent(page, origin, approval) {
  await openByKeyboard(page);
  const enable = page
    .locator(`[data-plugin="${matrixId}"]`)
    .getByRole('button', { name: /^Install ./ });
  await enable.waitFor();
  assert.equal(
    await page.evaluate(() => typeof window.probeHooks),
    'undefined'
  );
  for (const accept of [false, true]) {
    await enable.click();
    const dialog = page.locator('dialog').filter({ hasText: approval });
    const text = await dialog.innerText();
    assert(text.includes(origin));
    assert(text.includes(matrixId));
    assert(text.includes('It can change or delete your notes'));
    const answer = accept ? '.ext-accept' : '.ext-footer button';
    await dialog.locator(answer).first().click();
    await dialog.waitFor({ state: 'detached' });
    if (!accept) {
      assert.equal(
        await page.evaluate(() => typeof window.probeHooks),
        'undefined'
      );
    }
  }
  await page.waitForFunction(() => window.probeHooks?.has('configure'));
  // Its editor extensions need another start, which ends where it began.
  await settingsDialog(page).locator(`[data-plugin="${matrixId}"]`).waitFor();
  await page.keyboard.press('Escape');
  await settingsDialog(page).waitFor({ state: 'detached' });
  console.log(
    'Production web required consent despite ?plugins=dev; cancel kept Matrix unloaded and approval survived reload'
  );
}

// Change the session after enablement was read but before the application
// could subscribe to account events.
async function reloadWithSessionChange(page, nextAccount) {
  account = 'other-account';
  // Session checks also run before each renderer import. Change accounts
  // at the actual configure/activate boundary, independent of plugin count.
  // A session request can still leave the configured page during reload.
  // Only the next document should trigger the simulated account change.
  await page.evaluate(() => {
    window.leavingTestPage = true;
  });
  const session = '**/api/auth/session';
  const afterConfigure = async route => {
    const configured = await page
      .evaluate(
        () => !window.leavingTestPage && window.probeHooks?.has('configure')
      )
      .catch(() => false);
    if (configured) {
      account = nextAccount;
      await page.unroute(session, afterConfigure);
    }
    await route.fallback();
  };
  await page.route(session, afterConfigure);
  assert.equal(
    await page.evaluate(async () => (await fetch('/api/auth/session')).status),
    200,
    'The previous document must still see the original session'
  );
  assert.equal(account, 'other-account');
  await page.reload({ waitUntil: 'domcontentloaded' });
}

async function checkEnabled(page, approval) {
  if (desktop) {
    assert.deepEqual(
      await page.evaluate(() => [
        typeof window.__apis.plugins,
        window.__takePluginHost(),
      ]),
      ['undefined', undefined]
    );
    console.log(
      'The desktop host claimed the bridge once; no global plugin IPC'
    );
  }
  await checkActivation(page, desktop);
  if (desktop) {
    console.log(
      'Default desktop: renderer plugin active, ctx.node unavailable'
    );
  }
  await checkEditing(page);
  await checkQuickPick(page);
  if (!desktop || process.env.AFFINE_TRANSFER_DIR) {
    const transfer = desktop ? sendDocument : receiveDocument;
    await transfer(page, process.env.AFFINE_TRANSFER_DIR);
  }

  await checkWorkers(page);
  await checkSidebars(page, desktop);
  await checkOverlay(page, root);
  const { checkEditorViews, checkSplitView } =
    await import('./editor-views.mjs');
  if (desktop) {
    await checkSplitView(page);
  } else {
    await checkEditorViews(page);
  }

  await checkSettings(page, desktop);
  assert.deepEqual(pageErrors, []);
  if (!desktop) {
    const confirmation = page.waitForEvent('dialog').then(async dialog => {
      assert.match(dialog.message(), /Disabling Matrix also disables/);
      assert.match(dialog.message(), /Indirect dependent, Shortcut listener/);
      await dialog.accept();
    });
    // Disposing Matrix clears probe in the old page, before the schema
    // reload. Read the persisted decision only in the new document.
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      confirmation,
      page
        .locator('article')
        .filter({ hasText: 'Matrix 1.0.0' })
        .getByRole('switch', { name: 'Matrix', exact: true })
        .click(),
    ]);
    await page.waitForFunction(() => !window.probe && window.currentWorkspace);
    assert.equal(
      await page.evaluate(
        id => localStorage.getItem(`extensions:fixture-account:enabled:${id}`),
        matrixId
      ),
      `disabled:${approval}`
    );
    account = 'other-account';
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => window.probe?.workspaces.current?.activeDocId
    );
    assert.equal(
      await page.evaluate(() => window.probe.settings.get('greeting')),
      'initial'
    );
    // Fail the session check after discovery has enabled Matrix. A registered
    // shortcut must not activate it while startup is deferred.
    await reloadWithSessionChange(page, undefined);
    await page.waitForFunction(
      () => window.currentWorkspace && window.probeHooks?.has('configure')
    );
    await page.getByTestId('settings-modal-trigger').first().click();
    await page.getByTestId('plugin-settings').first().click();
    await page
      .getByRole('alert')
      .filter({ hasText: 'Plugin activation deferred' })
      .waitFor();
    await page.keyboard.press('Escape');
    await page.keyboard.press('ControlOrMeta+Shift+KeyY');
    await page
      .getByRole('status')
      .filter({ hasText: 'Plugin host has not started' })
      .waitFor();
    assert.equal(
      await page.evaluate(() => window.probeHooks.has('activate')),
      false
    );
    console.log('Deferred session check blocked a registered plugin shortcut');
    await reloadWithSessionChange(page, 'fixture-account');
    await page.waitForFunction(
      () => window.currentWorkspace && !window.probeHooks
    );
    assert.equal(account, 'fixture-account');
    console.log(
      'Session change during startup reloaded the disabled account without activating its renderer'
    );
    account = 'other-account';
    await page.goto(origin + '/?plugins=off', {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => window.currentWorkspace);
    assert.equal(await page.evaluate(() => typeof window.probe), 'undefined');
    await checkInactiveImport(page);
  } else {
    await page.evaluate(() => {
      window.confirm = message => {
        window.removalMessage = message;
        return false;
      };
    });
    await page.locator(`[data-plugin="${matrixId}"] .ext-danger`).click();
    assert.match(
      await page.evaluate(() => window.removalMessage),
      /Indirect dependent, Shortcut listener will be unavailable/
    );
    console.log('Removal confirmation included direct and indirect dependents');
    await app.close();
    app = await _electron.launch({
      args: [
        `--user-data-dir=${dir}`,
        '--disable-plugins',
        '--disable-gpu',
        home,
      ],
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: home,
        SKIP_ONBOARDING: '1',
        AFFINE_E2E: '1',
      },
      timeout: 150000,
    });
    const safePage = async candidate => {
      await candidate.waitForFunction(
        () => window.currentWorkspace && window.__takePluginHost,
        undefined,
        { timeout: 60000 }
      );
      return candidate;
    };
    const candidates = app.context().pages().map(safePage);
    candidates.push(
      app.context().waitForEvent('page', {
        timeout: 60000,
        predicate: async candidate => {
          try {
            await safePage(candidate);
            return true;
          } catch {
            return false;
          }
        },
      })
    );
    const safe = await Promise.any(candidates);
    await checkInactiveImport(safe);
    assert.deepEqual(
      await safe.evaluate(() => [
        typeof window.__apis.plugins,
        typeof window.probeHooks,
        window.__takePluginHost(),
      ]),
      ['undefined', 'undefined', undefined]
    );
    console.log(
      'Electron --disable-plugins rendered workspace without importing the fixture'
    );
  }
  console.log('Settings, slots, service override and command passed');
}
