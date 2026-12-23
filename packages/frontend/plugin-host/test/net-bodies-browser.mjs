// Request bodies that cannot be read, in a real browser with files on disk:
//   node test/net-bodies-browser.mjs [--webkit]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { chromium, webkit } from 'playwright';

const { outputFiles } = await build({
  stdin: {
    contents: `
      import { Lifetime } from './lifetime';
      import { networkAPI } from './net';
      const api = (platform, send) => networkAPI({
        lifetime: new Lifetime(),
        platform,
        send,
        check() {},
        allowed: () => true,
        allow: async (_, signal) => signal,
        isApp: () => false,
      });
      window.log = [];
      window.afterWrite = async () => {};
      window.clients = {
        web: api('web'),
        native: api('desktop', async request => {
          log.push(request.type);
          if (request.type === 'write') {
            await afterWrite();
          }
          return request.type === 'open'
            ? { ok: true, status: 204, statusText: '', headers: [] }
            : { ok: true };
        }),
      };
      window.bodies = {
        file: file => file,
        slice: file => file.slice(0, 4),
        parts: file => new Blob(['head', file, 'tail']),
        form: file => {
          const form = new FormData();
          form.append('file', file);
          return form;
        },
      };
      window.send = async (client, url, init) => {
        log.length = 0;
        try {
          const { status } = await clients[client].fetch(url, {
            method: 'POST',
            ...init,
          });
          return { status, log };
        } catch (error) {
          const { name, code, message } = error;
          return { name, code, message, log };
        }
      };
    `,
    resolveDir: resolve(import.meta.dirname, '../src'),
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  write: false,
});

const server = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html><input type="file">');
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${server.address().port}/`;
const root = await mkdtemp(join(tmpdir(), 'net-bodies-'));
const engine = process.argv.includes('--webkit') ? webkit : chromium;
const browser = await engine.launch();
let secure;
try {
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.goto(url);
  await page.addScriptTag({ content: outputFiles[0].text });

  let count = 0;
  const pick = async content => {
    const path = join(root, `${count++}.txt`);
    await writeFile(path, content);
    await page.setInputFiles('input', path);
    return path;
  };
  const upload = (client, kind, address = url) =>
    page.evaluate(
      ([client, kind, address]) =>
        send(client, address, {
          body: bodies[kind](document.querySelector('input').files[0]),
        }),
      [client, kind, address]
    );
  const down = createServer().listen(0, '127.0.0.1');
  await once(down, 'listening');
  const nowhere = `http://127.0.0.1:${down.address().port}/`;
  down.close();

  const changes = {
    changed: path => writeFile(path, 'other content, and longer'),
    deleted: unlink,
  };
  // Only apps that use Chromium have a network stack of their own.
  const clients = engine === chromium ? ['web', 'native'] : ['web'];
  for (const client of clients) {
    for (const kind of ['file', 'slice', 'parts', 'form']) {
      for (const [change, apply] of Object.entries(changes)) {
        const label = `${client} ${kind} ${change}`;
        const path = await pick('some content');
        assert.ok((await upload(client, kind)).status < 300, label);
        await apply(path);
        // Chromium sends the new text of a changed file in a form. WebKit
        // does so for all files, and on Linux it sends the headers for a
        // deleted one and then waits. Only a failed request is explained.
        let target = url;
        if (client === 'web' && change === 'changed') {
          if (kind === 'form' || engine === webkit) {
            continue;
          }
        } else if (engine === webkit) {
          target = nowhere;
        }
        const { log, ...failure } = await upload(client, kind, target);
        assert.deepEqual(
          failure,
          {
            name: 'PluginError',
            code: 'stale',
            message: 'The file changed or was deleted after it was chosen',
          },
          label
        );
        assert(!log.includes('open'), `${label}: nothing is sent`);
      }
    }
  }

  // A server that is down is not the fault of a file that is still there.
  await pick('some content');
  const failure = await upload('web', 'parts', nowhere);
  assert.equal(failure.code, 'unavailable');
  assert.match(failure.message, /CORS/);

  if (engine === chromium) {
    // The app must not keep the parts that it already has.
    const path = await pick(Buffer.alloc(3 * 1024 * 1024));
    await page.exposeFunction('changeFile', () => writeFile(path, 'changed'));
    await page.evaluate(() => {
      window.afterWrite = window.changeFile;
    });
    const half = await upload('native', 'parts');
    assert.equal(half.code, 'stale');
    assert.deepEqual(half.log, ['write', 'close']);

    // Chromium sends streams only over HTTP/2, and WebKit not at all.
    const pem = join(root, 'server.pem');
    const command =
      'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=127.0.0.1';
    execFileSync(
      'openssl',
      [...command.split(' '), '-keyout', pem, '-out', `${pem}.crt`],
      { stdio: 'ignore' }
    );
    secure = createSecureServer(
      { key: await readFile(pem), cert: await readFile(`${pem}.crt`) },
      (request, response) => {
        request.resume();
        response.setHeader('access-control-allow-origin', '*');
        response.end();
      }
    );
    // The browser resets a request whose body fails.
    secure.on('sessionError', () => {});
    secure.listen(0, '127.0.0.1');
    await once(secure, 'listening');
    for (const client of ['web', 'native']) {
      const stream = (name, message) =>
        page.evaluate(
          async ([client, url, name, message]) => {
            const failure = name
              ? new DOMException(message, name)
              : new Error(message);
            const body = new ReadableStream({
              pull: controller => controller.error(failure),
            });
            return clients[client]
              .fetch(url, { method: 'POST', body, duplex: 'half' })
              .then(String, error =>
                error === failure ? 'same' : String(error)
              );
          },
          [client, `https://127.0.0.1:${secure.address().port}/`, name, message]
        );
      assert.equal(await stream('AbortError', 'Cancelled'), 'same', client);
      assert.equal(await stream('', 'Encryption key missing'), 'same', client);
    }
    const good = await page.evaluate(url => {
      const body = new Blob(['some content']).stream();
      return send('native', url, { body, duplex: 'half' });
    }, url);
    assert.deepEqual(good, { status: 204, log: ['write', 'open', 'close'] });
    // Chromium's own checks still apply to a stream that is already read.
    const used = await page.evaluate(async url => {
      const body = new Blob(['some content']).stream();
      await body.getReader().read();
      return send('native', url, { body, duplex: 'half' });
    }, url);
    assert.equal(used.code, 'invalid');
  }
  console.log(`${engine.name()} request bodies: passed`);
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  secure?.close();
  await rm(root, { recursive: true });
}
