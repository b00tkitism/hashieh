import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const url = 'https://login.example.org/authorize?client_id=app&scope=a%20b';
const code = 'not-a-real-code';

const { CallbackInbox, readCallback, isPluginAddress } = await loadModule(
  '../src/callbacks.ts'
);

// Sign-ins that a test leaves open keep their timers.
const lifetimes = [];
after(() => lifetimes.forEach(lifetime => lifetime.dispose()));

/** Web Locks for pages that share a browser profile. */
function lockManager() {
  const tails = new Map();
  const request = async (name, options, run = options) => {
    const { signal } = options;
    signal?.throwIfAborted();
    const previous = tails.get(name) ?? Promise.resolve();
    const turn = Promise.withResolvers();
    tails.set(
      name,
      previous.then(() => turn.promise)
    );
    try {
      const aborted = new Promise((_, reject) =>
        signal?.addEventListener('abort', () => reject(signal.reason))
      );
      await Promise.race([previous, aborted]);
      return await run();
    } finally {
      turn.resolve();
    }
  };
  return { request, release: () => tails.clear() };
}

/** A desktop profile. Pages come and go; the main process keeps the inbox. */
function desktop() {
  const inbox = new CallbackInbox();
  const locks = lockManager();
  const opened = [];
  let pages = 0;
  const globals = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    globalThis: Object.create(globalThis, {
      navigator: { value: { locks } },
      crypto: { value: crypto },
    }),
  };
  return {
    inbox,
    opened,
    /** Every page is gone, with its locks and promises. */
    close() {
      pages++;
      locks.release();
    },
    async page({ account = 'alice', plugin = {}, ...options } = {}) {
      const { Host } = await loadModule('../src/host.ts', globals);
      const { authPlatform } = await loadModule('../src/oauth.ts', globals);
      const auth = authPlatform('desktop', {
        scheme: 'affine-test',
        callbacks: {
          async wait(...signIn) {
            const start = pages;
            const address = await inbox.wait(...signIn);
            return start === pages ? address : new Promise(() => {});
          },
          drop: (...signIn) => inbox.drop(...signIn),
        },
        openExternal: value => opened.push(new URL(value)),
      });
      const host = new Host({
        version: '0.27.5',
        platform: 'desktop',
        modules: {},
        storage: memory(),
        auth,
        ...options,
      });
      host.setDataAccount(account);
      await host.load([
        fixture(
          id,
          { capabilities: ['net', 'storage'], platforms: ['desktop'] },
          { activate: context => context, ...plugin }
        ),
      ]);
      await host.start();
      lifetimes.push(host.entries.get(id).lifetime);
      return { host, context: await host.activate(id) };
    },
    async next(count = 1) {
      for (let tries = 0; opened.length < count; tries++) {
        assert(tries < 5000, 'No page opened');
        await setImmediate();
      }
      return opened[count - 1].searchParams;
    },
  };
}

const answer = (query, extra = {}) =>
  `${query.get('redirect_uri')}?${new URLSearchParams({
    code,
    state: query.get('state'),
    ...extra,
  })}`;

test('a sign-in adds state and PKCE and returns the answer', async () => {
  const device = desktop();
  const { context } = await device.page();
  const signIn = context.auth.authorize({ url });
  const query = await device.next();
  assert(device.opened[0].search.startsWith('?client_id=app&scope=a%20b&'));
  assert.equal(query.get('redirect_uri'), context.auth.redirectUri);
  assert.equal(
    context.auth.redirectUri,
    'affine-test://plugin/org.example.test/callback'
  );
  assert(query.get('state').length >= 43);
  assert.equal(query.get('code_challenge_method'), 'S256');

  assert.equal(device.inbox.receive(answer(query, { iss: 'x' })), true);
  const result = await signIn;
  assert.deepEqual(result.params, { code, iss: 'x' });
  assert.equal(result.redirectUri, context.auth.redirectUri);
  assert.equal(
    createHash('sha256').update(result.codeVerifier).digest('base64url'),
    query.get('code_challenge')
  );
  assert.equal(await context.secrets.get(query.get('state')), undefined);
  assert.deepEqual(await context.secrets.keys(), []);
});

