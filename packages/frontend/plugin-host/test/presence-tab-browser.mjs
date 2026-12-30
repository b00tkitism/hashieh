import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium } from 'playwright';

// Collaborators recognize a tab after a reload by an ID in sessionStorage. A
// browser copies that storage into the tabs that a page opens.
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { presence } from './presence';
      export { Doc } from 'yjs';
      export { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';`,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  write: false,
});
const page = `<!doctype html><script type="module">
  import * as m from '/host.js';
  const awareness = new m.Awareness(new m.Doc());
  const name = new URL(location).searchParams.get('name');
  awareness.setLocalStateField('user', { id: name, name });
  const wire = new BroadcastChannel('awareness');
  let online = true;
  const send = clients =>
    online && wire.postMessage(m.encodeAwarenessUpdate(awareness, clients));
  awareness.on('change', ({ added, updated, removed }, origin) => {
    if (origin !== 'wire') send([...added, ...updated, ...removed]);
  });
  wire.onmessage = ({ data }) =>
    data === 'hello'
      ? send([awareness.clientID])
      : m.applyAwarenessUpdate(awareness, data, 'wire');
  wire.postMessage('hello');
  window.id = String(awareness.clientID);
  // Nothing gets out anymore, not even that the page closes.
  window.vanish = () => (online = false);
  const access = {
    open: () => awareness,
    follow: () => ({ check() {}, end() {} }),
  };
  m.presence('org.example.test', access).join('a', update => {
    window.update = update;
  });
</script>`;
const server = createServer(({ url }, response) => {
  const script = url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(script ? outputFiles[0].text : page);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const at = name => `http://127.0.0.1:${server.address().port}/?name=${name}`;
const browser = await chromium.launch();
const system = await browser.newBrowserCDPSession();

/** The CPU seconds of every renderer process so far. */
async function renderers() {
  const { processInfo } = await system.send('SystemInfo.getProcessInfo');
  return new Map(
    processInfo
      .filter(({ type }) => type === 'renderer')
      .map(({ id, cpuTime }) => [id, cpuTime])
  );
}

/** The process of a page: the one that gets busy when the page does. */
async function processOf(page) {
  const before = await renderers();
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    await page.evaluate(() => {
      const end = performance.now() + 200;
      while (performance.now() < end);
    });
    const [[id, used]] = [...(await renderers())]
      .map(([id, time]) => [id, time - (before.get(id) ?? time)])
      .sort((a, b) => b[1] - a[1]);
    if (used > 1) {
      return id;
    }
  }
  throw new Error('No renderer process got busy with the page');
}

try {
  const context = await browser.newContext();
  const alice = await context.newPage();
  await alice.goto(at('Alice'));
  const sees = async (peers, disconnected) => {
    await alice
      .waitForFunction(
        ([peers, gone]) =>
          window.update?.peers.length === peers &&
          window.update.disconnected.length === gone,
        [peers, disconnected],
        { timeout: 60_000 }
      )
      .catch(async error => {
        const seen = await alice.evaluate(() => JSON.stringify(window.update));
        throw new Error(`Alice sees ${seen}`, { cause: error });
      });
    return alice.evaluate(() => window.update.disconnected.map(({ id }) => id));
  };
  const first = await context.newPage();
  await first.goto(at('Bob'));
  await sees(1, 0);

  // As BrowserWorkbenchNewTabHandler does.
  const popup = first.waitForEvent('popup');
  await first.evaluate(url => void window.open(url, '_blank'), at('Bob'));
  const second = await popup;
  await sees(2, 0);
  const lost = await second.evaluate(() => window.id);
  await second.evaluate(() => window.vanish());
  assert.deepEqual(await sees(1, 1), [lost]);
  console.log('A tab opened from another one is missed when it vanishes');

  // Reloading that tab brings it back.
  await second.reload();
  await sees(2, 0);
  await second.close();
  await sees(1, 0);
  console.log('It is back after a reload, and closing it is no disconnection');

  // Its process is killed, as Page.crash is a segmentation fault, which a
  // crash reporter can hold for minutes.
  const doomed = await processOf(first);
  assert.notEqual(doomed, await processOf(alice), 'Alice would crash too');
  const cdp = await context.newCDPSession(first);
  const crashed = first.waitForEvent('crash');
  process.kill(doomed, 'SIGKILL');
  await crashed;
  await sees(0, 1);
  // Playwright gives up on a page that crashed.
  cdp.send('Page.reload').catch(() => {});
  await sees(1, 0);
  console.log('A tab is recognized when it is reloaded after a crash');
} finally {
  await browser.close();
  server.close();
}
