// Requests, sockets and permission questions in a real browser:
//   node test/net-browser.mjs [--webkit]
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { createElement } from 'react';
      import { createRoot } from 'react-dom/client';
      import { Host } from './host';
      import { askPermission } from './permission-question';
      import { PluginGrants } from './plugin-grants';
      window.showSettings = () => {
        const el = document.createElement('div');
        document.body.append(el);
        const { host } = window;
        const [entry] = host.entries.values();
        const root = createRoot(el);
        const render = () =>
          root.render(createElement(PluginGrants, { runtime: host, entry }));
        render();
        const updates = host.updates.subscribe(render);
        window.hideSettings = () => {
          updates();
          root.unmount();
          el.remove();
        };
      };
      window.start = async hosts => {
        const id = 'org.example.test';
        const host = new Host({
          version: '0.27.5',
          platform: 'web',
          modules: {},
          storage: localStorage,
          askPermission,
        });
        host.grants.appOrigins = () => [location.origin];
        await host.load([{
          installed: true,
          enabled: true,
          approval: 'sha256:fixture',
          assets: new Map(),
          base: '/plugin/',
          manifest: {
            id,
            version: '1.0.0',
            name: 'Test',
            main: 'dist/renderer.js',
            tier: 'stable',
            platforms: ['web'],
            capabilities: ['net'],
            hosts,
            sdkVersion: '1.0.0',
          },
          load: async () => ({ activate: context => context }),
        }]);
        await host.start();
        window.host = host;
        window.context = await host.activate(id);
      };
      window.ready = true;
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  jsx: 'automatic',
  banner: { js: "environment = { subPath: '' }; BUILD_CONFIG = {};" },
  format: 'iife',
  write: false,
});

const servers = [];
async function serve(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  servers.push(server);
  return server;
}
const address = server => `127.0.0.1:${server.address().port}`;

