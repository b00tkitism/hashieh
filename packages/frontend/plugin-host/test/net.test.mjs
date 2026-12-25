import assert from 'node:assert/strict';
import { once } from 'node:events';
import { openAsBlob } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createHost, fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';
import { product } from './product.mjs';

const service = 'https://api.example.test';

async function install(changes = {}, options = {}) {
  const runtime = createHost(options);
  await runtime.load([
    fixture(
      id,
      {
        capabilities: ['net'],
        platforms: ['web', 'desktop', 'android', 'ios'],
        ...changes,
      },
      { activate: context => context }
    ),
  ]);
  await runtime.start();
  const context = await runtime.activate(id);
  return { runtime, context, entry: runtime.entries.get(id) };
}

/** Answers questions of the host, and lists them. */
function user(answer = true) {
  const asked = [];
  return {
    asked,
    decide: value => {
      answer = value;
    },
    askPermission: async ({ permission }) => {
      asked.push(permission);
      return answer;
    },
  };
}

/** Replaces the browser's fetch. Records what would be sent. */
function browser(t, respond = () => new Response('ok')) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    return respond(request);
  });
  return calls;
}

/** The native protocol on top of Node, with its own cookie-free requests. */
function native() {
  const open = new Map();
  const bodies = new Map();
  const requests = [];
  const send = async request => {
    requests.push(request);
    const { id: key } = request;
    if (request.type === 'write') {
      bodies.set(key, [...(bodies.get(key) ?? []), request.data]);
      return { ok: true };
    }
    if (request.type === 'open') {
      const controller = new AbortController();
      open.set(key, { controller });
      try {
        const response = await nodeFetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: bodies.has(key) ? new Blob(bodies.get(key)) : undefined,
          redirect: 'manual',
          signal: controller.signal,
        });
        open.get(key).reader = response.body?.getReader();
        return {
          ok: true,
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers],
        };
      } catch (error) {
        return { ok: false, code: 'unavailable', message: String(error.cause) };
      }
    }
    if (request.type === 'close') {
      open.get(key)?.controller.abort();
      open.delete(key);
      return { ok: true };
    }
    const part = await open.get(key)?.reader?.read();
    return { ok: true, data: part?.value };
  };
  return { send, requests, open };
}
const nodeFetch = globalThis.fetch;

async function serve(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `127.0.0.1:${server.address().port}`;
}

test('a plugin contacts only the servers that its manifest names', async t => {
  const calls = browser(t);
  const { context } = await install({
    hosts: ['api.example.test', '*.cdn.test', 'files.test:8443'],
  });
  for (const url of [
    service,
    'https://eu.cdn.test/a',
    'https://a.eu.cdn.test/a',
    'https://files.test:8443/a',
  ]) {
    assert.equal((await context.net.fetch(url)).status, 200);
  }
  assert.equal(calls.length, 4);
  for (const url of [
    'https://other.test/',
    'https://cdn.test/',
    'https://api.example.test:444/',
    'https://files.test/',
    'https://api.example.test.other.test/',
  ]) {
    await assert.rejects(context.net.fetch(url), {
      name: 'PluginError',
      code: 'missing_capability',
      message: /"hosts" does not include/,
    });
  }
  for (const url of [
    '/api/auth/session',
    'blob:https://api.example.test/1',
    'file:///etc/passwd',
    'https://user:password@api.example.test/',
  ]) {
    await assert.rejects(context.net.fetch(url), { code: 'invalid' });
  }
  assert.equal(calls.length, 4);
});

