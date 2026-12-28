import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

// What survives the end of a page depends on the browser, and on a profile on
// disk: private windows keep more. So this ends real pages.
const src = resolve(import.meta.dirname, '../src');
const { outputFiles } = await build({
  stdin: {
    contents: `export { localStorageAPI } from './local';
      export { WorkspaceBinding } from './workspace';
      export { Doc } from 'yjs';`,
    resolveDir: src,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
});
const server = createServer((request, response) => {
  const script = request.url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(
    script ? outputFiles[0].text : '<!doctype html><title>Host</title>'
  );
});
await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const origin = `http://127.0.0.1:${server.address().port}/`;
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const profile = await mkdtemp(join(tmpdir(), 'affine-writer-'));

/** Runs in the page, as `start` of a plugin would. */
async function connect(workspace) {
  const { localStorageAPI, WorkspaceBinding, Doc } = await import('/host.js');
  const binding = new WorkspaceBinding();
  binding.set({
    id: workspace,
    rootYDoc: new Doc(),
    docCollection: {
      docs: new Map(),
      slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
    },
  });
  const { signal } = new AbortController();
  window.local = localStorageAPI(
    () => 'local',
    'org.example.test',
    binding,
    () => {},
    signal,
    () => {}
  );
}

const ends = {
  reload: tab => tab.reload(),
  goto: tab => tab.goto(`${origin}?next`),
  close: tab => tab.close({ runBeforeUnload: true }),
};
let context;
try {
  context = await engine.launchPersistentContext(profile);
  const open = async workspace => {
    const tab = await context.newPage();
    await tab.goto(origin);
    await tab.evaluate(connect, workspace);
    return tab;
  };

  for (const megabytes of [0.001, 2, 10]) {
    for (const [how, end] of Object.entries(ends)) {
      // When a page closes, WebKit forgets a few transactions that were committed
      // in `beforeunload`: 1 in 13 of a page that does nothing else. Three in a
      // row are our fault, and so is a part of a batch.
      let tries = how === 'close' && engine === webkit ? 3 : 1;
      while (true) {
        const workspace = `${how}-${megabytes}-${tries}`;
        const length = megabytes * 1_000_000;
        const tab = await open(workspace);
        await tab.evaluate(async length => {
          let batch = [
            { key: 'text', value: 'x'.repeat(length / 2) },
            { key: 'image', value: new Uint8Array(length / 2).fill(7).buffer },
          ];
          window.local.writer('drafts', () => {
            const changes = batch;
            batch = undefined;
            return changes;
          });
          // The writer's connection was requested first, so it is open by then.
          await window.local.collections();
          await new Promise(resolve => setTimeout(resolve, 50));
        }, length);
        const closed = how === 'close' && tab.waitForEvent('close');
        await end(tab);
        await closed;
        const next = await open(workspace);
        const saved = await next.evaluate(async () => {
          const store = await window.local.open('drafts');
          const [image, text] = await store.entries();
          const bytes = new Uint8Array(image?.value ?? 0);
          return [text?.value.length, bytes.filter(byte => byte === 7).length];
        });
        await next.close();
        await tab.close();
        const isGone = saved[0] === undefined && saved[1] === 0;
        if (!isGone || !--tries) {
          assert.deepEqual(saved, [length / 2, length / 2], workspace);
          break;
        }
      }
    }
  }

  // The page ends while the regular write runs.
  const outcomes = { saved: 0, journal: 0, lost: 0 };
  for (let delay = 0; delay < 80; delay++) {
    const tab = await open(`race-${delay}`);
    const loaded = tab.waitForEvent('load');
    await tab.evaluate(async delay => {
      const writer = window.local.writer('drafts', () => undefined);
      await writer.commit([{ key: 'first', value: 1 }]);
      const { transaction } = IDBDatabase.prototype;
      IDBDatabase.prototype.transaction = function (...args) {
        IDBDatabase.prototype.transaction = transaction;
        setTimeout(() => location.reload(), delay / 40);
        return transaction.apply(this, args);
      };
      void writer.commit([{ key: 'draft', value: 'one' }]);
    }, delay);
    await loaded;
    const [saved, journal] = await tab.evaluate(async workspace => {
      const request = indexedDB.open(
        'affine-plugin-local:["local","org.example.test"]'
      );
      await new Promise(resolve => (request.onsuccess = resolve));
      const { result: db } = request;
      const store = db.transaction('local').objectStore('local');
      const [keys, values] = await Promise.all(
        [store.getAllKeys(), store.getAll()].map(
          request =>
            new Promise(resolve => {
              request.onsuccess = () => resolve(request.result);
            })
        )
      );
      db.close();
      const own = keys.flatMap(([name, , key], index) =>
        name === workspace ? [{ key, value: values[index] }] : []
      );
      return [
        own.some(({ key }) => key === 'draft'),
        // Version 0 says that the regular write came first.
        own.some(
          ({ key, value }) =>
            key?.[0]?.[0] === 'journal' && key.length === 3 && value !== 0
        ),
      ];
    }, `race-${delay}`);
    assert.ok(!saved || !journal, 'The batch would be saved twice');
    outcomes[saved ? 'saved' : journal ? 'journal' : 'lost']++;
    await tab.close();
  }
  // WebKit still loses a few, less than 1 in 100. It lost 1 in 3 while journals
  // had to wait for the regular write.
  const allowed = engine === webkit ? 4 : 0;
  assert.ok(outcomes.lost <= allowed, `${outcomes.lost} batches were lost`);
  console.log(`Batches survive pages that end. ${JSON.stringify(outcomes)}`);
} finally {
  await context?.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
