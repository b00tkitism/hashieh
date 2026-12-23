import assert from 'node:assert/strict';
import { extname, resolve, sep } from 'node:path';

import { chromium, devices, webkit } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';

const id = 'org.example.catalog';
const origin = 'https://catalog.example.test';
const address = origin + '/shared/plugins/';
const metadata = 'affine-plugin.json';
const main = 'dist/renderer.js';
const files = {
  [metadata]: JSON.stringify({
    id,
    name: 'Catalog fixture',
    tier: 'stable',
    version: '1.0.0',
    main,
    sdkVersion: '1.0.0',
    platforms: ['web', 'mobile', 'android', 'desktop'],
    activation: ['onStartup'],
    capabilities: ['storage'],
  }),
  [main]: `export function activate(ctx) {
    window.catalogFixture = { platform: ctx.env.platform, node: typeof ctx.node };
    ctx.onDispose(() => { delete window.catalogFixture; });
  }`,
};
const entry = catalogEntry(id, files);
const approval = savedApproval(origin + '/shared', entry);

export async function checkCatalog(page, platform, restoreSession) {
  const requests = [];
  const other = 'org.example.other';
  const incompatible = {
    ...files,
    [metadata]: JSON.stringify({
      ...JSON.parse(files[metadata]),
      id: other,
      name: 'Other client',
      platforms: [platform === 'desktop' ? 'web' : 'desktop'],
    }),
  };
  const otherEntry = catalogEntry(other, incompatible);
  let offline = false;
  await page.route(address + '**', async route => {
    const request = route.request();
    assert.equal(request.method(), 'GET');
    assert.equal(request.headers().authorization, undefined);
    const [path, query] = request.url().slice(address.length).split('?');
    requests.push(path);
    if (offline) {
      return route.abort();
    }
    const headers = { 'Access-Control-Allow-Origin': '*' };
    if (path === 'index.json') {
      assert.equal(query, undefined);
      return route.fulfill({ json: [entry, otherEntry], headers });
    }
    if (path === `${other}/${metadata}`) {
      assert.equal(query, `sha256=${otherEntry.files[metadata]}`);
      return route.fulfill({ body: incompatible[metadata], headers });
    }
    const file = path.slice(id.length + 1);
    assert(path.startsWith(id + '/') && Object.hasOwn(files, file));
    assert.equal(query, `sha256=${entry.files[file]}`);
    return route.fulfill({ body: files[file], headers });
  });
  const row = page.locator(`article[data-plugin="${id}"]`);
  const button = (name, scope = page) =>
    scope.getByRole('button', { name, exact: true });
  // The switch has the name of the plugin, and its state says whether it is on.
  const toggle = row.getByRole('switch', {
    name: 'Catalog fixture',
    exact: true,
  });
  const add = button('Add plugin');
  const input = page.getByLabel('HTTPS catalog URL');
  const save = button('Save and reload');
  async function settings() {
    if (platform === 'desktop') {
      await page.locator('editor-host v-line').first().waitFor();
      await page.keyboard.press('Control+,');
      await page.getByTestId('plugin-settings').first().click();
    } else if (platform === 'web') {
      await page.getByTestId('settings-modal-trigger').first().click();
      await page.getByTestId('plugin-settings').first().click();
    } else {
      const home = page.getByTestId('settings-button');
      const detail = page.getByTestId('detail-page-header-more-button');
      await detail.or(home).filter({ visible: true }).first().waitFor();
      if (await detail.isVisible()) {
        await page.getByTestId('page-header-back').click();
      }
      await home.click();
    }
  }
  async function confirmAction(control, expected, accept = true) {
    const prompt = page.waitForEvent('dialog').then(async dialog => {
      const message = dialog.message();
      await (accept ? dialog.accept() : dialog.dismiss());
      assert.equal(dialog.type(), 'confirm');
      assert(message.includes(expected), message);
    });
    await Promise.all([prompt, control.click()]);
  }
  /** Approving a plugin asks in a dialog of the host. */
  async function review(control, accept = true) {
    await control.click();
    const dialog = page.locator('dialog').filter({ hasText: approval });
    await dialog.waitFor();
    const answer = dialog.locator(
      accept ? '.ext-accept' : '.ext-footer button'
    );
    await answer.first().click();
    await dialog.waitFor({ state: 'detached' });
  }
  async function reload(action) {
    await Promise.all([page.waitForEvent('domcontentloaded'), action()]);
    await settings();
    await add.waitFor();
  }
  async function active() {
    await toggle.and(page.locator('[aria-checked="true"]')).waitFor();
    await page.waitForFunction(() => window.catalogFixture);
    assert.deepEqual(await page.evaluate(() => window.catalogFixture), {
      platform,
      node: 'undefined',
    });
  }
  await settings();
  if (restoreSession) {
    await page
      .getByRole('alert')
      .filter({ hasText: 'session unavailable' })
      .waitFor();
    assert.equal(await add.count(), 0);
    assert.deepEqual(requests, []);
    restoreSession();
    await reload(() => button('Reload').click());
    console.log(platform, 'catalog setup recovered after session retry');
  }
  assert.equal(await page.locator('article[data-plugin]').count(), 0);
  await add.click();
  assert.equal(await page.getByLabel('Plugin path or URL').count(), 0);
  assert.equal(await button('Choose ZIP').count(), 0);
  assert.equal(await button('Choose folder').count(), 0);
  await input.fill('http://catalog.example.test');
  await save.click();
  await page.getByRole('alert').filter({ hasText: 'HTTPS catalog' }).waitFor();
  await input.fill(address + 'index.json');
  await confirmAction(save, address, false);
  assert.deepEqual(requests, []);
  await reload(() => confirmAction(save, address));
  const install = button('Install', row);
  const unsupported = page.locator(`article[data-plugin="${other}"]`);
  await page.getByText('Available from server', { exact: true }).waitFor();
  await page.getByText('0 of 0 enabled', { exact: true }).waitFor();
  assert.equal(await button('Install', unsupported).isDisabled(), true);
  await unsupported.getByText(`Unsupported platform: ${platform}`).waitFor();
  await review(install, false);
  assert.equal(await row.getAttribute('data-installed'), 'false');
  assert.deepEqual(requests.slice().sort(), [
    'index.json',
    `${id}/${metadata}`,
    `${other}/${metadata}`,
  ]);
  const beforeApproval = requests.length;
  await review(install);
  await active();
  assert.equal(await row.getAttribute('data-installed'), 'true');
  await page.getByText('1 of 1 enabled', { exact: true }).waitFor();
  assert.equal(requests.at(-1), `${id}/${main}`);
  offline = true;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await settings();
  await active();
  assert.deepEqual(requests.slice(beforeApproval), [
    `${id}/${main}`,
    'index.json',
  ]);
  offline = false;
  console.log(
    platform,
    'catalog unavailable: restored the approved renderer from cache'
  );
  await toggle.click();
  await toggle.and(page.locator('[aria-checked="false"]')).waitFor();
  assert.equal(await row.getAttribute('data-installed'), 'true');
  assert.equal(await page.evaluate(() => window.catalogFixture), undefined);
  await review(toggle);
  await active();
  await button('Catalog fixture details', row).click();
  await reload(() => confirmAction(button('Remove', row), 'Catalog fixture'));
  assert.equal(await row.count(), 0);
  await add.click();
  await review(button('Reinstall', row));
  await active();
  const count = requests.length;
  await reload(() => button('Disconnect and reload').click());
  assert.equal(await row.count(), 0);
  assert.equal(requests.length, count);
  console.log(
    platform,
    'catalog: cancel, approve, disable, remove, reinstall and disconnect passed'
  );
}

