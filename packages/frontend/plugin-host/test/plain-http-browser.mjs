// The app imports the host before it can show anything, so an error there leaves
// a blank page. Browsers leave out parts of `crypto` on a plain HTTP address,
// which a self-hosted server can have.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium } from 'playwright';

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { Host } from './host';
      export { presence } from './presence';
      export { Doc } from 'yjs';
      export { Awareness } from 'y-protocols/awareness';`,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  define: { BUILD_CONFIG: '{}' },
  format: 'esm',
  write: false,
});
const server = createServer(({ url }, response) => {
  const script = url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(script ? outputFiles[0].text : '<!doctype html>');
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const browser = await chromium.launch({
  args: ['--host-resolver-rules=MAP affine.test 127.0.0.1'],
});

try {
  const page = await browser.newPage();
  await page.goto(`http://affine.test:${server.address().port}/`);
  const result = await page.evaluate(async () => {
    const m = await import('/host.js');
    const awareness = new m.Awareness(new m.Doc());
    awareness.setLocalStateField('user', { id: 'u1', name: 'Alice' });
    const access = {
      open: () => awareness,
      follow: () => ({ check() {}, end() {} }),
    };
    m.presence('org.example.test', access).join('a', () => {});
    const { __affineTab: tab } = awareness.getLocalState()['org.example.test'];
    return { isSecureContext, uuid: typeof crypto.randomUUID, tab };
  });
  assert.equal(result.isSecureContext, false);
  assert.equal(result.uuid, 'undefined');
  assert.match(result.tab, /^[\da-f]{32}$/);
  console.log('The host loads and presence works on a plain HTTP address');
} finally {
  await browser.close();
  server.close();
}
