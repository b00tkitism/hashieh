import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

import { chromium, devices, webkit } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';
import { product } from './product.mjs';
import { until } from './until.mjs';

const id = 'org.example.catalog';
const origin = 'https://catalog.example.test';
const address = origin + '/shared/plugins/';
const metadata = 'affine-plugin.json';
const main = 'dist/renderer.js';
/** The fixture in one version. `size` makes its renderer that long. */
function release(version, { size = 0, ...changes } = {}) {
  const files = {
    [metadata]: JSON.stringify({
      id,
      name: 'Catalog fixture',
      tier: 'stable',
      version,
      main,
      sdkVersion: '1.0.0',
      platforms: ['web', 'mobile', 'android', 'desktop'],
      activation: ['onStartup'],
      capabilities: ['storage', 'net', 'ai.tools'],
      optionalCapabilities: ['comments.read'],
      hosts: ['api.example.test'],
      contributes: {
        aiTools: [
          {
            id: `${id}.look`,
            description: 'Look.',
            kind: 'read',
            network: true,
          },
        ],
      },
      ...changes,
    }),
    [main]: `export function activate(ctx) {
    window.catalogFixture = {
      platform: ctx.env.platform,
      node: typeof ctx.node,
      version: ctx.plugin.version,
    };
    ctx.onDispose(() => { delete window.catalogFixture; });
  }${' '.repeat(size)}`,
  };
  return { files, entry: catalogEntry(id, files) };
}
const first = release('1.0.0');