const app = await serve((_, response) => {
  // Not marked HttpOnly or SameSite: this is what must not reach a plugin.
  response.setHeader('set-cookie', 'affine_session=secret; Path=/');
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Test</title>');
});
const received = [];
const closed = await serve((request, response) => {
  received.push(request);
  response.end('hidden');
});
const open = await serve((request, response) => {
  received.push(request);
  const { origin } = request.headers;
  response.setHeader('access-control-allow-origin', origin);
  response.setHeader('access-control-allow-credentials', 'true');
  response.setHeader('access-control-allow-headers', 'authorization');
  response.setHeader('access-control-expose-headers', 'retry-after');
  response.setHeader('retry-after', '3');
  if (request.url === '/away') {
    response.writeHead(302, { location: `http://localhost:${port}/` });
  }
  response.end(request.method === 'OPTIONS' ? '' : 'shared');
});
const { port } = open.address();
const socketClosed = Promise.withResolvers();
open.on('upgrade', (request, socket) => {
  received.push(request);
  const accept = createHash('sha1')
    .update(
      request.headers['sec-websocket-key'] +
        '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
    )
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
      `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  socket.write(Buffer.from([0x81, 5, ...Buffer.from('hello')]));
  // The client starts to close: opcode 8 with a masked code.
  socket.on('data', data => {
    if ((data[0] & 15) === 8) {
      socketClosed.resolve(((data[6] ^ data[2]) << 8) | (data[7] ^ data[3]));
      socket.end();
    }
  });
  socket.on('error', () => {});
});

const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();
try {
  const page = await browser.newPage();
  page.on('pageerror', error => {
    // WebKit also reports the request that CORS stops.
    if (!/access control checks/.test(error.message)) {
      assert.fail(error);
    }
  });
  await page.goto(`http://${address(app)}/`);
  await page.addScriptTag({ content: outputFiles[0].text });
  await page.waitForFunction(() => window.ready);
  await page.evaluate(
    hosts => window.start(hosts),
    [address(open), address(closed), '*']
  );
  const request = (url, init) =>
    page.evaluate(
      ([url, init]) =>
        window.context.net.fetch(url, init).then(
          async response => ({
            text: await response.text(),
            wait: response.headers.get('retry-after'),
          }),
          ({ name, code, message }) => ({ name, code, message })
        ),
      [url, init]
    );

  assert.deepEqual(
    await request(`http://${address(open)}/`, {
      credentials: 'include',
      headers: { authorization: 'Bearer service' },
    }),
    { text: 'shared', wait: '3' }
  );
  assert.equal(received.at(-1).headers.authorization, 'Bearer service');

  const failure = await request(`http://${address(closed)}/`);
  assert.equal(failure.name, 'PluginError');
  assert.equal(failure.code, 'unavailable');
  assert.match(failure.message, /CORS/);

  // The page has a cookie for this host name, and a browser ignores the port.
  assert.equal(
    await page.evaluate(() => document.cookie),
    'affine_session=secret'
  );
  assert(received.length >= 2);
  for (const { headers } of received) {
    assert.equal(headers.cookie, undefined);
  }

  const redirected = await request(`http://${address(open)}/away`);
  assert.equal(redirected.code, 'permission_denied');
  assert.match(redirected.message, /localhost/);

  // A plugin that tries again and again must not bring a question back. Only
  // real input counts here: evaluate() acts as a click of its own.
  const nas = 'nas.example:8443';
  await page.evaluate(url => {
    window.attempts = 0;
    window.retries = setInterval(() => {
      window.attempts++;
      window.context.net.fetch(url).catch(() => {});
    }, 100);
  }, `https://${nas}/`);
  const question = page.locator('dialog');
  const attempts = async count => {
    const start = await page.evaluate(() => window.attempts);
    await page.waitForFunction(end => window.attempts >= end, start + count);
  };
  await question.waitFor();
  assert.match(await question.innerText(), /nas\.example:8443/);
  await question.locator('.ext-button').first().click();
  await attempts(10);
  assert.equal(await question.count(), 0, 'asked again after "Don\'t allow"');
  await page.keyboard.press('a');
  await page.mouse.click(5, 5);
  await attempts(10);
  assert.equal(await question.count(), 0, 'asked again while the user works');
  await page.evaluate(() => clearInterval(window.retries));
  // The refused server can be allowed in the settings.
  await page.evaluate(() => window.showSettings());
  const refusedServer = page.getByRole('switch', { name: nas });
  assert.equal(await refusedServer.isChecked(), false);
  await refusedServer.click();
  assert.equal(await refusedServer.isChecked(), true);
  assert.equal(
    await page.evaluate(
      host => window.context.permissions.has(`net:${host}`),
      nas
    ),
    true
  );
  // Taking it away there is a refusal too, so that click must not count.
  await page.evaluate(host => {
    const { permissions } = window.context;
    const ask = () => {
      window.attempts++;
      if (!permissions.has(`net:${host}`)) {
        permissions.request(`net:${host}`).catch(() => {});
      }
    };
    const changes = permissions.onDidChange(ask);
    const timer = setInterval(ask, 100);
    window.stopAsking = () => {
      changes.dispose();
      clearInterval(timer);
    };
  }, nas);
  await refusedServer.click();
  await attempts(10);
  assert.equal(await question.count(), 0, 'asked again after unticking');
  assert.equal(await refusedServer.isChecked(), false);
  await page.evaluate(() => {
    window.stopAsking();
    window.hideSettings();
  });

  // The first question is refused by closing it. The second answer is kept.
  const local = `http://localhost:${port}/`;
  const refused = request(local);
  const dialog = page.locator('dialog');
  await dialog.waitFor();
  assert.match(
    await dialog.innerText(),
    new RegExp(`Allow Test to contact localhost:${port}\\?`)
  );
  const before = received.length;
  await page.keyboard.press('Escape');
  assert.equal((await refused).code, 'permission_denied');
  assert.equal(received.length, before);
  const allowed = page.evaluate(host => {
    const button = document.createElement('button');
    button.id = 'ask';
    document.body.append(button);
    return new Promise(resolve => {
      button.onclick = () =>
        resolve(window.context.permissions.request(`net:${host}`));
    });
  }, `localhost:${port}`);
  await page.click('#ask');
  await dialog.locator('.ext-danger, .ext-accept').first().click();
  assert.equal(await allowed, true);
  assert.equal((await request(local)).text, 'shared');

  // A socket would carry the cookie, so the host name of AFFiNE is refused.
  const connect = url =>
    page.evaluate(async url => {
      try {
        const socket = await window.context.net.connect(url);
        const { data } = await new Promise(resolve => {
          socket.addEventListener('message', resolve, { once: true });
        });
        return data;
      } catch (error) {
        return error.code;
      }
    }, url);
  assert.equal(await connect(`ws://${address(open)}/`), 'permission_denied');
  assert.equal(await connect(`ws://localhost:${port}/`), 'hello');
  assert.equal(received.at(-1).headers.cookie, undefined);
  // Taking the permission away in the settings ends the socket.
  await page.evaluate(() => window.showSettings());
  const grant = page.getByRole('switch', {
    name: `localhost:${port}`,
  });
  assert.equal(await grant.isChecked(), true);
  await grant.dispatchEvent('click');
  assert.equal(await socketClosed.promise, 1000);
  assert.equal(
    await page.evaluate(
      host => window.context.permissions.has(`net:${host}`),
      `localhost:${port}`
    ),
    false
  );
  console.log(`${engine.name()} network: passed`);
} finally {
  await browser.close();
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
}
