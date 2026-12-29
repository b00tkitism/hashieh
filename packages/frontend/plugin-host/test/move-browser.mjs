import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

// A workspace moves to an account while other windows save to it. Only real
// browsers show whether their transactions keep these windows apart.
const src = resolve(import.meta.dirname, '../src');
const { outputFiles } = await build({
  stdin: {
    contents: `export { localStorageAPI } from './local';
      export { copyWorkspaceData, deleteWorkspaceData } from './local-scope';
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
const profile = await mkdtemp(join(tmpdir(), 'affine-move-'));

/** Runs in the page. */
async function connect() {
  const { localStorageAPI, WorkspaceBinding, Doc, ...move } =
    await import('/host.js');
  window.move = move;
  window.local = (workspace, account = 'local') => {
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
    return localStorageAPI(
      () => account,
      'org.example.test',
      binding,
      () => {},
      signal,
      () => {}
    );
  };
}

let context;
try {
  context = await engine.launchPersistentContext(profile);
  const open = async () => {
    const tab = await context.newPage();
    await tab.goto(origin);
    await tab.evaluate(connect);
    return tab;
  };
  const [mover, ...others] = [await open(), await open(), await open()];
  let commits = 0;
  for (let round = 0; round < 30; round++) {
    const from = `old-${round}`;
    const to = `new-${round}`;
    await mover.evaluate(async from => {
      const store = await window.local(from).open('drafts');
      await store.commit([
        { key: 'text', value: 'x'.repeat(1_000_000) },
        { key: 'image', value: new Uint8Array(1_000_000).fill(7).buffer },
      ]);
    }, from);
    // Every window goes on until well after the original was deleted.
    const saving = others.map((tab, index) =>
      tab.evaluate(
        async ([from, index, pause]) => {
          const writer = window.local(from).writer('drafts', () => undefined);
          const saved = [];
          const end = performance.now() + 400;
          for (let n = 0; performance.now() < end; n++) {
            const key = `${index}-${n}`;
            await writer.commit([{ key, value: n }]);
            saved.push(key);
            await new Promise(resolve => setTimeout(resolve, pause));
          }
          await writer.close();
          return saved;
        },
        [from, index, index * 3]
      )
    );
    await new Promise(resolve => setTimeout(resolve, 50 + round * 3));
    await mover.evaluate(
      async ([from, to]) => {
        await window.move.copyWorkspaceData(from, to, 'alice');
        await window.move.deleteWorkspaceData(from);
      },
      [from, to]
    );
    const saved = (await Promise.all(saving)).flat();
    const { keys, bytes } = await mover.evaluate(async to => {
      const store = await window.local(to, 'alice').open('drafts');
      const image = new Uint8Array((await store.get('image')).value);
      return {
        keys: await store.keys(),
        bytes: image.filter(byte => byte === 7).length,
      };
    }, to);
    assert.equal(bytes, 1_000_000);
    assert.deepEqual(keys, [...saved, 'image', 'text'].sort());
    commits += saved.length;
  }
  console.log(`No window lost a commit to a move. ${commits} commits`);
} finally {
  await context?.close();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
