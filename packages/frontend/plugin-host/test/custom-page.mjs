// Real editors in a browser, with the plugin of fixtures/custom-native.mjs.
// Scripts that use it take --webkit. BA_ONLY runs only the checks whose name
// contains it, BA_DEBUG prints the console and BA_SHOTS saves failures there.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

import { serveEditor } from './editor-fixture.mjs';

export const isWebKit = process.argv.includes('--webkit');
const fixture = name => resolve(import.meta.dirname, 'fixtures', name);
const { outputFiles } = await build({
  entryPoints: [fixture('custom-native.mjs')],
  bundle: true,
  format: 'esm',
  // Browsers do not have the accessor keyword of BlockSuite's decorators.
  target: 'es2022',
  minifyWhitespace: true,
  minifySyntax: true,
  write: false,
  logLevel: 'error',
  define: { 'process.env.NODE_ENV': '"production"', BUILD_CONFIG: '{}' },
  alias: { yjs: fileURLToPath(import.meta.resolve('yjs')) },
  jsx: 'automatic',
  loader: { '.wasm': 'empty', '.png': 'empty', '.svg': 'dataurl' },
  plugins: [
    {
      name: 'runtime',
      setup: builder =>
        builder.onResolve({ filter: /^\.\/runtime$/ }, () => ({
          path: fixture('command-targets-runtime.mjs'),
        })),
    },
  ],
});
const server = await serveEditor(outputFiles[0].contents);
const browser = await (isWebKit ? webkit : chromium).launch();
const only = process.env.BA_ONLY ?? '';
const failures = [];
export async function check(name, run) {
  if (!name.includes(only)) {
    return;
  }
  const context = await browser.newContext({
    viewport: { width: 1100, height: 800 },
    ...(isWebKit ? {} : { permissions: ['clipboard-read', 'clipboard-write'] }),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(isWebKit ? 20_000 : 8000);
  const errors = [];
  page.on('pageerror', error => {
    // The browser only says that it goes on in the next frame.
    if (!String(error).includes('ResizeObserver loop')) {
      errors.push(String(error));
    }
  });
  if (process.env.BA_DEBUG) {
    page.on('console', message => console.log('  >', message.text()));
  }
  try {
    // Embedded previews use pretend providers. Never contact an external
    // site, even from a frame or popup created by the editor.
    const { origin } = new URL(server.origin);
    await context.route(
      url =>
        ['https:', 'http:'].includes(url.protocol) && url.origin !== origin,
      route =>
        route.fulfill({
          contentType: 'text/html; charset=utf-8',
          body: '<!doctype html>',
        })
    );
    await page.goto(server.origin, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });
    await page.waitForFunction(() => window.ready);
    await run(page);
    assert.deepEqual(errors, []);
    console.log('ok', name);
  } catch (error) {
    failures.push(name);
    console.error('not ok', name, error, errors);
    if (process.env.BA_SHOTS) {
      await page.screenshot({
        path: `${process.env.BA_SHOTS}/${name.replaceAll(/\W+/g, '-')}.png`,
      });
    }
  } finally {
    await context.close();
  }
}

export const mod = 'Control';
export const settle = page => page.waitForTimeout(150);
/**
 * Keep an async task alive in the document and return its serializable result.
 * Chromium can collect an unreferenced promise while Playwright waits for it.
 * Playwright then reports a navigation even though the page is still open.
 */
export async function runTask(page, task, input) {
  // Retain the task and its Playwright-serialized input in this document
  // until completion, including an explicit undefined in an options tuple.
  await page.evaluate(value => {
    window.task = { input: value };
  }, input);
  await page.evaluate(`void (async () => {
    const state = window.task;
    try {
      state.pending = (${task})(state.input);
      state.result = await state.pending;
    } catch (error) {
      state.error = String(error?.stack ?? error);
    } finally {
      state.done = true;
    }
  })()`);
  await page.waitForFunction(() => window.task.done);
  const { error, result } = await page.evaluate(() => {
    const { error, result } = window.task;
    delete window.task;
    return { error, result };
  });
  assert.equal(error, undefined);
  return result;
}
export const tree = page => page.evaluate(() => tree());
/** What the user can read in the note, without fields and hidden text. */
export const visible = page =>
  page.evaluate(() =>
    [...document.querySelectorAll('affine-note v-line, affine-note .card b')]
      .filter(el => el.checkVisibility() && el.textContent.trim())
      .map(el => el.textContent.replaceAll(/[\u200b\ufeff]/g, '').trim())
      .filter(Boolean)
  );
/** Put the caret in a visible line, at its end or its start. */
export const caret = async (page, text, key = 'End') => {
  await page
    .locator('affine-note v-line')
    .filter({ hasText: text, visible: true })
    .last()
    .click();
  await page.keyboard.press(key);
  await settle(page);
};
export const undo = async (page, key = `${mod}+z`) => {
  await page.keyboard.press(key);
  await settle(page);
};

/** Drag a block with its handle to the upper or lower edge of another one. */
export async function drag(page, from, to, place) {
  await page.evaluate(() => {
    window.dragged = false;
    window.addEventListener('dragstart', () => (window.dragged = true), true);
  });
  // The handle moves as the pointer does, so the first press can miss it.
  for (let i = 0; i < 5 && !(await page.evaluate(() => dragged)); i++) {
    await page.mouse.up();
    await page.mouse.move(2, 2);
    const box = await page.locator(from).first().boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 });
    const grabber = page.locator('.affine-drag-handle-grabber');
    await grabber.waitFor();
    await settle(page);
    const { x, y, width, height } = await grabber.boundingBox();
    await page.mouse.move(x + width / 2, y + height / 2, { steps: 2 });
    await page.mouse.down();
    await page.mouse.move(x + 20, y + height / 2, { steps: 4 });
  }
  assert(await page.evaluate(() => dragged));
  const { x, y, height } = await page.locator(to).first().boundingBox();
  const at = place === 'before' ? y + 1 : y + height - 1;
  await page.mouse.move(x + 30, at - 8, { steps: 8 });
  await page.mouse.move(x + 30, at, { steps: 4 });
  await page.mouse.up();
  await settle(page);
}

export async function finish() {
  try {
    await browser.close();
  } finally {
    server.close();
  }
  console.log(failures.length ? `${failures.length} failed` : 'All passed');
  process.exitCode = failures.length ? 1 : 0;
}
