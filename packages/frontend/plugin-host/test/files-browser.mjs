// The browser parts of ctx.files and ctx.clipboard: dialogs, downloads, picture
// conversion and real file streams. Add --webkit for the other engine.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const isWebKit = process.argv.includes('--webkit');
const { outputFiles } = await build({
  stdin: {
    contents: `
      import { platformFiles } from './files';
      import { Lifetime } from './lifetime';
      window.lifetime = new Lifetime();
      Object.assign(window, platformFiles(window.lifetime));
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  write: false,
});
const root = await mkdtemp(join(tmpdir(), 'files-browser-'));
const browser = await (isWebKit ? webkit : chromium).launch();
try {
  const context = await browser.newContext({
    acceptDownloads: true,
    permissions: isWebKit ? [] : ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  await page.route('**/*', route =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><button>Run</button>',
    })
  );
  await page.goto('http://localhost:33177/');
  await page.addScriptTag({ content: outputFiles[0].text });

  // Headless Chromium has the real function and cancels its dialog.
  assert.equal(
    await page.evaluate(() => files.openForWrite('a.json')),
    isWebKit ? 'unsupported' : 'cancelled'
  );

  // Runs a function in a click handler, as plugins do.
  const click = async (run, arg) => {
    await page.evaluate(
      ([source, arg]) => {
        const run = (0, eval)(`(${source})`);
        document.querySelector('button').onclick = () => {
          window.result = run(arg).then(
            value => ({ value }),
            error => ({ error: `${error.name} ${error.code}` })
          );
        };
      },
      [run.toString(), arg]
    );
    await page.click('button');
  };
  const result = () => page.evaluate(() => window.result);

  const download = page.waitForEvent('download');
  await click(() => files.save('a/b.txt', new Blob(['متن'])));
  const file = await download;
  assert.equal(file.suggestedFilename(), 'a_b.txt');
  assert.equal(await readFile(await file.path(), 'utf8'), 'متن');
  assert.deepEqual(await result(), { value: 'started' });

  await mkdir(join(root, 'notes/2026'), { recursive: true });
  await writeFile(join(root, 'notes/a.md'), 'first');
  await writeFile(join(root, 'notes/2026/b.md'), 'second');
  let chooser = page.waitForEvent('filechooser');
  await click(async () => {
    const picked = await files.pick({ accept: ['.md'], multiple: true });
    return Promise.all(picked.map(file => file.text()));
  });
  await (
    await chooser
  ).setFiles([join(root, 'notes/a.md'), join(root, 'notes/2026/b.md')]);
  assert.deepEqual(await result(), { value: ['first', 'second'] });
  chooser = page.waitForEvent('filechooser');
  await click(async () => {
    const picked = await files.pickDirectory();
    const read = picked.map(async ({ path, file }) => [
      path,
      await file.text(),
    ]);
    return (await Promise.all(read)).sort();
  });
  await (await chooser).setFiles(join(root, 'notes'));
  assert.deepEqual(await result(), {
    value: [
      ['notes/2026/b.md', 'second'],
      ['notes/a.md', 'first'],
    ],
  });

  if (!isWebKit) {
    // Playwright cannot answer the save dialog. A file of the private file
    // system has the same handle and streams.
    await page.evaluate(() => {
      window.showSaveFilePicker = async ({ suggestedName }) => {
        const directory = await navigator.storage.getDirectory();
        return directory.getFileHandle(suggestedName, { create: true });
      };
    });
    await click(async () => {
      const file = await files.openForWrite('backup.json');
      const stored = async () => {
        const directory = await navigator.storage.getDirectory();
        const handle = await directory.getFileHandle(file.name);
        return (await handle.getFile()).text();
      };
      const long = 'x'.repeat(5_000_000);
      const first = file.write(new Blob([long]));
      const second = file.write(new Blob(['short']));
      await first;
      await second;
      const states = [await stored()];
      const controller = new AbortController();
      const { signal } = controller;
      const aborted = file.write(new Blob([long]), { signal });
      setTimeout(() => controller.abort());
      states.push(await aborted.catch(error => error.name), await stored());
      const last = file.write(new Blob([long]));
      setTimeout(() => file.dispose());
      states.push(await last.catch(error => error.name), await stored());
      states.push(await file.write(new Blob(['x'])).catch(e => e.code));
      return states;
    });
    assert.deepEqual(await result(), {
      value: ['short', 'AbortError', 'short', 'AbortError', 'short', 'closed'],
    });
  }

  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="7" height="5"><rect width="7" height="5" fill="red"/></svg>';
  await click(
    async svg =>
      clipboard.write({
        text: 'plain متن',
        html: '<b>rich</b>',
        image: new Blob([svg], { type: 'image/svg+xml' }),
      }),
    svg
  );
  assert.deepEqual(await result(), { value: undefined });
  if (isWebKit) {
    // This build gives no clipboard permission without a system prompt.
    await click(() => clipboard.read());
    const { value, error } = await result();
    assert(value || error === 'PluginError permission_denied', error);
    console.log('WebKit clipboard read:', error ?? value);
  } else {
    await click(async () => {
      const { text, html, images } = await clipboard.read();
      const size = async image => {
        const { width, height } = await createImageBitmap(image);
        return [image.type, width, height];
      };
      return { text, html, images: await Promise.all(images.map(size)) };
    });
    const { value } = await result();
    assert.equal(value.text, 'plain متن');
    assert.match(value.html, /<b\b[^>]*>rich<\/b>/);
    assert.deepEqual(value.images, [['image/png', 7, 5]]);
  }
  await click(() =>
    clipboard.write({ image: new Blob(['no'], { type: 'image/jpeg' }) })
  );
  assert.deepEqual(await result(), { error: 'PluginError invalid' });
  console.log(
    `Files and clipboard work in ${isWebKit ? 'WebKit' : 'Chromium'}`
  );
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true });
}
