// Runs the desktop client's requests in a real Electron main process:
//   xvfb-run -a node test/desktop-net.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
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
    // For the HTTP/2 server, which needs TLS.
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-nodes',
        '-newkey',
        'rsa:2048',
        '-days',
        '2',
        '-subj',
        '/CN=127.0.0.1',
        '-keyout',
        'key.pem',
        '-out',
        'cert.pem',
        '-addext',
        'subjectAltName=IP:127.0.0.1,DNS:*.plugin.localhost',
      ],
      { cwd: root, stdio: 'ignore' }
    );
    const electron = createRequire(import.meta.url)('electron');
    const child = spawn(
      electron,
      [
        '--no-sandbox',
        '--disable-gpu',
        '--ignore-certificate-errors',
        `--user-data-dir=${root}/data`,
        root,
      ],
      { stdio: 'inherit', timeout: 220_000 }
    );
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function serve(handler, tls) {
  const server = tls ? createSecureServer(tls, handler) : createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return { server, url: `${tls ? 'https' : 'http'}://127.0.0.1:${port}` };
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
  }, 210_000);
  try {
    // Chromium shares a connection between names only if it trusts the server.
    app.on('session-created', created =>
      created.setCertificateVerifyProc((_, callback) => callback(0))
    );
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
    const oldest = await net.fetch(`${first.url}/part`);
    await Promise.all(Array.from({ length: 39 }, status));
    // Eleven seconds later.
    const { now } = Date;
    Date.now = () => now() + 11_000;
    const newest = await net.fetch(`${first.url}/part`);
    Date.now = now;
    await assert.rejects(oldest.text(), {
      name: 'PluginError',
      code: 'unavailable',
      message: /unread/,
    });
    assert.equal((await newest.arrayBuffer()).byteLength, part);

    step = 'unread responses that use up every connection';
    // More than all pools have. The app then ends the oldest without being asked.
    const many = await Promise.all(Array.from({ length: 200 }, status));
    assert.deepEqual(new Set(many), new Set([200]));
    await window.loadURL('about:blank#dropped');

    const wait = async (condition, message) => {
      for (let tries = 0; !condition(); tries++) {
        assert.ok(tries < 500, message());
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    };
    const pem = name => readFile(new URL(name, import.meta.url));
    const tls = {
      key: await pem('key.pem'),
      cert: await pem('cert.pem'),
      // Node refuses streams while it holds more MB than this.
      maxSessionMemory: 1000,
    };
    for (const [version, options] of [
      ['1.1', undefined],
      ['2.0', tls],
    ]) {
      step = `requests that wait for their answers, HTTP/${version}`;
      const held = [];
      const slow = await serve((request, response) => {
        assert.equal(request.httpVersion, version);
        if (request.url === '/now') {
          response.end('now');
        } else {
          held.push(response);
        }
      }, options);
      const cancel = new AbortController();
      const cancelled = Array.from({ length: 24 }, () =>
        net.fetch(slow.url, { signal: cancel.signal }).catch(({ name }) => name)
      );
      await wait(
        () => held.length === 24,
        () => `Only ${held.length} of 24 requests reached the server`
      );
      const ended = Promise.all(held.map(value => once(value, 'close')));
      cancel.abort();
      assert.deepEqual(
        new Set(await Promise.all(cancelled)),
        new Set(['AbortError'])
      );
      await ended;

      // A page needs a moment to read when it has many responses.
      const busy = networkAPI({
        lifetime,
        platform: 'desktop',
        send: async request => {
          if (request.type === 'read') {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
          return desktopNet(window.webContents, request);
        },
        check() {},
        allowed: () => true,
        allow: async () => signal,
        isApp: () => false,
      });

      // More than two for each pool. The server answers all at the same time.
      held.length = 0;
      const size = 700 * 1024;
      const texts = Array.from({ length: 100 }, async () =>
        (await busy.fetch(slow.url)).text()
      );
      await wait(
        () => held.length === 100,
        () => `Only ${held.length} of 100 requests reached the server`
      );
      // They hold up neither this window nor another one.
      for (const api of [net, other]) {
        const quick = await api.fetch(`${slow.url}/now`);
        assert.equal(await quick.text(), 'now');
      }
      for (const response of held) {
        response.end('a'.repeat(size));
      }
      for (const text of await Promise.all(texts)) {
        assert.equal(text.length, size);
      }
    }
    assert.deepEqual(uncaught, []);

    const body = Buffer.alloc(16 * 1024 * 1024, 7);
    const answer = (request, response) =>
      response.end(request.url === '/now' ? 'now' : body);
    const soon = (promise, message) =>
      Promise.race([
        promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error(message)), 20_000).unref()
        ),
      ]);
    // Together they have more than the connections to a server can hold.
    for (const [version, count, options] of [
      ['1.1', 6, undefined],
      ['2.0', 3, tls],
    ]) {
      step = `unread responses in ${count} windows, HTTP/${version}`;
      const { url } = await serve(answer, options);
      const windows = [];
      let last;
      for (let index = 0; index < count; index++) {
        const tab = new BrowserWindow({ show: false });
        await tab.loadURL('about:blank');
        windows.push(tab);
        const { webContents } = tab;
        const api = networkAPI({
          lifetime,
          platform: 'desktop',
          send: request => desktopNet(webContents, request),
          check() {},
          allowed: () => true,
          allow: async () => signal,
          isApp: () => false,
        });
        const answers = await soon(
          Promise.all(Array.from({ length: 32 }, () => api.fetch(url))),
          `Window ${index + 1} got no answers`
        );
        last = answers.at(-1);
      }
      const quick = await soon(
        other.fetch(`${url}/now`).then(value => value.text()),
        'Another window got no answer'
      );
      assert.equal(quick, 'now');
      // The latest can still be read.
      const { byteLength } = await soon(
        last.arrayBuffer(),
        'The latest response cannot be read'
      );
      assert.equal(byteLength, body.length);
      for (const tab of windows) {
        tab.destroy();
      }
    }

    step = 'responses that the page stops reading';
    const paused = [];
    const pausing = await serve((request, response) => {
      paused.push(response);
      if (request.url !== '/now') {
        // Chromium holds back the start of a response whose type it must guess.
        response.setHeader('content-type', 'application/json');
        response.write('first');
      }
    }, tls);
    const readers = await Promise.all(
      Array.from({ length: 160 }, async () => {
        const { body } = await net.fetch(pausing.url);
        return body.getReader();
      })
    );
    for (const reader of readers) {
      assert.equal(String(Buffer.from((await reader.read()).value)), 'first');
    }
    // The page waits for more of each, so none is unread when this one starts.
    const parts = readers.map(reader => reader.read());
    const waiting = other.fetch(`${pausing.url}/now`);
    await wait(
      () => paused.length === 161,
      () => 'The last request did not reach the server'
    );
    await new Promise(resolve => setTimeout(resolve, 11_000));
    for (const response of paused.slice(0, 160)) {
      response.end(body);
    }
    await soon(Promise.all(parts), 'The page got no more');
    // Until the servers can send no more.
    await new Promise(resolve => setTimeout(resolve, 5000));
    paused[160].end('now');
    const resumed = await soon(
      waiting.then(value => value.text()),
      'The request got no answer'
    );
    assert.equal(resumed, 'now');
    await Promise.all(readers.map(reader => reader.cancel()));

    step = 'unread responses of one server with several names';
    const named = await serve(answer, tls);
    const { port } = new URL(named.url);
    const names = ['a', 'b', 'c', 'd'].map(
      name => `https://${name}.plugin.localhost:${port}`
    );
    for (const url of names) {
      assert.equal((await net.fetch(url)).status, 200);
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    for (const url of names) {
      const quick = await soon(
        other.fetch(`${url}/now`).then(value => value.text()),
        `No answer from ${url}`
      );
      assert.equal(quick, 'now');
    }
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
    console.error(`Failed at: ${step}`);
    console.error(error);
    app.exit(1);
  }
}