test('answers with another state or plugin are ignored', async () => {
  const device = desktop();
  const { context } = await device.page();
  const signIn = context.auth.authorize({ url });
  const query = await device.next();
  const right = answer(query);
  let settled = false;
  signIn.finally(() => {
    settled = true;
  });
  device.inbox.receive(right.replace(query.get('state'), 'forged'));
  device.inbox.receive(right.replace(id, 'org.example.other'));
  for (const bad of [
    'affine-test://plugin/org.example.test/callback?code=1',
    'affine-test://plugin/callback?code=1&state=2',
    'affine-test://workspace/org.example.test/callback?code=1&state=2',
  ]) {
    assert.equal(device.inbox.receive(bad), false);
  }
  await setImmediate();
  assert.equal(settled, false);
  device.inbox.receive(right);
  assert.deepEqual((await signIn).params, { code });
});

test('two sign-ins at once each get their own answer', async () => {
  const device = desktop();
  const { context } = await device.page();
  const first = context.auth.authorize({ url });
  const one = await device.next(1);
  const second = context.auth.authorize({ url, pkce: false });
  const two = await device.next(2);
  assert.equal(two.has('code_challenge'), false);
  device.inbox.receive(answer(two, { code: 'two' }));
  device.inbox.receive(answer(one, { code: 'one' }));
  assert.equal((await first).params.code, 'one');
  const result = await second;
  assert.equal(result.params.code, 'two');
  assert.equal('codeVerifier' in result, false);
});

test('cancelling ends the sign-in, and a late answer reaches nobody', async () => {
  const device = desktop();
  const { context } = await device.page();
  const controller = new AbortController();
  const signIn = context.auth.authorize({ url, signal: controller.signal });
  const query = await device.next();
  const reason = new Error('Changed my mind');
  controller.abort(reason);
  await assert.rejects(signIn, reason);
  device.inbox.receive(answer(query));
  device.close();
  const { context: later } = await device.page();
  later.auth.onDidResume(() => assert.fail('Resumed a cancelled sign-in'));
  await setImmediate();
  await setImmediate();
  await assert.rejects(
    context.auth.authorize({ url, signal: AbortSignal.abort(reason) }),
    reason
  );
  assert.equal(device.opened.length, 1);
});

test('disabling the plugin ends its sign-in and drops the answer', async () => {
  const device = desktop();
  const { host, context } = await device.page();
  const signIn = context.auth.authorize({ url });
  const query = await device.next();
  await host.enable(id, false);
  await assert.rejects(signIn, { name: 'AbortError' });
  device.inbox.receive(answer(query));
  await host.enable(id, true);
  const again = await host.activate(id);
  again.auth.onDidResume(() => assert.fail('Resumed after disabling'));
  await setImmediate();
  await setImmediate();
  assert.throws(() => context.auth.onDidResume(() => {}), /disposed/);
});

test('an answer that starts the app reaches the plugin once', async () => {
  const device = desktop();
  const { context } = await device.page();
  const abandoned = context.auth.authorize({ url });
  abandoned.catch(() => {});
  const query = await device.next();
  // The page is gone, and its promise with it.
  device.close();
  device.inbox.receive(answer(query));

  const resumed = Promise.withResolvers();
  const next = await device.page();
  next.context.auth.onDidResume(resumed.resolve);
  const result = await resumed.promise;
  assert.deepEqual(result.params, { code });
  assert.equal(
    createHash('sha256').update(result.codeVerifier).digest('base64url'),
    query.get('code_challenge')
  );
  await setImmediate();
  const third = await device.page();
  third.context.auth.onDidResume(() => assert.fail('Delivered twice'));
  await setImmediate();
  await setImmediate();
});

test('another tab leaves a running sign-in alone, and other accounts never see it', async () => {
  const device = desktop();
  const { context } = await device.page();
  const signIn = context.auth.authorize({ url });
  const query = await device.next();
  const fail = () => assert.fail('Took over a running sign-in');
  const tab = await device.page();
  tab.context.auth.onDidResume(fail);
  const bob = await device.page({ account: 'bob' });
  bob.context.auth.onDidResume(fail);
  await setImmediate();
  device.inbox.receive(answer(query));
  assert.deepEqual((await signIn).params, { code });
  await setImmediate();
  await setImmediate();
});