test('a request acts for the plugin, never for the AFFiNE user', async t => {
  const calls = browser(t);
  const origin = 'https://notes.example.test';
  for (const platform of ['web', 'desktop', 'android', 'ios']) {
    const { runtime, context } = await install(
      { hosts: ['*', 'api.example.test'] },
      { ...user(), platform }
    );
    runtime.grants.appOrigins = () => [origin, 'not an address'];
    await assert.rejects(context.net.fetch(`${origin}/graphql`), {
      code: 'missing_capability',
      message: new RegExp(`${product} server`),
    });
    calls.length = 0;
    await context.net.fetch(service);
    assert.equal(calls[0].credentials, 'omit');
    // Only a browser has cookies of the service itself.
    await context.net.fetch(service, { credentials: 'include' });
    assert.equal(calls[1].credentials, platform === 'web' ? 'include' : 'omit');
  }
  const { runtime, context } = await install({ hosts: ['notes.example.test'] });
  runtime.grants.appOrigins = () => [origin];
  calls.length = 0;
  await context.net.fetch(`${origin}/api`, { credentials: 'include' });
  assert.equal(calls[0].credentials, 'omit');
  await assert.rejects(context.net.connect('wss://notes.example.test/'), {
    code: 'permission_denied',
  });
});

test('the mobile apps add no AFFiNE token to a plugin request', async t => {
  const sent = [];
  const { createAuthFetch } = await loadModule(
    '../../apps/mobile-shared/src/auth/request.ts',
    {},
    {},
    { packages: 'bundle' }
  );
  const authFetch = createAuthFetch(
    {
      getValidAccessToken: async () => 'affine-session',
      refreshAccessToken: async () => 'affine-session',
    },
    async request => {
      sent.push(request);
      return new Response('ok');
    }
  );
  t.mock.method(globalThis, 'fetch', authFetch);
  const { context } = await install(
    { hosts: ['api.example.test'] },
    { platform: 'ios' }
  );
  await authFetch(service);
  assert.equal(sent[0].headers.get('authorization'), 'Bearer affine-session');
  await context.net.fetch(service, {
    credentials: 'include',
    headers: { authorization: 'Bearer service' },
  });
  assert.equal(sent[1].headers.get('authorization'), 'Bearer service');
  await context.net.fetch(service);
  assert.equal(sent[2].headers.get('authorization'), null);
});

test('a server that no manifest names needs the consent of the user', async t => {
  const calls = browser(t);
  for (const hosts of [undefined, ['*']]) {
    const answers = user();
    const { context } = await install({ hosts }, answers);
    const changes = [];
    context.permissions.onDidChange(names => changes.push(names));
    assert.equal(context.permissions.has('net:nas.local'), false);
    await Promise.all([
      context.net.fetch('https://nas.local/a'),
      context.net.fetch('https://nas.local/b'),
    ]);
    await context.net.fetch('https://nas.local/c');
    await context.net.fetch('http://localhost:11434/');
    assert.deepEqual(answers.asked, ['net:nas.local', 'net:localhost:11434']);
    assert.deepEqual(changes, [['net:nas.local'], ['net:localhost:11434']]);
    assert.equal(context.permissions.has('net:nas.local'), true);
    assert.equal(context.permissions.has('net:nas.local:8443'), false);
  }
  const { context } = await install({ hosts: undefined });
  const before = calls.length;
  await assert.rejects(context.net.fetch('https://nas.local/'), {
    code: 'permission_denied',
  });
  assert.equal(calls.length, before);
});

/** A page whose input events the test sends, as the user would. */
function page(t) {
  const listeners = [];
  globalThis.window = {
    addEventListener: (type, fn) => listeners.push({ type, fn }),
  };
  t.after(() => delete globalThis.window);
  return (type, fields) => {
    for (const listener of listeners) {
      if (listener.type === type) {
        listener.fn({ type, isTrusted: true, ...fields });
      }
    }
  };
}

test('a request never asks again after a refusal, also after a restart', async t => {
  browser(t);
  // What Chromium reports for seconds after any click or letter.
  t.mock.getter(globalThis, 'navigator', () => ({
    userActivation: { isActive: true },
    onLine: true,
  }));
  const input = page(t);
  const storage = memory();
  const answers = user(false);
  const first = await install({ hosts: ['*'] }, { ...answers, storage });
  const second = () => install({ hosts: ['*'] }, { ...answers, storage });
  for (const { context } of [first, first, await second()]) {
    input('click');
    await assert.rejects(context.net.fetch('https://nas.local/'), {
      code: 'permission_denied',
    });
    await assert.rejects(context.net.connect('wss://nas.local/'), {
      code: 'permission_denied',
    });
  }
  assert.deepEqual(answers.asked, ['net:nas.local']);
});

