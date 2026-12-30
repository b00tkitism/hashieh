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

    // A source that changes on disk after the user picked it.
    await click(async () => {
      window.target = await files.openForWrite('copy.md');
      await target.write(new Blob(['old']));
    });
    await result();
    const source = join(root, 'picked.txt');
    for (const change of [
      () => writeFile(source, 'longer'),
      () => rm(source),
    ]) {
      await writeFile(source, 'first');
      chooser = page.waitForEvent('filechooser');
      await click(async () => {
        [window.picked] = await files.pick();
      });
      await (await chooser).setFiles(source);
      await result();
      await change();
      await click(() => target.write(picked));
      assert.deepEqual(await result(), { error: 'PluginError stale' });
      await click(() => clipboard.write({ image: picked }));
      assert.deepEqual(await result(), { error: 'PluginError stale' });
    }
    await click(async () => {
      const directory = await navigator.storage.getDirectory();
      const read = async () =>
        (await (await directory.getFileHandle('copy.md')).getFile()).text();
      const before = await read();
      // Writing creates a deleted file again, as files.d.ts says.
      await directory.removeEntry('copy.md');
      await target.write(new Blob(['new']));
      return [before, await read()];
    });
    assert.deepEqual(await result(), { value: ['old', 'new'] });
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
  // SVGs without a fixed size, as Mermaid writes them.
  await page.evaluate(() => {
    // WebKit does not let this page read the clipboard.
    const NativeItem = ClipboardItem;
    window.ClipboardItem = function (data) {
      window.png = data['image/png'];
      return new NativeItem(data);
    };
  });
  for (const [attributes, size] of [
    [
      'width="100%" viewBox="0 0 1400 1000" style="max-width: 1400px"',
      [1400, 1000],
    ],
    ['viewBox="0 0 700 500"', [700, 500]],
    ['viewBox="10 10 20 20" style="width: 100%; height: auto"', [20, 20]],
    ['viewBox="0 0 100000 50000"', [4096, 2048]],
    ['width="70" height="50" viewBox="0 0 7 5"', [70, 50]],
    ['width="70" viewBox="0 0 7 5"', [70, 50]],
    ['style="height: 50px" width="100%" viewBox="0 0 7 5"', [70, 50]],
    ['width="7em" height="5em" viewBox="0 0 7 5"', [112, 80]],
  ]) {
    await click(async attributes => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}><rect x="-50%" y="-50%" width="200%" height="200%" fill="red"/></svg>`;
      const image = new Blob([svg], { type: 'image/svg+xml' });
      await clipboard.write({ image });
      const bitmap = await createImageBitmap(await png);
      const { width, height } = bitmap;
      const context = document.createElement('canvas').getContext('2d');
      // The drawing must reach the last pixel.
      context.drawImage(bitmap, 1 - width, 1 - height);
      return [width, height, ...context.getImageData(0, 0, 1, 1).data];
    }, attributes);
    assert.deepEqual(
      await result(),
      { value: [...size, 255, 0, 0, 255] },
      attributes
    );
  }

  // Copies that overlap: the newest wins, however far the older one got.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 4000;
    canvas.height = 3000;
    canvas.getContext('2d').fillRect(9, 9, 999, 999);
    window.large = await new Promise(resolve =>
      canvas.toBlob(resolve, 'image/jpeg')
    );
    document.body.append(document.createElement('textarea'));
  });
  for (const pause of [0, 50, 100, 150, 200, 300]) {
    await click(async () => {
      window.older = clipboard
        .write({ image: large, text: 'picture' })
        .catch(error => error.name);
    });
    await page.waitForTimeout(pause);
    await click(() => clipboard.writeText('newer text'));
    assert.deepEqual(await result(), { value: undefined });
    const older = await page.evaluate(() => window.older);
    assert([undefined, 'AbortError'].includes(older), older);
    // Anything late would arrive now.
    await page.waitForTimeout(400);
    await page.fill('textarea', '');
    await page.focus('textarea');
    await page.keyboard.press('ControlOrMeta+V');
    await page.waitForTimeout(200);
    assert.equal(
      await page.inputValue('textarea'),
      'newer text',
      `after ${pause} ms`
    );
  }

  // Pictures that the plugin labels wrongly or that are damaged.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 60;
    canvas.height = 40;
    const context = canvas.getContext('2d');
    for (let x = 0; x < 60; x++) {
      for (let y = 0; y < 40; y++) {
        context.fillStyle = `rgb(${x * 4}, ${y * 6}, ${(x * y * 7) % 256})`;
        context.fillRect(x, y, 1, 1);
      }
    }
    const encode = type => new Promise(resolve => canvas.toBlob(resolve, type));
    const png = await encode('image/png');
    const jpeg = await encode('image/jpeg');
    const type = 'image/png';
    window.pictures = {
      png,
      'unlabelled png': new Blob([png]),
      'jpeg as png': new Blob([jpeg], { type }),
      'text as jpeg': new Blob(['no'], { type: 'image/jpeg' }),
      'text as png': new Blob(['no'], { type }),
      'empty png': new Blob([], { type }),
      'png header': png.slice(0, 40, type),
      'half png': png.slice(0, png.size / 2, type),
    };
  });
  for (const [name, expected] of [
    ['png', { value: undefined }],
    ['unlabelled png', { value: undefined }],
    ['jpeg as png', { value: undefined }],
    ['text as jpeg', { error: 'PluginError invalid' }],
    ['text as png', { error: 'PluginError invalid' }],
    ['empty png', { error: 'PluginError invalid' }],
    ['png header', { error: 'PluginError invalid' }],
    // WebKit decodes and copies the part it can read.
    [
      'half png',
      isWebKit ? { value: undefined } : { error: 'PluginError invalid' },
    ],
  ]) {
    await click(name => clipboard.write({ image: pictures[name] }), name);
    assert.deepEqual(await result(), expected, name);
    if (!isWebKit && !expected.error) {
      await click(async () => {
        const [image] = (await clipboard.read()).images;
        const { width, height } = await createImageBitmap(image);
        return [image.type, width, height];
      });
      assert.deepEqual(await result(), { value: ['image/png', 60, 40] }, name);
    }
  }
  console.log(
    `Files and clipboard work in ${isWebKit ? 'WebKit' : 'Chromium'}`
  );
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true });
}