test('a sign-in does not cross to another account', async () => {
  const device = desktop();
  const { host, context } = await device.page();
  const signIn = context.auth.authorize({ url });
  const query = await device.next();
  host.setDataAccount('bob');
  device.inbox.receive(answer(query));
  await assert.rejects(signIn, { code: 'stale' });
});

test('a sign-in that nobody finishes times out', async t => {
  const device = desktop();
  const { context } = await device.page();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signIn = context.auth.authorize({ url });
  const failure = assert.rejects(signIn, { code: 'timeout' });
  await device.next();
  t.mock.timers.tick(15 * 60_000);
  await failure;
});

test('wrong requests fail before a page opens', async () => {
  const device = desktop();
  const { context } = await device.page();
  for (const request of [
    { url: 'javascript:alert(1)' },
    { url: 'file:///etc/hosts' },
    { url: '/authorize' },
    { url: url + '&state=mine' },
    { url: url + '&redirect_uri=x' },
    { url, redirectUri: 'affine://elsewhere' },
  ]) {
    await assert.rejects(context.auth.authorize(request), { code: 'invalid' });
  }
  assert.equal(device.opened.length, 0);
  const relay = 'https://example.org/relay?to=affine';
  context.auth
    .authorize({ url, redirectParam: 'return_to', redirectUri: relay })
    .catch(() => {});
  assert.equal((await device.next()).get('return_to'), relay);

  const without = await device.page({ auth: undefined });
  await assert.rejects(without.context.auth.authorize({ url }), {
    code: 'unavailable',
  });
});

test('the inbox keeps few early answers, for a limited time', t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const inbox = new CallbackInbox();
  const address = state => `affine://plugin/${id}/callback?state=${state}`;
  for (let index = 0; index < 30; index++) {
    inbox.receive(address(index));
  }
  const pending = Symbol('pending');
  const look = state =>
    Promise.race([inbox.wait(id, String(state)), setImmediate(pending)]);
  return (async () => {
    assert.equal(await look(0), pending);
    assert.equal(await look(29), address(29));
    t.mock.timers.tick(15 * 60_000);
    assert.equal(await look(28), pending);
  })();
});

test('answers are read from the query and the fragment', () => {
  const read = readCallback(
    `affine://plugin/${id}/callback?state=s&error=access_denied#x=1`
  );
  assert.deepEqual(read, {
    plugin: id,
    state: 's',
    params: { x: '1', error: 'access_denied' },
  });
  assert.equal(isPluginAddress('affine://plugin/x'), true);
  assert.equal(isPluginAddress('affine://plugins/x'), false);
  assert.equal(isPluginAddress('affine://authentication?method=oauth'), false);
});

test('openExternal opens web and mail addresses only', async () => {
  const window = new Window();
  const links = [];
  window.HTMLAnchorElement.prototype.click = function () {
    links.push([this.href, this.target, this.rel]);
  };
  const { openExternal } = await loadModule('../src/oauth.ts', {
    document: window.document,
  });
  for (const bad of [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' file:///etc/passwd',
    'data:text/html,x',
    'affine://workspace/x',
    'example.org',
    '',
  ]) {
    assert.throws(() => openExternal(bad, 'web'), { code: 'invalid' });
  }
  openExternal('https://example.org/a', 'web');
  openExternal('mailto:a@example.org', 'web');
  openExternal('mailto:a@example.org', 'desktop');
  const native = [];
  openExternal('http://example.org/', 'android', value => native.push(value));
  assert.deepEqual(native, ['http://example.org/']);
  const rel = 'noopener noreferrer';
  assert.deepEqual(links, [
    ['https://example.org/a', '_blank', rel],
    ['mailto:a@example.org', '', rel],
    ['mailto:a@example.org', '_blank', rel],
  ]);
  await window.happyDOM.close();
});