test('after a refusal a plugin can ask again only for a new click', async t => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const input = page(t);
  const answers = user(false);
  const { context } = await install(
    { hosts: ['*'] },
    {
      asked: answers.asked,
      askPermission: async question => {
        // The user presses "Don't allow".
        input('click');
        return answers.askPermission(question);
      },
    }
  );
  const ask = () => context.permissions.request('net:nas.local');
  const expectAsked = async (count, message) => {
    assert.equal(await ask(), false);
    assert.equal(answers.asked.length, count, message);
  };
  await expectAsked(1, 'the first time');
  await expectAsked(1, 'the refusing click');
  input('keydown', { key: 'a' });
  input('keydown', { key: 'Shift', shiftKey: true });
  input('keydown', { key: 'Enter', repeat: true });
  input('click', { isTrusted: false });
  await expectAsked(1, 'typing, a held key and a click made by a script');
  input('click');
  await expectAsked(2, 'a click');
  await expectAsked(2, 'the same click');
  input('keydown', { key: 'Enter' });
  await expectAsked(3, 'a command chosen with Enter');
  input('keydown', { key: 'k', ctrlKey: true });
  await expectAsked(4, 'a shortcut');
  input('click');
  now += 6000;
  await expectAsked(4, 'an old click');
});

test('a change in Settings is no wish to be asked again', async t => {
  const input = page(t);
  const answers = user();
  const { runtime, context, entry } = await install({ hosts: ['*'] }, answers);
  const name = 'net:nas.local';
  assert.equal(await context.permissions.request(name), true);
  const again = [];
  context.permissions.onDidChange(() => {
    if (!context.permissions.has(name)) {
      again.push(context.permissions.request(name));
    }
  });
  for (const type of ['click', 'keydown']) {
    // The input that changes the checkbox.
    input(type, { key: 'Enter' });
    runtime.grants.set(entry, [name], false);
    again.push(context.permissions.request(name));
    assert.deepEqual(await Promise.all(again.splice(0)), [false, false]);
    assert.deepEqual(answers.asked, [name], type);
    runtime.grants.set(entry, [name], true);
  }
  runtime.grants.set(entry, [name], false);
  input('click');
  assert.equal(await context.permissions.request(name), true);
  assert.equal(answers.asked.length, 2);
});

test('an optional capability is off until the user allows it', async t => {
  browser(t);
  const answers = user(false);
  const { runtime, context, entry } = await install(
    {
      capabilities: [],
      optionalCapabilities: ['net', 'storage'],
      hosts: ['api.example.test'],
    },
    answers
  );
  const changes = [];
  context.permissions.onDidChange(names => changes.push(names));
  assert.equal(context.permissions.has('net'), false);
  assert.throws(() => context.net.fetch(service), {
    code: 'permission_denied',
  });
  assert.throws(() => context.storage.device.set('a', 1), {
    code: 'permission_denied',
  });
  await assert.rejects(context.permissions.request('ai.generate'), {
    code: 'missing_capability',
  });
  await assert.rejects(context.permissions.request('net:other.test'), {
    code: 'missing_capability',
  });
  await assert.rejects(context.permissions.request('net:https://a.test/b'), {
    code: 'invalid',
  });
  assert.equal(await context.permissions.request('net'), false);
  assert.equal(context.permissions.has('net'), false);
  runtime.grants.set(entry, ['net'], false);
  answers.decide(true);
  // A server from the manifest needs no more than the capability.
  assert.equal(await context.permissions.request('net:api.example.test'), true);
  assert.deepEqual(answers.asked, ['net', 'net']);
  assert.equal(await context.permissions.request('net'), true);
  assert.equal(answers.asked.length, 2);
  assert.equal((await context.net.fetch(service)).status, 200);
  assert.deepEqual(changes, [['net'], ['net']]);
});

