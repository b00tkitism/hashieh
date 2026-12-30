import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium } from 'playwright';

// Browsers wake the timers of a tab that is hidden for five minutes only once
// a minute, while other devices drop a collaborator after 30 seconds. Playwright
// keeps every page visible, so this drives the browser itself.
const minutes = Number(process.argv[2] ?? 7);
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
  const wire = new BroadcastChannel('awareness');
  const send = clients =>
    wire.postMessage(m.encodeAwarenessUpdate(awareness, clients));
  awareness.on('change', ({ added, updated, removed }, origin) => {
    if (origin !== 'wire') send([...added, ...updated, ...removed]);
  });
  wire.onmessage = ({ data }) =>
    data === 'hello'
      ? send([awareness.clientID])
      : m.applyAwarenessUpdate(awareness, data, 'wire');
  wire.postMessage('hello');
  const log = [];
  let last = performance.now();
  let gap = 0;
  setInterval(() => {
    gap = Math.max(gap, performance.now() - last);
    last = performance.now();
  }, 1000);
  const access = {
    open: () => awareness,
    follow: () => ({ check() {}, end() {} }),
  };
  m.presence('org.example.test', access).join(
    'a',
    ({ peers, disconnected }) =>
      log.push([Math.round(performance.now() / 1000), peers.length, disconnected.length])
  );
  window.result = () => JSON.stringify({ log, gap, hidden: document.hidden });
</script>`;
const server = createServer(({ url }, response) => {
  const script = url === '/host.js';
  response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
  response.end(script ? outputFiles[0].text : page);
});
await new Promise(done => server.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${server.address().port}/`;
const profile = await mkdtemp(join(tmpdir(), 'hidden-tab-'));
const browser = spawn(
  chromium.executablePath(),
  [
    '--headless=new',
    '--no-sandbox',
    '--no-first-run',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);

try {
  const endpoint = await new Promise((done, fail) => {
    let text = '';
    browser.stderr.on('data', chunk => {
      text += chunk;
      const found = /ws:\/\/\S+/.exec(text);
      if (found) done(found[0]);
    });
    browser.once('exit', () => fail(new Error(text)));
  });
  const socket = new WebSocket(endpoint);
  await new Promise(done => (socket.onopen = done));
  const calls = new Map();
  socket.onmessage = ({ data }) => {
    const { id, result, error } = JSON.parse(data);
    const call = calls.get(id);
    calls.delete(id);
    if (error) call?.reject(new Error(error.message));
    else call?.resolve(result);
  };
  let next = 0;
  const call = (method, params = {}, sessionId) => {
    const promise = Promise.withResolvers();
    calls.set(++next, promise);
    socket.send(JSON.stringify({ id: next, method, params, sessionId }));
    return promise.promise;
  };
  const open = async () => {
    const { targetId } = await call('Target.createTarget', { url });
    const { sessionId } = await call('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    return {
      show: () => call('Target.activateTarget', { targetId }),
      read: async () => {
        const { result } = await call(
          'Runtime.evaluate',
          { expression: 'window.result?.()' },
          sessionId
        );
        return JSON.parse(result.value ?? 'null');
      },
    };
  };
  const hidden = await open();
  const visible = await open();
  await visible.show();
  await new Promise(done => setTimeout(done, 3000));
  assert.equal((await hidden.read()).hidden, true);
  assert.equal((await visible.read()).hidden, false);
  await new Promise(done => setTimeout(done, minutes * 60_000));
  const [far, near] = await Promise.all([hidden.read(), visible.read()]);
  console.log('hidden tab:', JSON.stringify(far));
  console.log('visible tab:', JSON.stringify(near));
  if (minutes > 6) {
    assert(far.gap > 30_000, 'The browser did not slow the hidden tab');
  }
  assert(
    near.log.every(([, , disconnected]) => !disconnected),
    'A hidden collaborator was reported as disconnected'
  );
  assert.equal(near.log.at(-1)[1], 1);
  console.log(`A collaborator stayed present for ${minutes} hidden minutes`);
} finally {
  browser.kill();
  server.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
process.exit();
