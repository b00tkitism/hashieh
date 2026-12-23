import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { setImmediate, setTimeout } from 'node:timers/promises';

import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { Window } from 'happy-dom';

import { fixture, id, memory } from './host-fixture.mjs';
import { loadModule } from './load-module.mjs';

const url = 'https://login.example.org/authorize?client_id=app&scope=a%20b';
const code = 'not-a-real-code';

const { CallbackInbox, readCallback, isPluginAddress } = await loadModule(
  '../src/callbacks.ts'
);

// Sign-ins and handlers that a test leaves open keep their timers and channels.
const hosts = [];
after(() => hosts.forEach(host => host.entries.get(id).lifetime.dispose()));

/** Web Locks for pages that share a browser profile. */
function lockManager() {
  const tails = new Map();
  return () => {
    const held = new Set();
    const gone = Promise.withResolvers();
    const request = async (name, options, run = options) => {
      const { signal } = options;
      signal?.throwIfAborted();
      const previous = tails.get(name) ?? Promise.resolve();
      const turn = Promise.withResolvers();
      held.add(turn);
      tails.set(
        name,
        previous.then(() => turn.promise)
      );
      try {
        const aborted = new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(signal.reason))
        );
        await Promise.race([previous, aborted, gone.promise]);
        return await (held.has(turn) ? run() : new Promise(() => {}));
      } finally {
        held.delete(turn);
        turn.resolve();
      }
    };
    const release = () => {
      const turns = [...held];
      held.clear();
      turns.forEach(turn => turn.resolve());
      gone.resolve();
    };
    return { request, release };
  };
}

let devices = 0;

/**
 * A profile whose pages come and go. On desktop the main process keeps the
 * answers. With `web` the callback page repeats them, as in core/public.
 */