test('Settings can allow a server that the user refused', async t => {
  browser(t);
  const { runtime, context, entry } = await install(
    { capabilities: [], optionalCapabilities: ['net'], hosts: ['*'] },
    user(false)
  );
  assert.equal(await context.permissions.request('net:nas.local'), false);
  const listed = () => runtime.grants.list(entry);
  assert.deepEqual(listed(), [
    { permission: 'net', allowed: false },
    { permission: 'net:nas.local', allowed: false },
  ]);
  // A server is no use without the network.
  runtime.grants.set(entry, ['net:nas.local'], true);
  assert(listed().every(({ allowed }) => allowed));
  assert.equal((await context.net.fetch('https://nas.local/')).status, 200);
});

test('decisions last until a version asks for more, or the plugin is removed', async t => {
  browser(t);
  const storage = memory();
  const answers = user();
  const changes = { optionalCapabilities: ['storage'], hosts: ['*'] };
  const first = await install(changes, { ...answers, storage });
  await first.context.permissions.request('storage');
  await first.context.net.fetch('https://nas.local/');
  const restarted = await install(changes, { ...answers, storage });
  assert.equal(restarted.context.permissions.has('storage'), true);
  assert.equal(restarted.context.permissions.has('net:nas.local'), true);

  const update = async (more, approval) => {
    const manifest = { capabilities: ['net'], ...changes, ...more };
    const updated = createHost({ ...answers, storage });
    const plugin = { activate: context => context };
    await updated.load([{ ...fixture(id, manifest, plugin), approval }]);
    // What the question about the update says.
    const next = updated.entries.get(id).manifest;
    const resets = restarted.runtime.grants.isResetBy(next, approval);
    await updated.start();
    const { permissions } = await updated.activate(id);
    assert.equal(permissions.has('net'), true);
    assert.equal(permissions.has('net:nas.local'), !resets);
    return ['storage', 'net:nas.local'].filter(name => permissions.has(name));
  };
  const all = ['storage', 'net:nas.local'];
  assert.deepEqual(await update({}, 'sha256:same'), all);
  const less = { optionalCapabilities: [] };
  assert.deepEqual(await update(less, 'sha256:less'), ['net:nas.local']);
  const more = { optionalCapabilities: ['storage', 'comments.read'] };
  assert.deepEqual(await update(more, 'sha256:more'), []);

  restarted.runtime.grants.clear(id);
  assert.equal(storage.getItem(`grants:${id}`), null);
});

test('taking a permission away ends the work that used it', async t => {
  t.mock.method(
    globalThis,
    'fetch',
    (_, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
      })
  );
  const { runtime, context, entry } = await install({ hosts: ['*'] }, user());
  const nas = context.net.fetch('https://nas.local/');
  const other = context.net.fetch('https://other.test/');
  await new Promise(resolve => setTimeout(resolve, 20));
  let updates = 0;
  runtime.updates.subscribe(() => updates++);
  runtime.grants.set(entry, ['net:nas.local'], false);
  await assert.rejects(nas, {
    code: 'permission_denied',
    message: /nas\.local/,
  });
  assert.equal(updates, 1);
  // Settings keeps the server, so that the user can allow it again.
  assert.deepEqual(runtime.grants.list(entry), [
    { permission: 'net:nas.local', allowed: false },
    { permission: 'net:other.test', allowed: true },
  ]);
  runtime.grants.set(entry, ['net:nas.local'], true);
  assert.equal(context.permissions.has('net:nas.local'), true);
  await runtime.enable(id, false);
  await assert.rejects(other, { name: 'AbortError' });
});

test('an optional workspace.write makes open documents writable', async () => {
  const { runtime, context, entry } = await install(
    { capabilities: [], optionalCapabilities: ['workspace.write'] },
    user()
  );
  let accessChanged = 0;
  runtime.binding.accessChanged.subscribe(() => accessChanged++);
  assert.throws(() => runtime.save(id, {}, true), /workspace\.write/);
  await context.permissions.request('workspace.write');
  assert.equal(accessChanged, 1);
  assert.throws(
    () => runtime.save(id, {}, true),
    error => {
      assert.doesNotMatch(String(error), /Requires workspace\.write/);
      return true;
    }
  );
  runtime.grants.set(entry, ['workspace.write'], false);
  assert.equal(accessChanged, 2);
});

