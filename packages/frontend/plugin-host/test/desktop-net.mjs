// Runs the desktop client's requests in a real Electron main process:
//   xvfb-run -a node test/desktop-net.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const large = 24 * 1024 * 1024;

if (process.versions.electron) {
  // Electron is not ready before this module has finished.
  void check();
} else {
  await launch();
}

async function launch() {
  const { build } = await import('esbuild');
  const root = await mkdtemp(join(tmpdir(), 'plugin-desktop-net-'));
  const path = name => fileURLToPath(new URL(name, import.meta.url));
  try {
    await build({
      entryPoints: ['desktop-net', 'net', 'lifetime'].map(name =>
        path(`../src/${name}.ts`)
      ),
      outdir: root,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['electron'],
    });
    await copyFile(path('desktop-net.mjs'), join(root, 'main.mjs'));
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'plugin-desktop-net', main: 'main.mjs' })
    );
    const electron = createRequire(import.meta.url)('electron');
    const child = spawn(
      electron,
      ['--no-sandbox', '--disable-gpu', `--user-data-dir=${root}/data`, root],
      { stdio: 'inherit', timeout: 60_000 }
    );
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function serve(handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function read(request) {
  const parts = [];
  for await (const part of request) {
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function check() {
  const { app, session, BrowserWindow } = await import('electron');
  const [{ desktopNet }, { networkAPI }, { Lifetime }] = await Promise.all(
    ['./desktop-net.mjs', './net.mjs', './lifetime.mjs'].map(
      name => import(name)
    )
  );
  let step = 'start';
  // The app has no handler either: Electron shows people an error box.
  const uncaught = [];
  process.on('uncaughtException', error => uncaught.push(error.message));
  setTimeout(() => {
    console.error(`Stopped at: ${step}`);
    app.exit(1);
  }, 50_000);
  try {
    await app.whenReady();
    // What protocol.ts does for the servers a user is signed in to.
    const { defaultSession } = session;
    defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      callback({
        requestHeaders: {
          ...details.requestHeaders,
          Authorization: 'Bearer affine-session',
        },
      });
    });
    const seen = [];
    let closed;
    const second = await serve(async (request, response) => {
      seen.push(request);
      response.end((await read(request)).toString() || request.method);
    });
    const first = await serve(async (request, response) => {
      seen.push(request);
      const { pathname } = new URL(request.url, 'http://local');
      if (pathname === '/redirect') {
        response.writeHead(307, { location: `${second.url}/next` }).end();
      } else if (pathname === '/large') {
        response.writeHead(200, { 'retry-after': '7' });
        const part = Buffer.alloc(1024 * 1024, 7);
        for (let sent = 0; sent < large; sent += part.length) {
          if (!response.write(part)) {
            await once(response, 'drain');
          }
        }
        response.end();
      } else if (pathname === '/part') {
        response.end(Buffer.alloc(8 * 1024 * 1024, 7));
      } else if (pathname === '/gzip') {
        response.writeHead(200, { 'content-encoding': 'gzip' });
        response.end('this is not compressed'.repeat(100));
      } else if (pathname === '/short') {
        response.writeHead(429, { 'content-length': 100 });
        response.flushHeaders();
        setTimeout(() => request.socket.destroy(), 50);
      } else if (pathname === '/dropped') {
        response.setHeader('content-type', 'text/event-stream');
        response.flushHeaders();
        setTimeout(() => request.socket.destroy(), 50);
      } else if (pathname === '/stream') {
        closed = once(response, 'close');
        // Chromium holds back the first KB of a type that it has to guess.
        response.setHeader('content-type', 'text/event-stream');
        response.write('first');
      } else {
        response.setHeader('set-cookie', 'session=1; Path=/');
        response.end(String((await read(request)).length));
      }
    });
    for (const { url } of [first, second]) {
      await defaultSession.cookies.set({
        url,
        name: 'affine_session',
        value: 'secret',
      });
    }

    const window = new BrowserWindow({ show: false });
    await window.loadURL('about:blank');
    const otherWindow = new BrowserWindow({ show: false });
    await otherWindow.loadURL('about:blank');
    const lifetime = new Lifetime();
    const { signal } = new AbortController();
    const net = networkAPI({
      lifetime,
      platform: 'desktop',
      send: request => desktopNet(window.webContents, request),
      check() {},
      allowed: () => true,
      allow: async () => signal,
      isApp: () => false,
    });

    step = 'large bodies';
    // A server that says nothing about CORS, with a readable Retry-After.
    const response = await net.fetch(`${first.url}/large`);
    assert.equal(response.headers.get('retry-after'), '7');
    assert.equal((await response.arrayBuffer()).byteLength, large);

    for (let count = 0; count < 2; count++) {
      const sent = await net.fetch(first.url, {
        method: 'POST',
        body: new Uint8Array(large),
        headers: { 'x-count': String(count) },
      });
      assert.equal(await sent.text(), String(large));
    }
    step = 'redirect';
    const moved = await net.fetch(`${first.url}/redirect`, {
      method: 'POST',
      body: 'kept',
      headers: { authorization: 'Bearer service' },
    });
    assert.equal(await moved.text(), 'kept');
    assert.equal(moved.url, `${second.url}/next`);
    assert.equal(moved.redirected, true);
    const { authorization } = seen.at(-1).headers;
    assert.equal(authorization, undefined);
    assert.equal(seen.at(-2).headers.authorization, 'Bearer service');
    for (const { headers } of seen) {
      assert.equal(headers.cookie, undefined);
      assert.notEqual(headers.authorization, 'Bearer affine-session');
    }

    step = 'abort';
    const controller = new AbortController();
    const stream = await net.fetch(`${first.url}/stream`, {
      signal: controller.signal,
    });
    const reader = stream.body.getReader();
    assert.equal(String(Buffer.from((await reader.read()).value)), 'first');
    const next = reader.read();
    controller.abort();
    await assert.rejects(next, { name: 'AbortError' });
    await closed;

    step = 'reload';
    const open = await net.fetch(`${first.url}/stream`);
    assert.equal(open.status, 200);
    await window.loadURL('about:blank#reloaded');
    window.webContents.reload();
    await closed;

    step = 'a body that fails before the page reads it';
    for (const [path, message] of [
      ['/gzip', /ERR_CONTENT_DECODING_FAILED/],
      ['/short', /ERR_CONTENT_LENGTH_MISMATCH/],
      ['/dropped', /ERR_INCOMPLETE_CHUNKED_ENCODING/],
    ]) {
      const failed = await net.fetch(first.url + path);
      await new Promise(resolve => setTimeout(resolve, 300));
      await assert.rejects(failed.text(), {
        name: 'PluginError',
        code: 'unavailable',
        message,
      });
    }
    assert.deepEqual(uncaught, []);

    step = 'responses that nobody reads';
    const part = 8 * 1024 * 1024;
    const status = async () => (await net.fetch(`${first.url}/part`)).status;
    // One after the other, and more at once than Chromium has connections.
    for (let count = 0; count < 8; count++) {
      assert.equal(await status(), 200);
    }
    const all = await Promise.all(Array.from({ length: 12 }, status));
    assert.deepEqual(new Set(all), new Set([200]));
    // Another window has the same connections.
    const other = networkAPI({
      lifetime,
      platform: 'desktop',
      send: request => desktopNet(otherWindow.webContents, request),
      check() {},
      allowed: () => true,
      allow: async () => signal,
      isApp: () => false,
    });
    assert.equal(await (await other.fetch(first.url)).text(), '0');

    step = 'responses that are read late';
    const late = await Promise.all(
      Array.from({ length: 10 }, () => net.fetch(`${first.url}/part`))
    );
    for (const { body } of late) {
      let size = 0;
      for await (const { length } of body) {
        size += length;
      }
      assert.equal(size, part);
    }

    step = 'more unread responses than the app keeps';
    const [oldest] = await Promise.all(
      Array.from({ length: 40 }, () => net.fetch(`${first.url}/part`))
    );
    const newest = await net.fetch(`${first.url}/part`);
    await assert.rejects(oldest.text(), {
      name: 'PluginError',
      code: 'unavailable',
      message: /unread/,
    });
    assert.equal((await newest.arrayBuffer()).byteLength, part);

    step = 'a request that waits for others';
    const waiting = [];
    const cancel = new AbortController();
    const silent = await serve((_, response) => waiting.push(response));
    const asked = Array.from({ length: 8 }, () =>
      net.fetch(silent.url, { signal: cancel.signal }).catch(({ name }) => name)
    );
    while (waiting.length < 6) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(waiting.length, 6);
    cancel.abort();
    assert.deepEqual(
      new Set(await Promise.all(asked)),
      new Set(['AbortError'])
    );
    const answered = net.fetch(silent.url);
    while (waiting.length < 7) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    // What was aborted before its turn never reached the server.
    assert.equal(waiting.length, 7);
    waiting[6].end('done');
    assert.equal(await (await answered).text(), 'done');
    assert.deepEqual(uncaught, []);

    step = 'refused';
    const refused = await serve(() => {});
    refused.server.close();
    await assert.rejects(net.fetch(refused.url), {
      name: 'PluginError',
      code: 'unavailable',
      message: /ERR_CONNECTION_REFUSED/,
    });
    assert.deepEqual(uncaught, []);
    console.log('desktop requests: passed');
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}