function desktop({ web = false, locks = true } = {}) {
  const inbox = new CallbackInbox();
  const connect = lockManager();
  const opened = [];
  const pages = new Set();
  const indexedDB = new IDBFactory();
  const scope = `device-${devices++}:`;
  const start = () => {
    const channels = new Set();
    class Channel extends BroadcastChannel {
      constructor(name) {
        super(scope + name);
        channels.add(this);
      }
      postMessage(data) {
        if (!page.closed) {
          super.postMessage(data);
        }
      }
    }
    const manager = connect();
    const page = {
      closed: false,
      globals: {
        indexedDB,
        IDBKeyRange,
        BroadcastChannel: Channel,
        globalThis: Object.create(globalThis, {
          navigator: { value: locks ? { locks: manager } : {} },
          crypto: { value: crypto },
        }),
      },
      /** Nothing of the page runs any more. */
      close() {
        page.closed = true;
        channels.forEach(channel => channel.close());
        manager.release();
        pages.delete(page);
      },
    };
    pages.add(page);
    return page;
  };
  const pageCallbacks = page => ({
    async wait(...signIn) {
      const address = await inbox.wait(...signIn);
      return page.closed ? new Promise(() => {}) : address;
    },
    drop: (...signIn) => page.closed || inbox.drop(...signIn),
  });
  return {
    inbox,
    opened,
    close: () => pages.forEach(page => page.close()),
    /** The web's callback page: it answers every tab until one is done. */
    callbackPage(address) {
      const channel = new BroadcastChannel(scope + 'affine-plugin-callback');
      const send = () => channel.postMessage({ type: 'callback', address });
      channel.onmessage = ({ data }) => {
        if (data.type === 'ready') {
          send();
        } else if (data.type === 'done') {
          channel.close();
        }
      };
      after(() => channel.close());
      send();
    },
    async page({ account = 'alice', plugin = {}, ...options } = {}) {
      const page = start();
      const { Host } = await loadModule('../src/host.ts', page.globals);
      const { authPlatform, browserCallbacks } = await loadModule(
        '../src/oauth.ts',
        page.globals
      );
      const auth = authPlatform('desktop', {
        scheme: 'affine-test',
        callbacks: web ? browserCallbacks() : pageCallbacks(page),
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
      hosts.push(host);
      return { host, context: await host.activate(id), close: page.close };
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

/** Start a sign-in and lose the page. Returns the address with its answer. */
async function interrupted(device, account) {
  const count = device.opened.length;
  const { context } = await device.page({ account });
  context.auth.authorize({ url }).catch(() => {});
  const query = await device.next(count + 1);
  device.close();
  return answer(query);
}

/** Long enough for everything that is going to happen. */
const quiet = () => setTimeout(50);

/** What the documented handler does: it saves under the current account. */
function saveResumed({ auth, secrets }) {
  const results = [];
  const subscription = auth.onDidResume(async result => {
    results.push(result.params.code);
    await secrets.set('tokens', result.params.code);
  });
  return { results, subscription };
}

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

for (const early of [true, false]) {
  test(`a resumed sign-in waits for its own account, answer ${early ? 'before' : 'after'} the switch`, async () => {
    const device = desktop();
    const address = await interrupted(device);
    const { host, context } = await device.page();
    const { results } = saveResumed(context);
    await quiet();
    if (early) {
      device.inbox.receive(address);
      host.setDataAccount('bob');
    } else {
      host.setDataAccount('bob');
      device.inbox.receive(address);
    }
    await quiet();
    assert.deepEqual(results, []);
    assert.equal(await context.secrets.get('tokens'), undefined);

    host.setDataAccount('alice');
    await quiet();
    assert.deepEqual(results, [code]);
    assert.equal(await context.secrets.get('tokens'), code);
    host.setDataAccount('bob');
    host.setDataAccount('alice');
    await quiet();
    assert.deepEqual(results, [code]);
  });
}

for (const resumed of [false, true]) {
  test(`tokens stay with the account that signed in, ${resumed ? 'onDidResume' : 'authorize'}`, async () => {
    const device = desktop();
    const address = resumed && (await interrupted(device));
    const { host, context } = await device.page();
    const received = Promise.withResolvers();
    if (resumed) {
      context.auth.onDidResume(received.resolve);
      device.inbox.receive(address);
    } else {
      context.auth.authorize({ url }).then(received.resolve, received.reject);
      device.inbox.receive(answer(await device.next()));
    }
    // As documented: request the tokens, then save them.
    const { params, secrets } = await received.promise;
    host.setDataAccount('bob');
    await context.secrets.set('tokens', 'of bob');
    await secrets.set('tokens', params.code);
    assert.equal(await secrets.get('tokens'), code);
    assert.equal(await context.secrets.get('tokens'), 'of bob');
    host.setDataAccount('alice');
    assert.equal(await context.secrets.get('tokens'), code);
  });
}

for (const resumed of [false, true]) {
  test(`tokens are saved although an AI tool runs meanwhile, ${resumed ? 'onDidResume' : 'authorize'}`, async () => {
    const device = desktop();
    const address = resumed && (await interrupted(device));
    const { host, context } = await device.page();
    const received = Promise.withResolvers();
    if (resumed) {
      context.auth.onDidResume(received.resolve);
    } else {
      context.auth.authorize({ url }).then(received.resolve, received.reject);
    }
    const reply = address || answer(await device.next());
    // ai-tools.test.mjs runs a real tool; this needs only its record.
    const task = {
      owner: host.entries.get(id),
      controller: new AbortController(),
    };
    host.ai.running.add(task);
    device.inbox.receive(reply);
    const { params, secrets } = await received.promise;
    const saved = secrets.set('tokens', params.code);
    await assert.rejects(context.secrets.set('tokens', 'x'), {
      code: 'permission_denied',
    });
    await quiet();
    const { store } = host.secrets;
    const owner = { plugin: id, account: 'alice' };
    assert.equal(await store.get(owner, 'data:tokens'), undefined);
    task.controller.abort();
    host.ai.running.delete(task);
    await saved;
    assert.equal(await context.secrets.get('tokens'), code);
  });
}

test('a tab that is already open takes over when the sign-in tab closes', async () => {
  const device = desktop();
  const tab = await device.page();
  const { results } = saveResumed(tab.context);
  const other = await device.page();
  const late = saveResumed(other.context);
  const bob = await device.page({ account: 'bob' });
  bob.context.auth.onDidResume(() => assert.fail('Another account'));
  await quiet();
  const first = await device.page();
  first.context.auth.authorize({ url }).catch(() => {});
  const address = answer(await device.next());
  await quiet();
  first.close();
  await quiet();
  device.inbox.receive(address);
  await quiet();
  assert.deepEqual([...results, ...late.results], [code]);
  assert.equal(await tab.context.secrets.get('tokens'), code);
});

// Each step that a tab needs for an answer can fail while the key store is busy.
for (const [step, web] of [
  ['get', false],
  ['get', true],
  ['take', true],
  ['keys', false],
]) {
  test(`a tab still takes over after its store fails once, ${step} on ${web ? 'the web without locks' : 'desktop'}`, async t => {
    t.mock.method(console, 'warn', () => {});
    const device = desktop({ web, locks: !web });
    // `keys` is for a sign-in from before this tab, the others for a later one.
    let address = step === 'keys' && (await interrupted(device));
    const tab = await device.page();
    const { store } = tab.host.secrets;
    let failures = 0;
    tab.host.secrets.store = {
      ...store,
      [step]: async (...args) => {
        if (!failures++) {
          throw new Error('busy');
        }
        return store[step](...args);
      },
    };
    const { results } = saveResumed(tab.context);
    if (!address) {
      await quiet();
      const page = await device.page();
      page.context.auth.authorize({ url, pkce: !web }).catch(() => {});
      address = answer(await device.next());
      await quiet();
      page.close();
    }
    if (web) {
      device.callbackPage(address);
    } else {
      device.inbox.receive(address);
    }
    await setTimeout(2000);
    assert(failures > 1);
    assert.deepEqual(results, [code]);
    assert.deepEqual(await store.keys({ plugin: id, account: 'alice' }), [
      'data:tokens',
    ]);
  });
}

test('an answer is not delivered again when its sign-in cannot be deleted', async t => {
  t.mock.method(console, 'warn', () => {});
  const device = desktop();
  const address = await interrupted(device);
  const { host, context } = await device.page();
  const { store } = host.secrets;
  host.secrets.store = {
    ...store,
    delete: async () => {
      throw new Error('busy');
    },
  };
  const { results } = saveResumed(context);
  device.inbox.receive(address);
  await setTimeout(1000);
  assert.deepEqual(results, [code]);
});

test('a disposed handler stops trying', async t => {
  t.mock.method(console, 'warn', () => {});
  const device = desktop();
  const address = await interrupted(device);
  const { host, context } = await device.page();
  let tries = 0;
  host.secrets.store = {
    ...host.secrets.store,
    get: async () => {
      tries++;
      throw new Error('busy');
    },
  };
  const { results, subscription } = saveResumed(context);
  device.inbox.receive(address);
  await quiet();
  subscription.dispose();
  await setTimeout(700);
  assert.equal(tries, 1);
  assert.deepEqual(results, []);
});

test('a waiting tab gets nothing from a sign-in that ends in its own tab', async () => {
  const device = desktop();
  const tab = await device.page();
  const { results } = saveResumed(tab.context);
  const { host, context } = await device.page();
  // Slow enough that a lock released too early would show the sign-in.
  const { store } = host.secrets;
  host.secrets.store = {
    ...store,
    delete: async (...args) => {
      await quiet();
      await store.delete(...args);
    },
  };
  const signIn = context.auth.authorize({ url });
  const address = answer(await device.next());
  await quiet();
  device.inbox.receive(address);
  assert.equal((await signIn).params.code, code);
  device.inbox.receive(address);
  await setTimeout(150);
  assert.deepEqual(results, []);
  assert.deepEqual(await store.keys({ plugin: id, account: 'alice' }), []);
});

for (const locks of [true, false]) {
  const name = locks ? 'with' : 'without';
  test(`on the web an answer arrives once in several tabs, ${name} locks`, async () => {
    const device = desktop({ web: true, locks });
    const tabs = [await device.page(), await device.page()];
    const results = tabs.map(({ context }) => saveResumed(context).results);
    await quiet();
    const first = await device.page();
    const signIn = first.context.auth.authorize({ url, pkce: false });
    const query = await device.next();
    // A tab that opens now finds the saved sign-in instead of hearing of it.
    const late = await device.page();
    results.push(saveResumed(late.context).results);
    await quiet();
    device.callbackPage(answer(query));
    assert.equal((await signIn).params.code, code);
    await setTimeout(700);
    assert.deepEqual(results.flat(), []);

    first.context.auth.authorize({ url, pkce: false }).catch(() => {});
    const second = await device.next(2);
    await quiet();
    first.close();
    device.callbackPage(answer(second, { code: 'two' }));
    await setTimeout(700);
    assert.deepEqual(results.flat(), ['two']);
  });
}

test('without locks a replaced handler leaves the answer for the next one', async () => {
  const device = desktop({ web: true, locks: false });
  const address = await interrupted(device);
  const { host, context } = await device.page();
  const first = saveResumed(context);
  // Replaced while it takes the answer, which is then saved again.
  const { store } = host.secrets;
  let second;
  host.secrets.store = {
    ...store,
    take: async (...args) => {
      const found = await store.take(...args);
      if (!second) {
        first.subscription.dispose();
        second = saveResumed(context);
        await quiet();
      }
      return found;
    },
  };
  device.callbackPage(address);
  await setTimeout(1500);
  assert.deepEqual([first.results, second.results], [[], [code]]);
});

test("a sign-in resumes when its account's workspace opens later", async () => {
  const device = desktop();
  const address = await interrupted(device);
  const { host, context } = await device.page({ account: 'local' });
  const { results } = saveResumed(context);
  device.inbox.receive(address);
  await quiet();
  assert.deepEqual(results, []);
  host.setDataAccount('alice');
  await quiet();
  assert.deepEqual(results, [code]);
});

test('an answer goes to the handler that is registered when it arrives', async () => {
  const device = desktop();
  const address = await interrupted(device);
  const { context } = await device.page();
  const first = saveResumed(context);
  first.subscription.dispose();
  const second = saveResumed(context);
  await quiet();
  second.subscription.dispose();
  device.inbox.receive(address);
  await quiet();
  const third = saveResumed(context);
  await quiet();
  assert.deepEqual(
    [first, second, third].map(({ results }) => results),
    [[], [], [code]]
  );
});

test('disposing a handler as the answer arrives keeps it for the next one', async () => {
  const device = desktop();
  const address = await interrupted(device);
  const { context } = await device.page();
  const first = saveResumed(context);
  await quiet();
  device.inbox.receive(address);
  first.subscription.dispose();
  const second = saveResumed(context);
  await quiet();
  assert.deepEqual([first.results, second.results], [[], [code]]);
});

test('expired sign-ins are removed without a handler', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const device = desktop();
  await interrupted(device);
  await interrupted(device);
  await interrupted(device, 'bob');
  t.mock.timers.tick(14 * 60_000);
  const saved = async (host, account) =>
    (await host.secrets.store.keys({ plugin: id, account })).length;

  const early = await device.page();
  await quiet();
  assert.equal(await saved(early.host, 'alice'), 2);
  device.close();

  t.mock.timers.tick(60_000);
  const { host, context } = await device.page();
  await context.secrets.set('auth:mine', 'kept');
  await quiet();
  assert.deepEqual(await context.secrets.keys(), ['auth:mine']);
  assert.equal(await saved(host, 'alice'), 1);
  assert.equal(await saved(host, 'bob'), 1);
  host.setDataAccount('bob');
  await quiet();
  assert.equal(await saved(host, 'bob'), 0);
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
  const stopped = new AbortController();
  const replaced = new AbortController();
  const waits = [stopped, replaced].map(({ signal }) =>
    callbacks.wait(id, 'other', signal)
  );
  const last = callbacks.wait(id, 'other');
  replaced.abort();
  stopped.abort();
  assert.deepEqual(await Promise.all(waits), [undefined, undefined]);
  callbacks.drop(id, 'other');
  assert.equal(await last, undefined);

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