test('a browser failure says what may be wrong', async t => {
  const failure = new TypeError('Failed to fetch');
  t.mock.method(globalThis, 'fetch', async () => {
    throw failure;
  });
  const online = { onLine: true };
  t.mock.getter(globalThis, 'navigator', () => online);
  const { context } = await install({ hosts: ['api.example.test'] });
  assert.equal(context.net.mode, 'browser');
  await assert.rejects(context.net.fetch(service), {
    name: 'PluginError',
    code: 'unavailable',
    message: /api\.example\.test.*CORS/,
    cause: failure,
  });
  online.onLine = false;
  await assert.rejects(context.net.fetch(service), { code: 'offline' });
  await assert.rejects(
    context.net.fetch(service, { method: 'GET', body: 'x' }),
    { code: 'invalid' }
  );
  await assert.rejects(
    context.net.fetch(service, { signal: AbortSignal.abort('stop') }),
    error => error === 'stop'
  );
});

test('a browser redirect to another server is refused', async t => {
  const address = await serve(t, (request, response) => {
    if (request.url === '/away') {
      response.writeHead(302, { location: `http://localhost:${port}/` });
    }
    response.end('ok');
  });
  const port = address.split(':')[1];
  const { context } = await install({ hosts: [address] });
  assert.equal(
    await (await context.net.fetch(`http://${address}/`)).text(),
    'ok'
  );
  await assert.rejects(context.net.fetch(`http://${address}/away`), {
    code: 'permission_denied',
    message: /redirects to localhost/,
  });
});

test('native requests check each redirect before they follow it', async t => {
  const seen = [];
  const record = async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    seen.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.authorization,
      type: request.headers['content-type'],
      body: String(Buffer.concat(chunks)),
    });
    const target = new URL(request.url, 'http://local').searchParams;
    if (target.has('to')) {
      response.writeHead(Number(target.get('status') ?? 302), {
        location: target.get('to'),
      });
    } else {
      response.setHeader('retry-after', '5');
    }
    response.end(request.method === 'HEAD' ? undefined : 'done');
  };
  const first = await serve(t, record);
  const second = await serve(t, record);
  const third = await serve(t, record);
  let turns = 0;
  const loop = await serve(t, (_, response) => {
    turns++;
    response.writeHead(302, { location: '/' }).end();
  });
  const { send } = native();
  const { context } = await install(
    { hosts: [first, second, loop] },
    { platform: 'desktop', net: send }
  );
  assert.equal(context.net.mode, 'native');
  const post = (path, init) =>
    context.net.fetch(`http://${first}${path}`, {
      method: 'POST',
      body: 'text',
      headers: { authorization: 'Bearer service' },
      ...init,
    });

  const direct = await post('/plain');
  assert.equal(await direct.text(), 'done');
  assert.equal(direct.headers.get('retry-after'), '5');
  assert.equal(direct.redirected, false);

  const kept = await post(`/a?status=307&to=http://${second}/b`);
  assert.equal(kept.url, `http://${second}/b`);
  assert.equal(kept.redirected, true);
  assert.deepEqual(seen.at(-1), {
    method: 'POST',
    url: '/b',
    authorization: undefined,
    type: 'text/plain;charset=UTF-8',
    body: 'text',
  });

  await post('/a?to=/same');
  assert.deepEqual(seen.at(-1), {
    method: 'GET',
    url: '/same',
    authorization: 'Bearer service',
    type: undefined,
    body: '',
  });

  seen.length = 0;
  await assert.rejects(post(`/a?to=http://${third}/`), {
    code: 'missing_capability',
  });
  assert.equal(seen.length, 1);
  await assert.rejects(post('/a?to=/a?to=file:///etc/passwd'), {
    code: 'unavailable',
  });
  await assert.rejects(post('/a?to=/same', { redirect: 'error' }), {
    code: 'unavailable',
  });
  const manual = await post('/a?to=/same', { redirect: 'manual' });
  assert.equal(manual.status, 302);
  assert.equal(manual.headers.get('location'), '/same');
  await assert.rejects(context.net.fetch(`http://${loop}/`), {
    code: 'unavailable',
  });
  assert.equal(turns, 21);
  const head = await context.net.fetch(`http://${first}/`, { method: 'HEAD' });
  assert.equal(head.body, null);
});

