import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium } from 'playwright';

// Chromium keeps the contents of large records in separate files. Delete one,
// as a crash or a disk cleaner can, and check that real storage recovers.
const { outputFiles } = await build({
  entryPoints: [resolve(import.meta.dirname, '../src/saved-index.ts')],
  bundle: true,
  format: 'esm',
  define: { BUILD_CONFIG: '{}' },
  write: false,
});
const server = createServer((request, response) => {
  const script = request.url === '/saved-index.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(script ? outputFiles[0].text : '<!doctype html><title>Host');
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}/`;
const profile = await mkdtemp(join(tmpdir(), 'lost-records-'));

/** Runs in a new browser that uses the same profile. */
async function inBrowser(run, argument) {
  const context = await chromium.launchPersistentContext(profile);
  try {
    const page = await context.newPage();
    await page.goto(origin);
    return await page.evaluate(run, argument);
  } finally {
    await context.close();
  }
}

async function save(name) {
  const { updateIndex } = await import('/saved-index.js');
  // Chromium compresses records, so repeated text would stay a small one.
  const hashes = Array.from({ length: 8_000 }, () => crypto.randomUUID());
  const value = JSON.stringify([name, ...hashes]);
  return !!(await updateIndex('index.json', 2 ** 21, async () => ({
    value,
    fetched: 1,
  })));
}

async function read() {
  const { savedIndex } = await import('/saved-index.js');
  const raw = await new Promise((done, reject) => {
    const open = indexedDB.open('affine-plugins-v1', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const files = open.result.transaction('files').objectStore('files');
      const request = files.get('index.json');
      request.onsuccess = () => done('readable');
      request.onerror = () => done(request.error.name);
      open.result.close();
    };
  });
  const { value } = await savedIndex('index.json', 2 ** 21);
  return { raw, name: value && JSON.parse(value)[0] };
}

async function deleteContents() {
  let deleted = 0;
  const entries = await readdir(profile, {
    recursive: true,
    withFileTypes: true,
  });
  for (const entry of entries) {
    if (entry.isFile() && entry.parentPath.includes('.indexeddb.blob')) {
      await rm(join(entry.parentPath, entry.name));
      deleted++;
    }
  }
  return deleted;
}

try {
  assert.equal(await inBrowser(save, 'first'), true);
  assert.deepEqual(await inBrowser(read), {
    raw: 'readable',
    name: 'first',
  });
  assert.equal(await deleteContents(), 1);
  assert.deepEqual(await inBrowser(read), {
    raw: 'NotReadableError',
    name: undefined,
  });
  assert.equal(await inBrowser(save, 'second'), true);
  assert.deepEqual(await inBrowser(read), {
    raw: 'readable',
    name: 'second',
  });
  console.log('A lost catalog record counts as missing and is replaced');
} finally {
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