/** Runs the callback page's own script against the app's side of it. */
async function callbackPage(address) {
  const html = await readFile(
    new URL('../../core/public/plugin-callback.html', import.meta.url),
    'utf8'
  );
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  assert(!/(src|href)=/.test(html), 'The page must not load anything');
  const message = { textContent: '' };
  const { search, hash, pathname, href } = new URL(address);
  const location = { search, hash, pathname, href };
  const page = { message, closed: false, channel: undefined };
  class Channel extends BroadcastChannel {
    constructor(name) {
      super(name);
      page.channel = this;
      this.unref();
    }
  }
  new Function(
    'location',
    'history',
    'document',
    'window',
    'BroadcastChannel',
    'setTimeout',
    'clearTimeout',
    script
  )(
    location,
    { replaceState: (_, __, path) => (location.href = path) },
    { getElementById: () => message },
    { close: () => (page.closed = true) },
    Channel,
    () => 0,
    () => {}
  );
  assert.equal(location.href, pathname);
  return page;
}

test('the web callback page answers a tab that is not ready yet', async () => {
  const { browserCallbacks } = await loadModule('../src/oauth.ts');
  const address = `https://notes.example.org/plugin-callback.html?code=${code}&state=web`;
  const page = await callbackPage(address);
  const callbacks = browserCallbacks();
  assert.equal(await callbacks.wait(id, 'web'), address);
  assert.equal(page.closed, false);
  callbacks.drop(id, 'web');
  while (!page.closed) {
    await setImmediate();
  }
  const stray = await callbackPage('https://notes.example.org/x.html');
  assert.equal(stray.channel, undefined);
  assert.match(stray.message.textContent, /only finishes sign-ins/);
});

test('the web opens its page during the click and offers a way out', async () => {
  const window = new Window();
  const { document } = window;
  window.HTMLDialogElement.prototype.showModal ??= function () {
    this.open = true;
  };
  const pages = [];
  let blocked = true;
  window.open = () => {
    if (blocked) {
      return null;
    }
    const page = {
      opener: window,
      closed: false,
      location: { replace: value => (page.url = new URL(value)) },
      close: () => (page.closed = true),
    };
    pages.push(page);
    return page;
  };
  const text = key => values => [key, ...Object.values(values ?? {})].join(' ');
  const I18n = new Proxy({}, { get: (_, key) => text(key) });
  const globals = {
    indexedDB: new IDBFactory(),
    IDBKeyRange,
    window,
    document,
    HTMLElement: window.HTMLElement,
    location: { origin: 'https://notes.example.org' },
    environment: { subPath: '/notes/' },
  };
  const mocks = { '@affine/i18n': { I18n } };
  const { Host } = await loadModule('../src/host.ts', globals, mocks);
  const { authPlatform } = await loadModule('../src/oauth.ts', globals, mocks);
  const host = new Host({
    version: '0.27.5',
    platform: 'web',
    modules: {},
    storage: memory(),
    auth: authPlatform('web'),
  });
  await host.load([
    fixture(
      id,
      { capabilities: ['net'], name: 'Tasks' },
      { activate: context => context }
    ),
  ]);
  await host.start();
  const { auth } = await host.activate(id);
  const callback = 'https://notes.example.org/notes/plugin-callback.html';
  assert.equal(auth.redirectUri, callback);
  const panel = async () => {
    for (let tries = 0; tries < 5000; tries++) {
      const dialog = document.querySelector('dialog');
      if (dialog?.querySelector('.ext-accept')) {
        return dialog;
      }
      await setImmediate();
    }
    assert.fail('No panel');
  };

  const refused = auth.authorize({ url });
  let dialog = await panel();
  assert.match(
    dialog.textContent,
    /sign-in\.blocked Tasks login\.example\.org/
  );
  blocked = false;
  dialog.querySelector('.ext-accept').click();
  assert.match(dialog.textContent, /sign-in\.waiting Tasks/);
  assert.equal(pages[0].opener, null);
  assert.equal(pages[0].url.searchParams.get('redirect_uri'), callback);
  dialog.querySelector('.ext-close').click();
  await assert.rejects(refused, { name: 'AbortError' });
  assert.equal(pages[0].closed, true);

  const signIn = auth.authorize({ url });
  // Before the first microtask, while the browser still sees the click.
  assert.equal(pages.length, 2);
  dialog = await panel();
  const state = pages[1].url.searchParams.get('state');
  const page = await callbackPage(`${callback}?code=${code}&state=${state}`);
  assert.deepEqual((await signIn).params, { code });
  assert.equal(document.querySelector('dialog'), null);
  while (!page.closed) {
    await setImmediate();
  }
  await window.happyDOM.close();
});