test('a request whose file changed is stale, wherever the file is', async t => {
  const address = await serve(t, (request, response) => {
    request.resume();
    request.on('end', () => response.end('ok'));
  });
  const root = await mkdtemp(join(tmpdir(), 'net-'));
  t.after(() => rm(root, { recursive: true }));
  const path = join(root, 'picked');
  const { send, requests } = native();
  const hosts = { hosts: [address] };
  const web = await install(hosts);
  const app = await install(hosts, { platform: 'desktop', net: send });
  const upload = ({ context }, body) =>
    context.net.fetch(`http://${address}/`, { method: 'POST', body });
  const stale = error => {
    assert.equal(error.name, 'PluginError');
    assert.equal(error.code, 'stale');
    assert.match(error.message, /file changed or was deleted/);
    return true;
  };
  const bodies = [
    file => file,
    file => file.slice(0, 4),
    file => new Blob(['head', file, 'tail']),
  ];
  for (const client of [web, app]) {
    for (const wrap of bodies) {
      await writeFile(path, 'some content');
      const body = wrap(await openAsBlob(path));
      assert.equal((await upload(client, body)).status, 200);
      await writeFile(path, 'other content, and longer');
      await assert.rejects(upload(client, body), stale);
    }
  }

  // The app must not keep the parts that it already has.
  await writeFile(path, Buffer.alloc(3 * 1024 * 1024));
  const large = await openAsBlob(path);
  // Node reads the file here. Chromium does not for a file inside a Blob.
  t.mock.method(Request.prototype, 'blob', async () => large);
  requests.length = 0;
  const changing = await install(hosts, {
    platform: 'desktop',
    net: async request => {
      const answer = await send(request);
      if (request.type === 'write') {
        await writeFile(path, 'changed');
      }
      return answer;
    },
  });
  await assert.rejects(upload(changing, large), stale);
  assert.deepEqual(
    requests.map(({ type }) => type),
    ['write', 'close']
  );
  assert.equal(requests[0].id, requests[1].id);
});

test('a failed body stream rejects with its own error', async t => {
  const address = await serve(t, (request, response) => {
    request.on('error', () => {});
    request.resume();
    request.on('end', () => response.end('ok'));
  });
  const { send, requests } = native();
  const hosts = { hosts: [address] };
  const web = await install(hosts);
  const app = await install(hosts, { platform: 'desktop', net: send });
  for (const { context } of [web, app]) {
    const upload = (source, init) =>
      context.net.fetch(`http://${address}/`, {
        method: 'POST',
        body: new ReadableStream(source),
        duplex: 'half',
        ...init,
      });
    for (const failure of [
      new DOMException('Cancelled by the user', 'AbortError'),
      new Error('Encryption key missing'),
      new TypeError('Failed to fetch'),
    ]) {
      await assert.rejects(
        upload({ pull: stream => stream.error(failure) }),
        error => error === failure
      );
    }
    await assert.rejects(
      upload({
        pull: stream => {
          stream.enqueue('text');
          stream.close();
        },
      }),
      { code: 'invalid', message: /Uint8Array/ }
    );
    // Stopping the request stops the plugin's stream too.
    const stop = new AbortController();
    const reason = new Error('enough');
    const cancelled = Promise.withResolvers();
    let pulls = 0;
    const stopped = upload(
      {
        pull: stream =>
          pulls++ ? stop.abort(reason) : stream.enqueue(new Uint8Array(1)),
        cancel: cancelled.resolve,
      },
      { signal: stop.signal }
    );
    await assert.rejects(stopped, error => error === reason);
    assert.equal(await cancelled.promise, reason);
    // The browser's own checks still apply to the plugin's stream.
    const used = new Blob(['x']).stream();
    await used.getReader().read();
    await assert.rejects(upload({}, { body: used }), { code: 'invalid' });
  }
  assert.deepEqual(requests, []);
  const sent = await app.context.net.fetch(`http://${address}/`, {
    method: 'POST',
    body: new Blob(['some ', 'content']).stream(),
    duplex: 'half',
  });
  assert.equal(await sent.text(), 'ok');
  assert.equal(String(Buffer.from(requests[0].data)), 'some content');
  await assert.rejects(
    app.context.net.fetch(service, { signal: AbortSignal.abort() }),
    { name: 'AbortError' }
  );
});