/** Open the plugin settings, wherever the app started. */
async function openSettings(page, platform) {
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

export async function checkCatalog(page, platform, restoreSession) {
  const requests = [];
  let current = first;
  const other = 'org.example.other';
  const incompatible = {
    ...first.files,
    [metadata]: JSON.stringify({
      ...JSON.parse(first.files[metadata]),
      id: other,
      name: 'Other client',
      capabilities: [],
      hosts: undefined,
      contributes: {},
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
      return route.fulfill({ json: [current.entry, otherEntry], headers });
    }
    if (path === `${other}/${metadata}`) {
      assert.equal(query, `sha256=${otherEntry.files[metadata]}`);
      return route.fulfill({ body: incompatible[metadata], headers });
    }
    const file = path.slice(id.length + 1);
    assert(path.startsWith(id + '/') && Object.hasOwn(current.files, file));
    assert.equal(query, `sha256=${current.entry.files[file]}`);
    return route.fulfill({ body: current.files[file], headers });
  });
  const row = page.locator(`article[data-plugin="${id}"]`);
  const button = (name, scope = page, exact = true) =>
    scope.getByRole('button', { name, exact });
  // The switch has the name of the plugin, and its state says whether it is on.
  const toggle = row.getByRole('switch', {
    name: 'Catalog fixture',
    exact: true,
  });
  const add = button('Add plugin');
  const input = page.getByLabel('HTTPS catalog URL');
  const save = button('Save and reload');
  const settings = () => openSettings(page, platform);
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
  async function review(control, accept = true, { entry } = current) {
    await control.click();
    const approval = savedApproval(origin + '/shared', entry);
    const dialog = page.locator('dialog').filter({ hasText: approval });
    await dialog.waitFor();
    const answer = dialog.locator(
      accept ? '.ext-accept' : '.ext-footer button'
    );
    await answer.first().click();
    await dialog.waitFor({ state: 'detached' });
  }
  /** Before anybody opens the details. */
  async function seesAccess(list) {
    await list.getByText('Servers: api.example.test.').waitFor();
    await list
      .getByText(`AI actions: ${id}.look (contacts servers).`)
      .waitFor();
    // Screen readers would say it as one word.
    assert.doesNotMatch(await list.textContent(), /\p{L}Asks first/u);
  }
  /** The settings load the app again, and are there again afterwards. */
  async function reload(action) {
    await Promise.all([page.waitForEvent('domcontentloaded'), action()]);
    await add.waitFor();
  }
  async function active(version = '1.0.0') {
    await toggle.and(page.locator('[aria-checked="true"]')).waitFor();
    await page.waitForFunction(() => window.catalogFixture);
    assert.deepEqual(await page.evaluate(() => window.catalogFixture), {
      platform,
      node: 'undefined',
      version,
    });
  }
  async function start() {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await settings();
    await row.waitFor();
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
  // The server of this page has no catalog, so it is not offered.
  assert.equal(await page.locator('[data-server-store]').count(), 0);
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
  const install = button('Install Catalog fixture', row);
  const unsupported = page.locator(`article[data-plugin="${other}"]`);
  await page.getByText('Available from server', { exact: true }).waitFor();
  await page.getByText('0 of 0 enabled', { exact: true }).waitFor();
  assert.equal(
    await button('Install Other client', unsupported).isDisabled(),
    true
  );
  await unsupported.getByText(`Unsupported platform: ${platform}`).waitFor();
  await review(install, false);
  assert.equal(await row.getAttribute('data-installed'), 'false');
  assert.deepEqual(requests.slice().sort(), [
    'index.json',
    `${id}/${metadata}`,
    `${other}/${metadata}`,
  ]);
  const beforeApproval = requests.length;
  await install.click();
  const question = page.locator('dialog .ext-review-permissions');
  await seesAccess(question);
  await page.keyboard.press('Escape');
  await question.waitFor({ state: 'detached' });
  await review(install);
  await active();
  await button('Catalog fixture details', row).click();
  // The arrow points down as long as the details are open.
  assert.equal(
    await row
      .locator('.ext-more svg')
      .evaluate(svg => getComputedStyle(svg).transform),
    'matrix(0, 1, -1, 0, 0, 0)'
  );
  await seesAccess(row.locator('.ext-grants'));
  await row
    .getByText('What you allow or refuse here applies to this device only.')
    .waitFor();
  await button('Catalog fixture details', row).click();
  assert.equal(await row.getAttribute('data-installed'), 'true');
  await page.getByText('1 of 1 enabled', { exact: true }).waitFor();
  assert.equal(requests.at(-1), `${id}/${main}`);
  offline = true;
  await start();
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
  await review(button('Reinstall Catalog fixture', row));
  await active();
  // An update runs only after its approval, and the old version can stay.
  current = release('1.1.0');
  await start();
  const paused = row.getByText('Version 1.0.0 is paused until you', {
    exact: false,
  });
  await paused.waitFor();
  assert.equal(await page.evaluate(() => window.catalogFixture), undefined);
  await review(button('Update Catalog fixture', row), false);
  await paused.waitFor();
  assert.equal(await page.evaluate(() => window.catalogFixture), undefined);
  assert.equal(requests.at(-1), `${id}/${metadata}`);
  await reload(() => button('Keep version 1.0.0', row).click());
  await active();
  await button('Catalog fixture details', row).click();
  await reload(() => review(button('Update to 1.1.0', row)));
  await active('1.1.0');
  offline = true;
  await start();
  await active('1.1.0');
  offline = false;
  console.log(platform, 'update: paused, cancelled, kept, approved, offline');
  await start();
  await button('Catalog fixture details', row).click();
  await reload(() => review(button('Roll back to 1.0.0', row), true, first));
  await active();
  await start();
  await active();
  // A version that cannot run here leaves the approved one alone.
  current = release('2.0.0', { engines: { affine: '>=99' } });
  await start();
  await active();
  await row.getByText(`Requires ${product} >=99`).waitFor();
  assert.equal(await button('Update Catalog fixture', row).count(), 0);
  console.log(platform, 'rollback, and an update that cannot run here');
  // The same number with other files. The date tells the two apart.
  current = release('1.0.0', { description: 'Built again' });
  await start();
  await button('Keep version 1.0.0, installed on', row, false).waitFor();
  await reload(() => review(button('Update Catalog fixture', row)));
  await active();
  const back = button('Roll back to 1.0.0, installed on', row, false);
  assert.match(await back.innerText(), /installed on .*\d{4}.*\d:\d\d/);
  await reload(() => review(back, true, first));
  await active();
  await button('Update to 1.0.0 (different files)', row).waitFor();
  console.log(platform, 'two builds of one version are told apart');
  await add.click();
  const count = requests.length;
  await reload(() => button('Disconnect and reload').click());
  assert.equal(await row.count(), 0);
  assert.equal(requests.length, count);
  console.log(
    platform,
    'catalog: cancel, approve, disable, remove, reinstall and disconnect passed'
  );
}

/** A catalog server on this computer that can be slow, silent or wrong. */
async function faultyServer(folder) {
  execFileSync(
    'openssl',
    (
      'req -x509 -nodes -newkey rsa:2048 -days 2 -subj /CN=127.0.0.1 ' +
      '-keyout key.pem -out cert.pem -addext subjectAltName=IP:127.0.0.1'
    ).split(' '),
    { cwd: folder, stdio: 'ignore' }
  );
  const state = { offered: first, faults: new Map(), requests: [] };
  const answers = {
    502: response => response.writeHead(502).end('Bad gateway'),
    html: response =>
      response
        .writeHead(200, { 'Content-Type': 'text/html' })
        .end('<!doctype html><title>Sign in</title>'),
    // The headers and half of the bytes come, and then nothing more.
    stall: (response, body) =>
      response
        .writeHead(200, { 'Content-Length': body.length })
        .write(body.subarray(0, body.length / 2)),
    async slow(response, body) {
      response.writeHead(200, { 'Content-Length': body.length });
      // 2 MiB take 8 seconds, longer than the host waits for an answer.
      for (let at = 0; at < body.length; at += 65536) {
        response.write(body.subarray(at, at + 65536));
        await new Promise(done => setTimeout(done, 250));
      }
      response.end();
    },
  };
  const server = createServer(
    {
      key: await readFile(join(folder, 'key.pem')),
      cert: await readFile(join(folder, 'cert.pem')),
    },
    (request, response) => {
      const path = request.url.split('?')[0].replace('/shared/plugins/', '');
      const { entry, files } = state.offered;
      const file = path.slice(id.length + 1);
      const body = Buffer.from(
        path === 'index.json' ? JSON.stringify([entry]) : (files[file] ?? '')
      );
      state.requests.push(path);
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Cache-Control', 'no-store');
      const fault = state.faults.get(path === 'index.json' ? path : file);
      if (fault) {
        void answers[fault](response, body);
      } else {
        response.writeHead(body.length ? 200 : 404).end(body);
      }
    }
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    origin: `https://127.0.0.1:${server.address().port}/shared`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

/** Slow and broken answers of a server, and two windows of one profile. */
async function checkFaults(page, other, platform) {
  const folder = await mkdtemp(join(tmpdir(), 'catalog-ui-'));
  const server = await faultyServer(folder);
  const { state } = server;
  const row = (window = page) => window.locator(`article[data-plugin="${id}"]`);
  const button = (name, scope = row()) =>
    scope.getByRole('button', { name, exact: true });
  const toggle = window => row(window).getByRole('switch');
  const running = async (version, window = page) =>
    window.waitForFunction(
      version => window.catalogFixture?.version === version,
      version
    );
  const start = async (window = page) => {
    await window.reload({ waitUntil: 'domcontentloaded' });
    await openSettings(window, platform);
    await row(window).waitFor();
  };
  const review = async control => {
    await control.click();
    await page.locator('dialog .ext-accept').click();
  };
  const updated = () =>
    Promise.all([
      page.waitForEvent('domcontentloaded'),
      review(button('Update Catalog fixture')),
    ]);
  try {
    // A large file on a slow line takes its time, and arrives.
    state.offered = release('1.0.0', { size: 2 * 1024 * 1024 });
    state.faults.set(main, 'slow');
    // Still open, because the settings came back as they were.
    await page
      .getByLabel('HTTPS catalog URL')
      .fill(`${server.origin}/plugins/index.json`);
    page.on('dialog', dialog => dialog.accept());
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      page.getByRole('button', { name: 'Save and reload' }).click(),
    ]);
    // The approval was for the files of the other server.
    const began = Date.now();
    await updated();
    await running('1.0.0');
    const took = Date.now() - began;
    assert(took > 7000, `The 2 MiB came in ${took} ms`);
    state.faults.clear();
    console.log(platform, `2 MiB on a slow line: installed in ${took} ms`);

    // Whatever the server says about its catalog, the approved plugin starts.
    for (const fault of ['502', 'html', 'stall']) {
      state.faults.set('index.json', fault);
      state.requests.length = 0;
      const began = Date.now();
      await page.reload({ waitUntil: 'domcontentloaded' });
      await running('1.0.0');
      const took = Date.now() - began;
      assert(took < 20000, `${fault}: started after ${took} ms`);
      assert.equal(state.requests.includes(`${id}/${main}`), false);
      console.log(platform, `catalog with ${fault}: started in ${took} ms`);
    }
    state.faults.clear();

    // An update that does not arrive leaves the version that runs approved.
    state.offered = release('1.1.0', { size: 100_000 });
    await start();
    for (const fault of ['502', 'html', 'stall']) {
      state.faults.set(main, fault);
      await review(button('Update Catalog fixture'));
      const problem = page.getByText(/^Catalog fixture: ./);
      await problem.waitFor();
      console.log(platform, `update with ${fault}:`, await problem.innerText());
      state.faults.clear();
      await start();
      await row()
        .getByText(/Version 1\.0\.0 is paused/)
        .waitFor();
    }
    await updated();
    await running('1.1.0');

    // Two windows of one profile: what one decides holds in the other.
    await other.goto(page.url(), { waitUntil: 'domcontentloaded' });
    await running('1.1.0', other);
    await start();
    await start(other);
    await toggle(page).click();
    await other.waitForFunction(() => !window.catalogFixture);
    await toggle(other).and(other.locator('[aria-checked="false"]')).waitFor();
    await review(toggle(page));
    await running('1.1.0');
    // An update stops the old version in the other window, until it reloads.
    state.offered = release('1.2.0');
    await start();
    await updated();
    await running('1.2.0');
    await other
      // Screen readers get the same text from an element of its own.
      .locator('.ext-toast-text')
      .getByText('Changed in another window and stopped here: Catalog fixture')
      .waitFor();
    await other.waitForFunction(() => !window.catalogFixture);
    await Promise.all([
      other.waitForEvent('domcontentloaded'),
      row(other).getByRole('button', { name: 'Reload' }).click(),
    ]);
    await running('1.2.0', other);
    console.log(platform, 'two windows: off, on again and updated');
  } finally {
    server.close();
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Somebody who comes for the first time, on a tablet or a phone, to a server
 * that has a catalog of its own.
 */
async function checkOwnServer(browser, device, platform, openApp) {
  const requests = [];
  let answer = { contentType: 'text/html', body: '<!doctype html>The app' };
  const context = await browser.newContext({
    ...device,
    ignoreHTTPSErrors: true,
  });
  try {
    const page = await openApp(context, async (route, path) => {
      requests.push(path);
      const file = path.slice(`/plugins/${id}/`.length);
      return path === '/plugins/index.json'
        ? route.fulfill(answer)
        : route.fulfill({ body: first.files[file] });
    });
    // The desktop page opens a note at once. It once failed on touch devices.
    await page.locator('editor-host v-line').first().waitFor();
    const offer = page.locator('[data-server-store]');
    const trusted = () =>
      page.evaluate(() =>
        Object.keys(localStorage).filter(key => key.includes('trusted'))
      );
    await openSettings(page, platform);
    await page.getByText('0 of 0 enabled', { exact: true }).waitFor();
    // A server without a catalog answers with the page of the app.
    await until(() => requests.length > 0);
    await new Promise(done => setTimeout(done, 500));
    assert.equal(await offer.count(), 0);
    const empty = page.getByText('No plugins here yet.', { exact: false });
    assert.equal(await empty.isVisible(), true);

    // Nor is one of which nothing can run here.
    const before = requests.length;
    answer = { json: [{ ...first.entry, platforms: ['desktop'] }] };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSettings(page, platform);
    await until(() => requests.length > before);
    await new Promise(done => setTimeout(done, 500));
    assert.equal(await offer.count(), 0);

    answer = { json: [first.entry] };
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openSettings(page, platform);
    const use = page.getByRole('button', {
      name: 'Use the plugins of app.example.test',
      exact: true,
    });
    await use.waitFor();
    await page.getByRole('status').filter({ has: use }).waitFor();
    // Before the button is pressed, only the list was read.
    assert.deepEqual([...new Set(requests)], ['/plugins/index.json']);
    assert.deepEqual(await trusted(), []);
    // It would send people to look for an address.
    assert.equal(await empty.isVisible(), false);
    assert.equal(await page.locator('article[data-plugin]').count(), 0);
    await page.getByRole('button', { name: 'Add plugin' }).waitFor();

    await Promise.all([page.waitForEvent('domcontentloaded'), use.click()]);
    const row = page.locator(`article[data-plugin="${id}"]`);
    await row
      .getByRole('button', { name: 'Install Catalog fixture', exact: true })
      .waitFor();
    assert.equal(await offer.count(), 0);
    // The button is gone. Whoever pressed it goes on from the title.
    await until(() =>
      page.evaluate(() => document.activeElement.matches('.ext-settings h3'))
    );
    assert.equal((await trusted()).length, 1);
    assert.equal(await page.evaluate(() => window.catalogFixture), undefined);
    assert.equal(requests.includes(`/plugins/${id}/${main}`), false);
    console.log(platform, 'the catalog of this server, with one button');
  } finally {
    await context.close();
  }
}

/** On a phone, the settings lead to the desktop page, and back from there. */
async function checkPageChoice(browser, device, platform, openApp) {
  const cookie = { name: 'affine_desktop_page', value: '1' };
  const context = await browser.newContext({
    ...device,
    ignoreHTTPSErrors: true,
  });
  const chosen = async () =>
    (await context.cookies()).some(({ name }) => name === cookie.name);
  try {
    if (platform === 'web') {
      await context.addCookies([
        { ...cookie, url: 'https://app.example.test' },
      ]);
    }
    const page = await openApp(context, route =>
      route.fulfill({ status: 404 })
    );
    const name =
      platform === 'web' ? 'Back to the phone page' : 'Open the desktop page';
    await page.locator('editor-host v-line').first().waitFor();
    if (platform === 'mobile') {
      // Only a server of one's own reads the cookie.
      await page.evaluate(() => (window.environment.isSelfHosted = true));
      await openSettings(page, platform);
    } else {
      const trigger = page.getByTestId('settings-modal-trigger').first();
      const sidebar = page.getByTestId('app-sidebar-arrow-button-expand');
      if (!(await trigger.isVisible())) await sidebar.first().click();
      await trigger.click();
    }
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      page.getByRole('button', { name }).click(),
    ]);
    assert.equal(await chosen(), platform === 'mobile');
    console.log(platform, 'the way to the other page:', name);
  } finally {
    await context.close();
  }
}

async function run() {
  const platform = process.argv.includes('--mobile') ? 'mobile' : 'web';
  // --apps=<folder> tests the builds of another checkout.
  const apps =
    process.argv.find(arg => arg.startsWith('--apps='))?.slice(7) ??
    resolve(import.meta.dirname, '../../apps');
  const root = resolve(apps, platform, 'dist');
  const site = 'https://app.example.test';
  const engine = process.argv.includes('--webkit') ? webkit : chromium;
  const browser = await engine.launch();
  const errors = [];
  /** The app in a new profile. `plugins` answers for its own /plugins/. */
  async function openApp(context, plugins, session = () => true) {
    context.setDefaultTimeout(45000);
    context.on('page', page =>
      page.on('pageerror', ({ message }) => {
        // What WebKit says of everything that a closing page was still loading.
        if (
          engine !== webkit ||
          !message.endsWith(' due to access control checks.')
        ) {
          errors.push(message);
        }
      })
    );
    await context.addInitScript(() => {
      if (location.protocol !== 'https:') {
        return;
      }
      localStorage.setItem('app_config', '{"onBoarding":false}');
      localStorage.setItem('disableSharedWorker', 'true');
    });
    await context.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.hostname === '127.0.0.1') {
        return route.continue();
      }
      if (url.origin !== site) {
        return route.abort();
      }
      const path = url.pathname;
      if (path === '/api/auth/session') {
        return session()
          ? route.fulfill({ json: { user: null } })
          : route.fulfill({ status: 503 });
      }
      if (path.startsWith('/plugins/')) {
        return plugins(route, path);
      }
      if (path.startsWith('/api/') || path === '/graphql') {
        return route.fulfill({ status: 404 });
      }
      const file = resolve(root, extname(path) ? '.' + path : 'index.html');
      assert(file.startsWith(root + sep));
      return route
        .fulfill({ path: file })
        .catch(() => route.fulfill({ status: 404 }));
    });
    const page = await context.newPage();
    if (platform === 'mobile') {
      // A notice lies over the settings button on a phone. Close it, as people
      // do.
      const close = page.locator('.affine-ext-toasts [aria-label="Close"]');
      await page.addLocatorHandler(close, button => button.first().click());
    }
    await page.goto(site, { waitUntil: 'domcontentloaded' });
    return page;
  }
  const touch = {
    mobile: { chromium: 'Pixel 5', webkit: 'iPhone 14' },
    // AFFiNE gives tablets the page for the desktop.
    web: {
      chromium: 'Galaxy Tab S9 landscape',
      webkit: 'iPad Pro 11 landscape',
    },
  };
  const device = devices[touch[platform][engine.name()]];
  try {
    await checkOwnServer(browser, device, platform, openApp);
    const phone = devices[touch.mobile[engine.name()]];
    await checkPageChoice(browser, phone, platform, openApp);
    const context = await browser.newContext({
      ...(platform === 'mobile'
        ? device
        : { viewport: { width: 1440, height: 900 } }),
      ignoreHTTPSErrors: true,
    });
    if (engine === chromium) {
      // Chromium asks before a web app may reach a server on this computer.
      await context.grantPermissions(['local-network-access']);
    }
    let sessionAvailable = false;
    const page = await openApp(
      context,
      route => route.fulfill({ status: 404 }),
      () => sessionAvailable
    );
    await checkCatalog(page, platform, () => {
      sessionAvailable = true;
    });
    await checkFaults(page, await context.newPage(), platform);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

if (process.argv[1] === import.meta.filename) {
  await run();
}