async function run() {
  const platform = process.argv.includes('--mobile') ? 'mobile' : 'web';
  const root = resolve(import.meta.dirname, `../../apps/${platform}/dist`);
  const site = 'https://app.example.test';
  const engine = process.argv.includes('--webkit') ? webkit : chromium;
  const browser = await engine.launch();
  const errors = [];
  try {
    const page = await browser.newPage(
      platform === 'mobile'
        ? devices[engine === webkit ? 'iPhone 14' : 'Pixel 5']
        : { viewport: { width: 1440, height: 900 } }
    );
    page.setDefaultTimeout(45000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('app_config', '{"onBoarding":false}');
      localStorage.setItem('disableSharedWorker', 'true');
    });
    let sessionAvailable = false;
    await page.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.origin !== site) {
        return route.abort();
      }
      const path = url.pathname;
      if (path === '/api/auth/session') {
        return sessionAvailable
          ? route.fulfill({ json: { user: null } })
          : route.fulfill({ status: 503 });
      }
      if (
        path.startsWith('/plugins/') ||
        path.startsWith('/api/') ||
        path === '/graphql'
      ) {
        return route.fulfill({ status: 404 });
      }
      const file = resolve(root, extname(path) ? '.' + path : 'index.html');
      assert(file.startsWith(root + sep));
      return route
        .fulfill({ path: file })
        .catch(() => route.fulfill({ status: 404 }));
    });
    await page.goto(site, { waitUntil: 'domcontentloaded' });
    await checkCatalog(page, platform, () => {
      sessionAvailable = true;
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  await run();
}