test('native responses stream, stop with their signal and leave nothing open', async t => {
  const large = 8 * 1024 * 1024;
  const address = await serve(t, async (request, response) => {
    if (request.url === '/large') {
      response.end(Buffer.alloc(large, 1));
      return;
    }
    if (request.url === '/upload') {
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
      }
      response.end(String(size));
      return;
    }
    if (request.url === '/empty') {
      response.writeHead(204).end();
      return;
    }
    response.write('first');
  });
  const { send, open, requests } = native();
  const { runtime, context } = await install(
    { hosts: [address] },
    { platform: 'android', net: send }
  );
  const get = (path, init) =>
    context.net.fetch(`http://${address}${path}`, init);
  assert.equal((await (await get('/large')).arrayBuffer()).byteLength, large);
  const upload = { method: 'POST', body: new Uint8Array(large + 1) };
  assert.equal(await (await get('/upload', upload)).text(), String(large + 1));
  assert.equal(requests.filter(({ type }) => type === 'write').length, 9);
  assert.equal((await get('/empty')).status, 204);

  const reading = async init => {
    const reader = (await get('/stream', init)).body.getReader();
    assert.equal(String(Buffer.from((await reader.read()).value)), 'first');
    return reader;
  };
  const cancelled = await reading();
  await cancelled.cancel();
  const controller = new AbortController();
  const aborted = await reading({ signal: controller.signal });
  const next = aborted.read();
  controller.abort(new Error('enough'));
  await assert.rejects(next, /enough/);
  const stopped = await reading();
  await runtime.enable(id, false);
  await assert.rejects(stopped.read(), { name: 'AbortError' });
  const left = [...open.values()].filter(({ reader }) => reader);
  assert.ok(left.length <= 2, 'finished responses only');
});

test('native errors keep their meaning', async t => {
  const online = { onLine: true };
  t.mock.getter(globalThis, 'navigator', () => online);
  let answer = { ok: false, code: 'timeout', message: 'slow' };
  const { context } = await install(
    { hosts: ['api.example.test'] },
    { platform: 'desktop', net: async () => answer }
  );
  await assert.rejects(context.net.fetch(service), { code: 'timeout' });
  answer = { ok: false, code: 'unavailable', message: 'net::ERR_CERT' };
  await assert.rejects(context.net.fetch(service), {
    code: 'unavailable',
    message: /ERR_CERT/,
  });
  online.onLine = false;
  await assert.rejects(context.net.fetch(service), { code: 'offline' });
});

class TestSocket extends EventTarget {
  static all = [];
  readyState = 0;
  constructor(url, protocols) {
    super();
    Object.assign(this, { url: String(url), protocols, closes: [] });
    TestSocket.all.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event('open'));
  }
  close(code) {
    if (this.readyState < 2) {
      this.closes.push(code);
      this.readyState = 3;
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  }
}

