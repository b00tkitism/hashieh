import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';

import { expect } from '@playwright/test';
import { chromium, devices, webkit } from 'playwright';

import { catalogEntry, savedApproval } from './catalog-fixture.mjs';

const app = resolve(import.meta.dirname, '../../apps/mobile');
const root = join(app, 'dist');
const id = 'org.example.mobile';
const manifest = {
  id,
  name: 'Mobile fixture',
  tier: 'internals',
  version: '1.0.0',
  main: 'dist/renderer.js',
  sdkVersion: '1.0.0',
  platforms: ['mobile'],
  engines: {
    affine: '~' + JSON.parse(await readFile(join(app, 'package.json'))).version,
  },
  activation: ['onDoc'],
  capabilities: ['workspace.write'],
  contributes: {
    slots: [{ id: 'mobile.panel', slot: 'doc.sidebar', title: 'Mobile panel' }],
    commands: [
      { id: 'mobile.command', title: 'Mobile command' },
      { id: 'mobile.second', title: 'Second marker' },
    ],
  },
};

const script = await readFile(
  new URL('./fixtures/mobile.mjs', import.meta.url),
  'utf8'
);
const origin = 'https://app.example.test';
const serverConfig = {
  version: JSON.parse(await readFile(join(app, 'package.json'))).version,
  baseUrl: origin,
  name: 'Example',
  type: 'Selfhosted',
  initialized: true,
  features: [],
  calendarProviders: [],
  oauthProviders: [],
  credentialsRequirement: { password: { minLength: 8, maxLength: 32 } },
};
const safari = process.argv.includes('--webkit');
const entry = catalogEntry(id, {
  'affine-plugin.json': JSON.stringify(manifest),
  'dist/renderer.js': script,
});
const browser = await (safari ? webkit : chromium).launch();
try {
  const page = await browser.newPage(devices[safari ? 'iPhone 14' : 'Pixel 5']);
  page.setDefaultTimeout(45000);
  const editorErrors = [];
  /** Undefined: this server answers no queries, too. */
  let user;
  page.on('console', message => {
    if (message.text().includes('Error updating editor')) {
      editorErrors.push(message.text());
    }
  });
  page.on('pageerror', error => editorErrors.push(error.message));
  await page.addInitScript(
    ({ id, approval, origin }) => {
      localStorage.setItem('app_config', '{"onBoarding":false}');
      localStorage.setItem(
        'extensions:local:affine:trusted-plugin-server',
        origin
      );
      localStorage.setItem(`extensions:local:enabled:${id}`, approval);
    },
    { id, origin, approval: savedApproval(origin, entry) }
  );
  // WebKit can also route blob: URLs. Leave verified module imports and
  // local Blob reads to the browser instead of returning the SPA shell.
  const serve = async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) {
      return route.abort();
    }
    const p = url.pathname;
    if (p === '/api/auth/session') {
      return route.fulfill({ json: { user: user ?? null } });
    }
    if (p === '/api/auth/methods') {
      return route.fulfill({ json: {} });
    }
    if (p === '/graphql' && user !== undefined) {
      return route.fulfill({
        json: { data: { currentUser: user, serverConfig } },
      });
    }
    if (p === '/plugins/index.json') {
      return route.fulfill({ json: [entry] });
    }
    if (p === `/plugins/${id}/affine-plugin.json`) {
      return route.fulfill({ json: manifest });
    }
    if (p === `/plugins/${id}/dist/renderer.js`) {
      return route.fulfill({ contentType: 'text/javascript', body: script });
    }
    if (
      p.startsWith('/api/') ||
      p.startsWith('/plugins/') ||
      p === '/graphql'
    ) {
      return route.fulfill({ status: 404 });
    }
    const file = resolve(root, extname(p) ? '.' + p : 'index.html');
    if (!file.startsWith(root + sep)) {
      return route.abort();
    }
    return route
      .fulfill({ path: file })
      .catch(() => route.fulfill({ status: 404 }));
  };
  await page.route(/^https?:/, serve);
  await page.goto(origin);
  // Let first-run navigation finish before leaving the welcome document.
  // Reloading the page here can interrupt workspace initialization in WebKit.
  const detail = page.getByTestId('detail-page-header-more-button');
  const home = page.getByTestId('settings-button');
  await detail.or(home).filter({ visible: true }).first().waitFor();
  if (await detail.isVisible()) {
    await page.getByTestId('page-header-back').tap();
  }
  await home.tap();
  const settings = page.getByRole('dialog').filter({
    has: page.getByText('Mobile fixture 1.0.0', { exact: true }),
  });
  await settings.waitFor();
  await settings.getByTestId('page-header-back').tap();
  await settings.waitFor({ state: 'hidden' });
  await page.getByRole('tab', { name: 'New Page' }).tap();
  await page.waitForFunction(
    () =>
      window.mobileContext?.workspaces.current?.activeDocId &&
      window.mounts.some(
        ([scope, id]) =>
          scope === 'mobile-page' &&
          id === mobileContext.workspaces.current.activeDocId
      )
  );
  const doc = await page.evaluate(async () => {
    const ctx = mobileContext;
    if (ctx.node !== undefined) {
      throw new Error('Node is desktop-only');
    }
    const ws = ctx.workspaces.current;
    const doc = await ctx.docs.get(ws, ws.activeDocId);
    const data = doc.records(doc.blocks()[0].id);
    window.write = value => {
      try {
        doc.transact(() => data.set('value', value));
        return data.get('value');
      } catch (error) {
        return String(error);
      }
    };
    return doc.id;
  });
  const checkWrite = value =>
    page.evaluate(value => window.write(value), value);
  assert.equal(await checkWrite(1), 1);
  await page.evaluate(async () => {
    const doc = await mobileContext.docs.current();
    const block = doc.blocks().find(b => b.flavour === 'affine:paragraph');
    window.markers = ['mobile.command', 'mobile.second'].map(command => {
      const marker = mobileContext.ui.registerBlockMarkers(command);
      marker.set(doc.id, [block.id]);
      return marker;
    });
  });
  const marked = page
    .locator('.affine-block-component:has(> .affine-ext-marker)')
    .first();
  // A finger needs 44 pixels. No marker may cover the text or leave the screen.
  const checkMarkers = async count => {
    const buttons = marked.locator(':scope > .affine-ext-marker');
    await expect(buttons).toHaveCount(count);
    const { targets, end, width } = await marked.evaluate(block => {
      const { paddingInlineEnd } = getComputedStyle(block);
      return {
        targets: [...block.querySelectorAll(':scope > .affine-ext-marker')]
          .map(button => button.getBoundingClientRect())
          .map(({ left, right, width, height }) => ({
            left,
            right,
            width,
            height,
          }))
          .sort((a, b) => a.left - b.left),
        end: block.getBoundingClientRect().right - parseFloat(paddingInlineEnd),
        width: document.documentElement.clientWidth,
      };
    });
    const shown = JSON.stringify({ targets, end, width });
    let free = end;
    for (const { left, right, ...size } of targets) {
      assert(size.width >= 44 && size.height >= 44, `Too small: ${shown}`);
      assert(left >= free - 0.5, `Covered: ${shown}`);
      free = right;
    }
    assert(free <= width + 0.5, `Outside of the screen: ${shown}`);
    console.log(`${count} markers: ${shown}`);
  };
  await checkMarkers(2);
  await page.evaluate(() => markers.pop().dispose());
  await checkMarkers(1);
  await page.evaluate(() => markers.pop().dispose());
  await expect(marked).toHaveCount(0);
  console.log('Mobile markers fit beside the text, for two, one and none');
  const toggle = page.getByTestId('readonly-toggle-button');
  await toggle.tap();
  await expect.poll(() => checkWrite(2)).toMatch(/Read-only document/);
  await toggle.tap();
  await expect.poll(() => checkWrite(3)).toBe(3);
  await page.getByRole('button', { name: 'Plugins', exact: true }).tap();
  await page.getByText('Current: ' + doc, { exact: true }).waitFor();
  await page.getByText('Plugin commands', { exact: true }).tap();
  await page.getByRole('button', { name: 'Mobile command', exact: true }).tap();
  await page.waitForFunction(id => window.invoked === id, doc);
  for (const mode of ['edgeless', 'page']) {
    await detail.tap();
    await page.getByTestId('editor-option-menu-mode-switch').tap();
    await page.waitForFunction(
      ({ doc, mode }) => {
        const [scope, id] = window.mounts.at(-1) ?? [];
        return scope === `mobile-${mode}` && id === doc;
      },
      { doc, mode }
    );
    await page.evaluate(() => window.currentEditor.updateComplete);
  }
  assert.deepEqual(editorErrors, []);
  assert.equal(await checkWrite(4), 4);
  console.log(
    'Page → Edgeless → Page: no editor errors, document still writable'
  );
  // Whoever has a board on a phone can also change it.
  await detail.tap();
  await page.getByTestId('editor-option-menu-mode-switch').tap();
  await page.locator('affine-edgeless-root').waitFor();
  const box = async locator => {
    const { x, y, width, height } = await locator.boundingBox();
    return { x, y, right: x + width, bottom: y + height };
  };
  const board = () =>
    page.evaluate(() => {
      const { gfx } = document.querySelector('affine-edgeless-root');
      return gfx.surface.elementModels.map(({ id, type, text }) => {
        const { x, y, w, h } = gfx.getElementById(id).elementBound;
        return {
          type,
          text: text?.toString(),
          place: [x, y],
          middle: gfx.viewport.toViewCoord(x + w / 2, y + h / 2),
        };
      });
    });
  const tools = page.locator('.edgeless-toolbar-container');
  const zoom = page.locator('mobile-zoom-ruler');
  const senior = page.locator('.senior-tool-item').first();
  const following = page.locator('.senior-nav-button-wrapper.next icon-button');
  const drag = async (x, y, half = () => {}) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 45, y + 30, { steps: 4 });
    await half();
    await page.mouse.move(x + 90, y + 60, { steps: 4 });
    await page.mouse.up();
  };
  /** Only Chromium can move a finger here. */
  const cdp = safari ? null : await page.context().newCDPSession(page);
  const swipe = async (x, y) => {
    if (!cdp) return drag(x, y);
    const touch = (type, by) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: type === 'touchEnd' ? [] : [{ x: x + by, y: y + by / 2 }],
      });
    await touch('touchStart', 0);
    for (const by of [10, 30, 50, 70]) await touch('touchMove', by);
    await touch('touchEnd');
  };
  await following.tap();
  const pen = await box(senior);
  await page.touchscreen.tap(pen.x + 24, pen.y + 34);
  await page.locator('edgeless-pen-menu').waitFor();
  // The buttons to zoom once lay over the first tool.
  for (const other of [tools, page.locator('edgeless-pen-menu')]) {
    assert((await box(zoom)).bottom <= (await box(other)).y);
  }
  await drag(200, 90);
  await expect
    .poll(async () => (await board()).map(({ type }) => type))
    .toEqual(['brush']);
  await following.tap();
  await senior.tap();
  await page.locator('edgeless-shape-menu').waitFor();
  await drag(50, 90);
  await expect.poll(async () => (await board())[1]?.type).toBe('shape');
  // Two taps are a double click, although each has a pointer of its own.
  let [x, y] = (await board())[1].middle;
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await page
    .locator('edgeless-shape-text-editor')
    .waitFor({ state: 'attached' });
  await page.keyboard.type('On a phone');
  await page.touchscreen.tap(30, y + 150);
  await expect.poll(async () => (await board())[1].text).toBe('On a phone');
  // The button says read-only: the open board moves under the finger, and the
  // shape on it stays. It can move again without a reload.
  const { place } = (await board())[1];
  await page.touchscreen.tap(x, y);
  await page.evaluate(() => {
    const { canvas } = window.mobileContext;
    window.canvasStates = [];
    window.canvasListener = canvas.onDidChange(now =>
      canvasStates.push([now?.readonly, now?.readonlyReason])
    );
  });
  await toggle.tap();
  await swipe(x, y);
  await page.waitForTimeout(300);
  let shape = (await board())[1];
  assert.deepEqual(shape.place, place);
  assert.notDeepEqual(shape.middle, [x, y]);
  await toggle.tap();
  // Plugins hear of it as well.
  assert.deepEqual(
    await page.evaluate(() => {
      canvasListener.dispose();
      return canvasStates;
    }),
    [
      [true, 'user-mode'],
      [false, undefined],
    ]
  );
  await page.touchscreen.tap(...shape.middle);
  // Also if it comes while the shape is under the finger.
  await drag(...shape.middle, async () => {
    assert.notDeepEqual((await board())[1].place, place);
    await page.evaluate(() => {
      document.querySelector('affine-edgeless-root').store.readonly = true;
    });
  });
  await page.waitForTimeout(300);
  shape = (await board())[1];
  assert.deepEqual(shape.place, place);
  await page.evaluate(() => {
    document.querySelector('affine-edgeless-root').store.readonly = false;
  });
  await page.touchscreen.tap(...shape.middle);
  await swipe(...shape.middle);
  await expect.poll(async () => (await board())[1].place).not.toEqual(place);
  [x, y] = (await board())[1].middle;
  console.log('Read-only: nothing moves on the open board, and then it does');
  await page.touchscreen.tap(30, y + 150);
  await page.touchscreen.tap(x, y);
  // The selected shape gets its buttons, over everything else.
  const selected = page.locator('editor-toolbar');
  await selected.waitFor();
  assert((await box(selected)).bottom <= (await box(zoom)).y);
  await selected.getByRole('button').last().tap();
  await page.getByText('Delete', { exact: true }).last().tap();
  await expect.poll(async () => (await board()).length).toBe(1);
  await detail.tap();
  await page.getByTestId('editor-option-menu-mode-switch').tap();
  await page.locator('affine-page-root').waitFor();
  await page.evaluate(() => window.currentEditor.updateComplete);
  assert.deepEqual(editorErrors, []);
  console.log('Board: drawn, a shape with text, selected and deleted');
  // With no markers, mounting the root can be the last DOM notification
  // before the editor service publishes its new container.
  const opened = await page.evaluate(async () => {
    const api = mobileContext.canvas;
    const events = [];
    const listener = api.onDidChange(canvas => events.push(canvas?.docId));
    try {
      const canvas = await api.open();
      return {
        id: canvas.docId,
        active: canvas.active && canvas === api.current(),
        last: events.at(-1),
      };
    } finally {
      listener.dispose();
    }
  });
  assert.deepEqual(opened, { id: doc, active: true, last: doc });
  assert.deepEqual(editorErrors, []);
  console.log('Canvas open and notification matched the active document');
  console.log(
    `Mobile ${browser.browserType().name()}: settings, live write permission, sheet, command and scopes`,
    await page.evaluate(() => mounts)
  );

  // What was moved to the trash can be found and restored.
  await detail.tap();
  await page.getByText('Move to trash', { exact: true }).tap();
  await page.getByRole('button', { name: 'Delete', exact: true }).tap();
  await page.getByRole('tab', { name: 'home' }).tap();
  await page.getByTestId('navigation-panel-trash').tap();
  const restore = page.getByTestId('restore-page-button');
  await restore.waitFor();
  const { width, height } = page.viewportSize();
  await page.setViewportSize({ width: 320, height });
  await expect(restore).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width, height });
  await restore.tap();
  await expect(restore).toHaveCount(0);
  await page.getByTestId('page-header-back').tap();
  await page.getByTestId('navigation-panel-trash').waitFor();
  assert.deepEqual(editorErrors, []);
  console.log('Trash: found from the first page, note restored');

  // Links that a server sends for invitations and passwords.
  user = null;
  const guest = await browser.newPage(
    devices[safari ? 'iPhone 14' : 'Pixel 5']
  );
  guest.setDefaultTimeout(45000);
  guest.on('pageerror', error => editorErrors.push(error.message));
  await guest.route(/^https?:/, serve);
  await guest.goto(`${origin}/auth/changePassword?token=one&userId=two`);
  await guest.getByPlaceholder('Confirm password').waitFor();
  await guest.goto(`${origin}/sign-in?error=Wrong+code`);
  await guest.getByText('Unable to sign in').first().waitFor();
  // No address leaves anybody without a way back.
  await guest.goto(`${origin}/signIn`);
  await guest.getByRole('button', { name: 'Continue with email' }).waitFor();
  for (const path of ['/nowhere', '/template/import', '/auth/nothing']) {
    await guest.goto(origin + path);
    await guest.getByRole('button', { name: 'Back to my Content' }).tap();
    await guest.waitForURL(url => !url.href.includes(path));
    await guest.getByTestId('not-found').waitFor({ state: 'detached' });
  }
  await guest.goto(`${origin}/invite/one`);
  const invited = '/sign-in?redirect_uri=%2Finvite%2Fone';
  await guest.waitForURL(origin + invited);
  await guest.getByRole('button', { name: 'Continue with email' }).waitFor();
  // Whoever has signed in comes back to where the link leads.
  user = {
    id: 'anna',
    name: 'Anna',
    email: 'anna@example.test',
    avatarUrl: null,
    emailVerified: true,
  };
  await guest.goto(origin + invited);
  await guest.waitForURL(`${origin}/invite/one`);
  assert.deepEqual(editorErrors, []);
  console.log('Links for a new password and to an invitation, also signed out');
} finally {
  await browser.close();
}
