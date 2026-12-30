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
      // The keyboard of a phone lies over the lower end of the page.
      const { get } = Object.getOwnPropertyDescriptor(
        VisualViewport.prototype,
        'height'
      );
      window.keyboardHeight = 0;
      Object.defineProperty(VisualViewport.prototype, 'height', {
        get() {
          return get.call(this) - keyboardHeight;
        },
      });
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
  await expect
    .poll(() => page.evaluate(() => canvasStates))
    .toEqual([[true, 'user-mode']]);
  await swipe(x, y);
  // Chromium can consume the next tap to stop a fling. It then dispatches
  // touchend on the mode button without a click. Leave a full gesture gap.
  await page.waitForTimeout(cdp ? 650 : 300);
  let shape = (await board())[1];
  assert.deepEqual(shape.place, place);
  assert.notDeepEqual(shape.middle, [x, y]);
  await toggle.tap();
  // Plugins hear of it as well.
  await expect
    .poll(() => page.evaluate(() => canvasStates))
    .toEqual([
      [true, 'user-mode'],
      [false, undefined],
    ]);
  await page.evaluate(() => canvasListener.dispose());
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
  // The line with the cursor stays between the bar at the top and the keyboard,
  // also when the text grows. The app gets smaller for a keyboard, and in a browser
  // it lies over the page.
  const size = page.viewportSize();
  const setKeyboard = async (isOver, height) => {
    if (!isOver) {
      return page.setViewportSize({ ...size, height: size.height - height });
    }
    await page.evaluate(height => {
      window.keyboardHeight = height;
      visualViewport.dispatchEvent(new Event('resize'));
    }, height);
  };
  const checkCursor = async () => {
    const { top, bottom, scrolled } = await page.evaluate(() => {
      const { focusNode, focusOffset } = getSelection();
      const range = document.createRange();
      range.setStart(focusNode, focusOffset);
      const rect = Array.from(range.getClientRects()).at(-1);
      const element =
        focusNode instanceof Element ? focusNode : focusNode.parentElement;
      const { top, bottom } =
        rect && (rect.height > 0 || rect.width > 0)
          ? rect
          : element.closest('v-line').getBoundingClientRect();
      return { top, bottom, scrolled: scrollY };
    });
    const bar = await box(
      page.getByTestId('mobile-page-header').filter({ visible: true }).first()
    );
    const end = await page.evaluate(() => visualViewport.height);
    const lowest = Math.min(end, (await box(tools)).y);
    assert(
      top >= bar.bottom && bottom <= lowest,
      `The cursor is at ${top}–${bottom}, not in ${bar.bottom}–${lowest}`
    );
    assert.equal(scrolled, 0);
  };
  const cursorIsInSight = () =>
    expect(async () => {
      await checkCursor();
      // And it stays there.
      await page.waitForTimeout(700);
      await checkCursor();
    }).toPass({ timeout: 15000 });
  for (const kind of ['shape', 'text', 'note']) {
    for (const isOver of [false, true]) {
      for (const isLow of [false, true]) {
        const [id, ...middle] = await page.evaluate(
          ({ kind, isLow }) => {
            const { gfx, store } = document.querySelector(
              'affine-edgeless-root'
            );
            const { viewport } = gfx;
            viewport.setViewport(1, [9000, 9000]);
            const y = isLow ? viewport.height - 340 : 60;
            const xywh = `[${viewport.toModelCoord(130, y)},220,92]`;
            const add = (flavour, parent) => {
              const id = store.addBlock(flavour, { xywh }, parent);
              store.addBlock('affine:paragraph', {}, id);
              return id;
            };
            const id = {
              shape: () =>
                gfx.surface.addElement({
                  type: 'shape',
                  shapeType: 'rect',
                  filled: true,
                  xywh,
                }),
              text: () => add('affine:edgeless-text', gfx.surface.id),
              note: () => add('affine:note', store.root.id),
            }[kind]();
            return [id, 240, y + (kind === 'text' ? 12 : 46)];
          },
          { kind, isLow }
        );
        await page.waitForTimeout(300);
        await page.touchscreen.tap(...middle);
        await page.touchscreen.tap(...middle);
        await page.waitForFunction(
          () => document.activeElement?.isContentEditable
        );
        await setKeyboard(isOver, 250);
        await cursorIsInSight();
        const newLine = kind === 'shape' ? 'Shift+Enter' : 'Enter';
        for (let line = 0; line < 14; line++) {
          await page.keyboard.type('Line');
          await page.keyboard.press(newLine);
        }
        await cursorIsInSight();
        await setKeyboard(isOver, 0);
        await page.evaluate(id => {
          const { gfx, store } = document.querySelector('affine-edgeless-root');
          document.activeElement.blur();
          gfx.selection.clear();
          if (store.getBlock(id)) store.deleteBlock(store.getBlock(id).model);
          else gfx.surface.deleteElement(id);
        }, id);
      }
    }
  }
  // A cursor that starts under the top bar with an overlay keyboard pans back into view.
  const [underBarId, underBarTapX, underBarTapY] = await page.evaluate(() => {
    const { gfx, store } = document.querySelector('affine-edgeless-root');
    const { viewport } = gfx;
    viewport.setViewport(1, [15000, 9000]);
    const y = 200;
    const xywh = `[${viewport.toModelCoord(100, y)},220,92]`;
    const id = store.addBlock('affine:note', { xywh }, store.root.id);
    store.addBlock('affine:paragraph', {}, id);
    return [id, 210, y + 46];
  });
  await page.waitForTimeout(300);
  await page.touchscreen.tap(underBarTapX, underBarTapY);
  await page.touchscreen.tap(underBarTapX, underBarTapY);
  await page.waitForFunction(() => document.activeElement?.isContentEditable);
  await page.waitForTimeout(700);
  const underBarHeader = await box(
    page.getByTestId('mobile-page-header').filter({ visible: true }).first()
  );
  const underBarBeforeTop = await page.evaluate(async headerBottom => {
    const { gfx } = document.querySelector('affine-edgeless-root');
    const { focusNode } = getSelection();
    const element =
      focusNode instanceof Element ? focusNode : focusNode.parentElement;
    const vLine = element.closest('v-line');
    const currentTop = vLine.getBoundingClientRect().top;
    const targetTop = Math.max(4, headerBottom - 24);
    const scale = gfx.viewport.zoom * gfx.viewport.viewScale;
    gfx.viewport.setCenter(
      gfx.viewport.centerX,
      gfx.viewport.centerY + (currentTop - targetTop) / scale,
      true,
      false
    );
    await new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    );
    return vLine.getBoundingClientRect().top;
  }, underBarHeader.bottom);
  assert(
    underBarBeforeTop < underBarHeader.bottom,
    `Expected cursor to start under top bar (${underBarBeforeTop} < ${underBarHeader.bottom})`
  );
  await setKeyboard(true, 250);
  await cursorIsInSight();
  await setKeyboard(true, 0);
  await page.evaluate(id => {
    const { gfx, store } = document.querySelector('affine-edgeless-root');
    document.activeElement.blur();
    gfx.selection.clear();
    store.deleteBlock(store.getBlock(id).model);
  }, underBarId);

  // A wide centered shape keeps its empty-line caret centered instead of panning off-screen.
  const [centeredId, centeredTapX, centeredTapY] = await page.evaluate(() => {
    const { gfx } = document.querySelector('affine-edgeless-root');
    const { viewport } = gfx;
    viewport.setViewport(1, [20000, 9000]);
    const y = 200;
    const width = viewport.width * 2 + 120;
    const left = (viewport.width - width) / 2;
    const xywh = `[${viewport.toModelCoord(left, y)},${width},120]`;
    const id = gfx.surface.addElement({
      type: 'shape',
      shapeType: 'rect',
      filled: true,
      xywh,
    });
    return [id, viewport.width / 2, y + 60];
  });
  await page.waitForTimeout(300);
  await page.touchscreen.tap(centeredTapX, centeredTapY);
  await page.touchscreen.tap(centeredTapX, centeredTapY);
  await page.waitForFunction(() => document.activeElement?.isContentEditable);
  await setKeyboard(true, 250);
  await page.keyboard.type('Centered');
  await page.keyboard.press('Shift+Enter');
  const checkCenteredEmptyLine = async () => {
    const state = await page.evaluate(() => {
      const { focusNode } = getSelection();
      const element =
        focusNode instanceof Element ? focusNode : focusNode.parentElement;
      const vLine = element.closest('v-line');
      const vText = vLine.querySelector('[data-v-text]');
      const lineRect = vLine.getBoundingClientRect();
      const textRect = vText?.getBoundingClientRect();
      const caretRect =
        textRect && (textRect.height > 0 || textRect.width > 0)
          ? textRect
          : new DOMRect(
              (lineRect.left + lineRect.right) / 2,
              lineRect.top,
              0,
              lineRect.height
            );
      return {
        textAlign: getComputedStyle(vLine).textAlign,
        lineLeft: lineRect.left,
        lineRight: lineRect.right,
        caretX: (caretRect.left + caretRect.right) / 2,
        top: caretRect.top,
        bottom: caretRect.bottom,
        viewLeft: visualViewport.offsetLeft,
        viewRight: visualViewport.offsetLeft + visualViewport.width,
        viewBottom: visualViewport.offsetTop + visualViewport.height,
        scrolled: scrollY,
      };
    });
    const bar = await box(
      page.getByTestId('mobile-page-header').filter({ visible: true }).first()
    );
    const lowest = Math.min(state.viewBottom, (await box(tools)).y);
    assert.equal(state.textAlign, 'center');
    assert(
      state.lineLeft < state.viewLeft && state.lineRight > state.viewRight,
      `Expected wide centered shape to overflow both edges: ${JSON.stringify(state)}`
    );
    assert(
      state.caretX >= state.viewLeft + 8 && state.caretX <= state.viewRight - 8,
      `Centered empty-line caret panned off-screen: ${JSON.stringify(state)}`
    );
    assert(
      state.top >= bar.bottom && state.bottom <= lowest,
      `Centered cursor is at ${state.top}–${state.bottom}, not in ${bar.bottom}–${lowest}`
    );
    assert.equal(state.scrolled, 0);
  };
  await expect(async () => {
    await checkCenteredEmptyLine();
    await page.waitForTimeout(700);
    await checkCenteredEmptyLine();
  }).toPass({ timeout: 15000 });
  await setKeyboard(true, 0);
  await page.evaluate(id => {
    const { gfx } = document.querySelector('affine-edgeless-root');
    document.activeElement.blur();
    gfx.selection.clear();
    gfx.surface.deleteElement(id);
  }, centeredId);

  // An empty RTL line starting under the top bar and off the right edge recovers
  // to the right edge instead of panning off-screen to the left edge.
  assert.equal(
    await page.evaluate(() =>
      Boolean(
        document.querySelector('affine-edgeless-root').std.getOptional({
          identifierName: 'LifeCycleWatcher',
          variant: 'cursor-in-view',
        })
      )
    ),
    true
  );
  const [rtlId, viewWidth] = await page.evaluate(() => {
    const { gfx, store } = document.querySelector('affine-edgeless-root');
    const { viewport } = gfx;
    viewport.setViewport(1, [25000, 9000]);
    const y = 200;
    const width = viewport.width + 240;
    const left = viewport.width - 40 - width;
    const xywh = `[${viewport.toModelCoord(left, y)},${width},92]`;
    const id = store.addBlock('affine:note', { xywh }, store.root.id);
    store.addBlock('affine:paragraph', {}, id);
    return [id, viewport.width];
  });
  const rtlNote = page.locator(`[data-block-id="${rtlId}"]`);
  await rtlNote.waitFor();
  await page.waitForTimeout(300);
  const rtlBox = await box(rtlNote);
  const rtlTapX = Math.max(
    rtlBox.x + 24,
    Math.min(rtlBox.right - 40, viewWidth - 40)
  );
  const rtlTapY = (rtlBox.y + rtlBox.bottom) / 2;
  await page.touchscreen.tap(rtlTapX, rtlTapY);
  await page.touchscreen.tap(rtlTapX, rtlTapY);
  await page.waitForFunction(id => {
    const note = document.querySelector(`[data-block-id="${id}"]`);
    return Boolean(
      document.activeElement?.isContentEditable &&
      note?.contains(document.activeElement)
    );
  }, rtlId);
  await page.keyboard.insertText('سلام');
  await page.waitForFunction(id => {
    const note = document.querySelector(`[data-block-id="${id}"]`);
    const first = note?.querySelector('affine-paragraph v-line');
    return Boolean(first?.textContent?.includes('سلام'));
  }, rtlId);
  await page.keyboard.press('Enter');
  await page.waitForFunction(id => {
    const note = document.querySelector(`[data-block-id="${id}"]`);
    const paragraphs = note?.querySelectorAll('affine-paragraph');
    const second = paragraphs?.[1];
    const { focusNode } = getSelection();
    if (!second || !focusNode || !second.contains(focusNode)) return false;
    const element =
      focusNode instanceof Element ? focusNode : focusNode.parentElement;
    const vLine = element?.closest('v-line');
    return Boolean(
      vLine &&
      second.model?.props?.text?.length === 0 &&
      getComputedStyle(vLine).direction === 'rtl'
    );
  }, rtlId);
  // Wait for CursorInView's settle window to finish panning after Enter.
  await page.evaluate(async () => {
    const { gfx } = document.querySelector('affine-edgeless-root');
    const deadline = performance.now() + 4000;
    let lastX = gfx.viewport.centerX;
    let lastY = gfx.viewport.centerY;
    let stillSince = performance.now();
    while (performance.now() < deadline) {
      await new Promise(resolve => requestAnimationFrame(resolve));
      const { centerX, centerY } = gfx.viewport;
      if (Math.abs(centerX - lastX) > 0.5 || Math.abs(centerY - lastY) > 0.5) {
        lastX = centerX;
        lastY = centerY;
        stillSince = performance.now();
      } else if (performance.now() - stillSince >= 700) {
        return;
      }
    }
  });
  const rtlHeader = await box(
    page.getByTestId('mobile-page-header').filter({ visible: true }).first()
  );
  const rtlBefore = await page.evaluate(async headerBottom => {
    const { gfx } = document.querySelector('affine-edgeless-root');
    const { focusNode } = getSelection();
    const element =
      focusNode instanceof Element ? focusNode : focusNode.parentElement;
    const vLine = element.closest('v-line');
    const current = vLine.getBoundingClientRect();
    const targetTop = Math.max(4, headerBottom - 24);
    const targetRight = visualViewport.offsetLeft + visualViewport.width + 40;
    const scale = gfx.viewport.zoom * gfx.viewport.viewScale;
    gfx.viewport.setCenter(
      gfx.viewport.centerX + (current.right - targetRight) / scale,
      gfx.viewport.centerY + (current.top - targetTop) / scale,
      true,
      false
    );
    await new Promise(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    );
    const shifted = vLine.getBoundingClientRect();
    return {
      direction: getComputedStyle(vLine).direction,
      left: shifted.left,
      right: shifted.right,
      top: shifted.top,
      viewLeft: visualViewport.offsetLeft,
      viewRight: visualViewport.offsetLeft + visualViewport.width,
    };
  }, rtlHeader.bottom);
  assert.equal(rtlBefore.direction, 'rtl');
  assert(
    rtlBefore.top < rtlHeader.bottom,
    `Expected RTL line to start under top bar: ${JSON.stringify(rtlBefore)}`
  );
  assert(
    rtlBefore.right > rtlBefore.viewRight &&
      rtlBefore.left < rtlBefore.viewLeft,
    `Expected RTL line to start off-screen on both edges: ${JSON.stringify(rtlBefore)}`
  );
  await setKeyboard(true, 250);
  const checkRtlEdge = async () => {
    const state = await page.evaluate(() => {
      const { focusNode } = getSelection();
      const element =
        focusNode instanceof Element ? focusNode : focusNode.parentElement;
      const vLine = element.closest('v-line');
      const rect = vLine.getBoundingClientRect();
      return {
        direction: getComputedStyle(vLine).direction,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        viewLeft: visualViewport.offsetLeft,
        viewRight: visualViewport.offsetLeft + visualViewport.width,
        viewBottom: visualViewport.offsetTop + visualViewport.height,
        scrolled: scrollY,
      };
    });
    const bar = await box(
      page.getByTestId('mobile-page-header').filter({ visible: true }).first()
    );
    const lowest = Math.min(state.viewBottom, (await box(tools)).y);
    assert.equal(state.direction, 'rtl');
    assert(
      state.left < state.viewLeft,
      `Expected wide RTL line to extend left of viewport: ${JSON.stringify(state)}`
    );
    assert(
      state.right >= state.viewLeft && state.right <= state.viewRight,
      `RTL empty-line right edge panned off-screen: ${JSON.stringify(state)}`
    );
    assert(
      state.top >= bar.bottom && state.bottom <= lowest,
      `RTL cursor is at ${state.top}–${state.bottom}, not in ${bar.bottom}–${lowest}`
    );
    assert.equal(state.scrolled, 0);
  };
  await expect(async () => {
    await checkRtlEdge();
    await page.waitForTimeout(700);
    await checkRtlEdge();
  }).toPass({ timeout: 15000 });
  await page.keyboard.press('Enter');
  await expect(async () => {
    await checkRtlEdge();
    await page.waitForTimeout(700);
    await checkRtlEdge();
  }).toPass({ timeout: 15000 });
  await setKeyboard(true, 0);
  await page.evaluate(id => {
    const { gfx, store } = document.querySelector('affine-edgeless-root');
    document.activeElement.blur();
    gfx.selection.clear();
    store.deleteBlock(store.getBlock(id).model);
  }, rtlId);
  assert.deepEqual(editorErrors, []);
  console.log('Board: the cursor stays in sight over a keyboard');
  await detail.tap();
  await page.getByTestId('editor-option-menu-mode-switch').tap();
  await page.locator('affine-page-root').waitFor();
  await page.evaluate(() => window.currentEditor.updateComplete);
  // Mobile page mode does not register the edgeless cursor watcher and still edits cleanly.
  assert.equal(
    await page.evaluate(() =>
      Boolean(
        document.querySelector('affine-page-root').std.getOptional({
          identifierName: 'LifeCycleWatcher',
          variant: 'cursor-in-view',
        })
      )
    ),
    false
  );
  const pageParagraph = page
    .locator('affine-page-root affine-paragraph .inline-editor')
    .first();
  await pageParagraph.tap();
  await page.waitForFunction(() => document.activeElement?.isContentEditable);
  await setKeyboard(true, 250);
  await page.keyboard.type('In page mode');
  await page.waitForTimeout(300);
  await setKeyboard(true, 0);
  await expect(pageParagraph).toContainText('In page mode');
  await page.evaluate(() => {
    document.activeElement?.blur();
    window.scrollTo(0, 0);
  });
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
  const confirmDelete = page.getByRole('button', {
    name: 'Delete',
    exact: true,
  });
  await confirmDelete.tap();
  await confirmDelete.waitFor({ state: 'hidden' });
  await detail.waitFor({ state: 'hidden' });
  const homeTab = page.getByRole('tab', { name: 'home' });
  await homeTab.waitFor();
  await homeTab.tap();
  const trash = page.getByTestId('navigation-panel-trash');
  await trash.waitFor();
  await trash.tap();
  const restore = page.getByTestId('restore-page-button');
  await restore.waitFor();
  const { width, height } = page.viewportSize();
  await page.setViewportSize({ width: 320, height });
  await page.waitForFunction(w => window.innerWidth === w, 320);
  await expect(restore).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width, height });
  await page.waitForFunction(w => window.innerWidth === w, width);
  await expect(restore).toBeInViewport({ ratio: 1 });
  await restore.tap();
  await expect(restore).toHaveCount(0);
  const back = page.getByTestId('page-header-back').filter({ visible: true });
  await expect(back).toBeInViewport({ ratio: 1 });
  await back.tap();
  await trash.waitFor();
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