async function socketAt(index) {
  for (let turn = 0; turn < 50 && !TestSocket.all[index]; turn++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  return TestSocket.all[index];
}

test('sockets need a declared server and close with the plugin, not the workspace', async t => {
  TestSocket.all.length = 0;
  const { WebSocket } = globalThis;
  globalThis.WebSocket = TestSocket;
  t.after(() => {
    globalThis.WebSocket = WebSocket;
  });
  const { runtime, context, entry } = await install(
    { hosts: ['live.example.test', '*'] },
    user()
  );
  const url = 'wss://live.example.test/updates';
  await assert.rejects(
    (await install({ hosts: ['live.example.test'] })).context.net.connect(
      'wss://other.test/'
    ),
    { code: 'missing_capability' }
  );
  await assert.rejects(context.net.connect('https://live.example.test/'), {
    code: 'invalid',
  });
  const held = () => entry.lifetime.resources().socket ?? 0;

  const connecting = context.net.connect(url, { protocols: ['v1'] });
  (await socketAt(0)).open();
  const socket = await connecting;
  assert.deepEqual(socket.protocols, ['v1']);
  assert.equal(held(), 1);
  runtime.binding.set();
  assert.equal(socket.readyState, 1);
  socket.dispose();
  assert.deepEqual(socket.closes, [1000]);
  assert.equal(held(), 0);

  // The server ends one connection, and the plugin opens the next.
  const failed = context.net.connect(url);
  (await socketAt(1)).close();
  await assert.rejects(failed, { code: 'unavailable' });
  assert.equal(held(), 0);

  const controller = new AbortController();
  const aborted = context.net.connect(url, { signal: controller.signal });
  await socketAt(2);
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  assert.equal(TestSocket.all[2].readyState, 3);

  const asked = context.net.connect('wss://nas.local/');
  (await socketAt(3)).open();
  await asked;
  runtime.grants.set(entry, ['net:nas.local'], false);
  assert.equal(TestSocket.all[3].readyState, 3);

  const last = context.net.connect(url);
  (await socketAt(4)).open();
  await last;
  await runtime.enable(id, false);
  assert.equal(TestSocket.all[4].readyState, 3);
  assert.throws(() => context.net.connect(url), { code: 'disposed' });
});

test('another tab can take a permission away', async t => {
  browser(t);
  const listeners = new Set();
  t.mock.method(console, 'error');
  globalThis.window = {
    addEventListener: (type, fn) => type === 'storage' && listeners.add(fn),
  };
  t.after(() => delete globalThis.window);
  const storage = memory();
  const { context } = await install({ hosts: ['*'] }, { ...user(), storage });
  await context.net.fetch('https://nas.local/');
  const changes = [];
  context.permissions.onDidChange(names => changes.push(...names));
  const key = `grants:${id}`;
  const saved = JSON.parse(storage.getItem(key));
  saved.allowed['net:nas.local'] = false;
  storage.setItem(key, JSON.stringify(saved));
  listeners.forEach(fn => fn({ key: 'extensions:alice:' + key }));
  assert.deepEqual(changes, ['net:nas.local']);
  assert.equal(context.permissions.has('net:nas.local'), false);
});

test('the approval names the servers and what may be asked later', async () => {
  const { manifest } = await loadModule('../src/manifest.ts');
  const { changes, permissionTexts } = await loadModule(
    '../src/permissions.ts'
  );
  const servers = manifest =>
    permissionTexts(manifest).find(item => item.permission === 'net').shown;
  const make = fields =>
    manifest.parse(fixture(id, { capabilities: ['net'], ...fields }).manifest);
  const before = make({ hosts: ['api.example.org'] });
  const after = make({
    hosts: ['api.example.org', 'new.example.org', '*'],
    optionalCapabilities: ['ai.generate'],
  });
  assert.deepEqual(changes(before, after), [
    '+ ai.generate (optional)',
    '+ Server new.example.org',
    '+ Servers that you allow',
  ]);
  assert.deepEqual(servers(before), ['Servers: api.example.org.']);
  assert.match(
    servers(after).join('\n'),
    /new\.example\.org\.\nIt asks you before /
  );
  assert.deepEqual(
    permissionTexts(after).map(({ permission, asks }) => [permission, asks]),
    [
      ['read', false],
      ['net', false],
      ['ai.generate', true],
    ]
  );
  assert.match(servers(make({})).join(), /asks you before/);
});
