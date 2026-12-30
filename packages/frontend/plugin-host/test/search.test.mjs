import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BroadcastChannel } from 'node:worker_threads';

import { loadModule } from './load-module.mjs';

const provider = (fn, extra) => ({
  fn,
  id: 'text',
  version: 1,
  owner: { manifest: { id: 'org.example.search' } },
  ...extra,
});

async function setup(t, Channel = BroadcastChannel) {
  const { listen, createPluginIndex } = await loadModule('../src/search.ts', {
    BroadcastChannel: Channel,
    indexedDB: {},
  });
  const jobs = new EventEmitter();
  const log = [];
  const connect = () => {
    const index = createPluginIndex('workspace', (id, stale) => {
      log.push(stale ? ['stale', id] : id);
      jobs.emit('scheduled', id);
    });
    t.after(() => index.close());
    return index;
  };
  const index = connect();
  const renderer = (providers, workspace = 'workspace', options) => {
    const stop = listen(() => workspace, providers, options);
    t.after(stop);
    return stop;
  };
  const scheduled = () =>
    once(jobs, 'scheduled', { signal: AbortSignal.timeout(6000) });
  const versions = new Map();
  async function page(id, timestamp = 1, target = index) {
    const content = [];
    const { complete, enriched, version } = await target.enrich(
      id,
      [
        {
          get: key =>
            ({ blockId: ['a'], blob: ['photo'], flavour: 'affine:image' })[key],
          insert: (field, text) => content.push([field, text]),
        },
      ],
      timestamp
    );
    assert.equal(enriched, content.length > 0);
    versions.set(id, version);
    return { complete, content };
  }
  /** Whether the stored rows of this note can stay. */
  const isCurrent = (id, target = index) =>
    target.isCurrent(id, versions.get(id));
  return { index, connect, log, isCurrent, renderer, scheduled, page };
}

test('a cached page withdraws its providers until restored and detaches on cleanup', async () => {
  const page = new EventTarget();
  const revisions = [];
  class Channel {
    postMessage({ revision }) {
      revisions.push(revision);
    }

    close() {}
  }
  const { listen } = await loadModule('../src/search.ts', {
    globalThis: page,
    BroadcastChannel: Channel,
  });
  const stop = listen(
    () => 'workspace',
    () => [provider(() => 'text')]
  );
  const restore = () =>
    page.dispatchEvent(
      Object.assign(new Event('pageshow'), { persisted: true })
    );
  page.dispatchEvent(new Event('pagehide'));
  stop.announce();
  assert.deepEqual(revisions, [1, null]);
  restore();
  stop();
  restore();
  assert.deepEqual(revisions, [1, null, 2, null]);
});

test('provider changes invalidate unchanged documents, including on removal', async t => {
  const { isCurrent, renderer, scheduled, page } = await setup(t);
  assert.equal(isCurrent('old'), true);
  const providers = [];
  const stop = renderer(() => providers);
  renderer(() => [provider(() => 'unrelated')], 'other');
  providers.push(
    provider(({ docId, blockId, blobId }) => [docId, blockId, blobId].join(':'))
  );
  stop.announce();
  await scheduled();
  assert.equal(isCurrent('old'), false);
  const ids = ['old', ...Array.from({ length: 100 }, (_, i) => String(i))];
  const results = await Promise.all(ids.map(id => page(id)));
  for (const [i, result] of results.entries()) {
    assert.deepEqual(result, {
      complete: true,
      content: [['content', `${ids[i]}:a:photo`]],
    });
  }
  assert.equal(isCurrent('old'), true);
  providers.length = 0;
  stop.announce();
  await scheduled();
  assert.equal(isCurrent('old'), false);
  assert.deepEqual(await page('old'), { complete: true, content: [] });
  assert.equal(isCurrent('old'), true);
});

test(
  'a late worker discovers existing providers and waits for a busy window',
  { timeout: 6000 },
  async t => {
    class Channel extends BroadcastChannel {
      postMessage(data) {
        if (data.results) {
          setTimeout(() => super.postMessage(data), 600);
        } else {
          super.postMessage(data);
        }
      }
    }
    const { listen, createPluginIndex } = await loadModule('../src/search.ts', {
      BroadcastChannel: Channel,
      indexedDB: {},
    });
    const stop = listen(
      () => 'workspace',
      () => [provider(() => 'ready')]
    );
    t.after(stop);
    const ready = Promise.withResolvers();
    const index = createPluginIndex('workspace', ready.resolve);
    t.after(() => index.close());
    await ready.promise;
    const texts = [];
    await index.enrich(
      'busy',
      [
        {
          get: () => 'a',
          insert: (_, value) => texts.push(value),
        },
      ],
      1
    );
    assert.deepEqual(texts, ['ready']);
  }
);

test('all renderers contribute within the deadline, once per provider and block', async t => {
  const { renderer, scheduled, page } = await setup(t);
  // Each window adds a provider. One that adds none changes nothing.
  renderer(() => [provider(() => '')]);
  await scheduled();
  const delayed = provider(async () => delay(30, 'answer'), { id: 'delayed' });
  renderer(() => [delayed]);
  await scheduled();
  renderer(() => [
    provider(() => 'answer', { id: 'delayed' }),
    provider(() => Promise.reject(new Error('failed')), { id: 'failing' }),
    provider(() => new Promise(() => {}), { id: 'hung' }),
    provider(() => 'other', {
      owner: { manifest: { id: 'org.example.other' } },
    }),
  ]);
  await scheduled();
  const { content } = await page('doc');
  assert.deepEqual(content.sort(), [
    ['content', 'answer'],
    ['content', 'other'],
  ]);
});

test('slow callbacks finish without blocking the first pass or running twice', async t => {
  const { renderer, scheduled, index, page } = await setup(t);
  const late = Promise.withResolvers();
  let calls = 0;
  const providers = [
    provider(() => 'fast'),
    provider(
      () => {
        calls++;
        return late.promise;
      },
      { id: 'slow' }
    ),
  ];
  renderer(() => providers);
  await scheduled();
  assert.deepEqual(await page('doc'), {
    complete: false,
    content: [['content', 'fast']],
  });
  assert.equal(index.isCurrent('doc'), false);
  const next = scheduled();
  late.resolve('slow');
  assert.deepEqual(await next, ['doc']);
  assert.deepEqual(await page('doc'), {
    complete: true,
    content: [
      ['content', 'fast'],
      ['content', 'slow'],
    ],
  });
  assert.equal(index.isCurrent('doc'), true);
  assert.equal(calls, 1);
});

test('a hung callback cannot hide late text or make it survive a document change', async t => {
  const { renderer, scheduled, index, page } = await setup(t);
  const late = Promise.withResolvers();
  let text = late.promise;
  const providers = [
    provider(() => text),
    provider(() => new Promise(() => {}), { id: 'hung' }),
  ];
  renderer(() => providers);
  await scheduled();
  assert.deepEqual(await page('doc'), { complete: false, content: [] });
  const next = scheduled();
  late.resolve('late');
  assert.deepEqual(await next, ['doc']);
  assert.deepEqual(await page('doc'), {
    complete: false,
    content: [['content', 'late']],
  });
  text = 'new';
  assert.deepEqual(await page('doc', 2), {
    complete: false,
    content: [['content', 'new']],
  });
  assert.equal(index.isCurrent('doc'), false);
  index.forget('doc');
  text = 'recreated';
  assert.deepEqual((await page('doc', 2)).content, [['content', 'recreated']]);
});

async function controlledIndex(t) {
  let channel;
  const requests = [];
  class Channel {
    constructor() {
      channel = this;
    }

    postMessage(data) {
      if (data.requests) {
        requests.push(data);
      }
    }

    close() {}
  }
  const state = await setup(t, Channel);
  const providers = [{ key: 'one', plugin: 'one', version: 1, live: 1 }];
  const send = data =>
    channel.onmessage({
      data: {
        workspace: 'workspace',
        renderer: 'r',
        ...(data.revision && { providers }),
        ...data,
      },
    });
  send({ revision: 1 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return { ...state, send, requests };
}

test('unfinished search batches expire without retaining or replaying old text', async t => {
  const { index, page, send, requests } = await controlledIndex(t);
  const first = page('doc');
  const reply = {
    key: requests[0].key,
    docId: 'doc',
    results: [{ blockId: 'a', provider: 'one', text: 'first' }],
  };
  send(reply);
  assert.deepEqual(await first, {
    complete: false,
    content: [['content', 'first']],
  });
  t.mock.timers.tick(60_000);
  assert.equal(index.isCurrent('doc'), true);
  const next = page('doc', 2);
  send({ ...reply, complete: true });
  send({ ...reply, key: requests[1].key, complete: true, results: [] });
  assert.deepEqual(await next, { complete: true, content: [] });
});

test('a provider change discards pending text from the previous registration', async t => {
  const { renderer, scheduled, page } = await setup(t);
  const late = Promise.withResolvers();
  const providers = [provider(() => late.promise)];
  const stop = renderer(() => providers);
  await scheduled();
  assert.equal((await page('doc')).complete, false);
  providers[0] = provider(() => 'replacement');
  stop.announce();
  await scheduled();
  late.resolve('obsolete');
  assert.deepEqual(await page('doc'), {
    complete: true,
    content: [['content', 'replacement']],
  });
});

test('a window that stops answering keeps its previous matches and is asked again later', async t => {
  const { index, isCurrent, page, send, requests, log } =
    await controlledIndex(t);
  const old = page('old');
  send({
    docId: 'old',
    key: requests.at(-1).key,
    results: [{ blockId: 'a', provider: 'one', text: 'old match' }],
    complete: true,
  });
  assert.deepEqual((await old).content, [['content', 'old match']]);
  log.length = 0;
  const stalled = page('stalled');
  t.mock.timers.tick(2500);
  assert.deepEqual(await stalled, { complete: false, content: [] });
  // Nobody waits for it a second time.
  assert.deepEqual(await page('other'), { complete: false, content: [] });
  assert.equal(requests.length, 2);
  assert.equal(isCurrent('old'), true);
  assert.equal(index.isCurrent('stalled'), false);
  assert.deepEqual(log, []);
  send({ revision: 1 });
  assert.deepEqual(log, ['stalled', 'other']);
  const retried = page('stalled');
  send({
    docId: 'stalled',
    key: requests.at(-1).key,
    results: [{ blockId: 'a', provider: 'one', text: 'late match' }],
    complete: true,
  });
  assert.deepEqual(await retried, {
    complete: true,
    content: [['content', 'late match']],
  });
});

test('a responsive renderer still contributes when another renderer times out', async t => {
  const { page, send, requests } = await controlledIndex(t);
  send({ renderer: 'silent', revision: 1 });
  const result = page('doc');
  send({
    docId: 'doc',
    key: requests[0].key,
    results: [{ blockId: 'a', provider: 'one', text: 'still here' }],
    complete: true,
  });
  t.mock.timers.tick(2500);
  assert.deepEqual((await result).content, [['content', 'still here']]);
});

test('an unresponsive renderer leaves enrichment pending until it answers a recovery probe', async t => {
  let busy = true;
  class Channel extends BroadcastChannel {
    postMessage(data) {
      if (!busy || !data.results) {
        super.postMessage(data);
      }
    }
  }
  const { renderer, scheduled, index, page } = await setup(t, Channel);
  const recovering = provider(() => 'recovered');
  renderer(() => [recovering]);
  await scheduled();
  assert.deepEqual(await page('doc'), { complete: false, content: [] });
  assert.equal(index.isCurrent('doc'), false);
  assert.deepEqual(await page('other'), { complete: false, content: [] });
  assert.equal(index.isCurrent('other'), false);
  busy = false;
  await scheduled();
  assert.deepEqual(await page('doc'), {
    complete: true,
    content: [['content', 'recovered']],
  });
  assert.equal(index.isCurrent('doc'), true);
});

test('an unchanged note stays current when windows with the same providers come and go', async t => {
  const { index, connect, isCurrent, renderer, scheduled, page, log } =
    await setup(t);
  const window = () => {
    const item = provider(() => 'text');
    return renderer(() => [item]);
  };
  const first = window();
  await scheduled();
  await page('doc');
  log.length = 0;
  const second = window();
  await delay(50);
  second();
  first();
  await delay(50);
  window();
  await delay(50);
  assert.deepEqual(log, []);
  assert.equal(isCurrent('doc'), true);

  // The next worker trusts the stored version before any window reports, and
  // still does once one has.
  index.close();
  const next = connect();
  assert.equal(isCurrent('doc', next), true);
  await scheduled();
  assert.equal(isCurrent('doc', next), true);
});

test('a plugin that is still starting keeps its text, and one that is gone does not', async t => {
  const { isCurrent, renderer, scheduled, page, log } = await setup(t);
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  };
  const item = provider(() => 'text');
  const before = renderer(() => [item], 'workspace', { storage });
  await scheduled();
  await page('doc');
  before();
  log.length = 0;

  let starting = true;
  const providers = [];
  const window = renderer(() => providers, 'workspace', {
    storage,
    starting: id => starting && id === 'org.example.search',
  });
  await delay(50);
  assert.deepEqual(log, []);
  assert.equal(isCurrent('doc'), true);
  // An edit cannot wait for the plugin, but it is not forgotten either.
  assert.deepEqual(await page('edited', 2), { complete: false, content: [] });
  assert.equal(isCurrent('edited'), false);
  providers.push(provider(() => 'text'));
  window.announce();
  assert.deepEqual(await scheduled(), ['edited']);
  assert.deepEqual((await page('edited', 2)).content, [['content', 'text']]);

  providers.length = 0;
  starting = false;
  window.announce();
  await scheduled();
  assert.equal(isCurrent('doc'), false);
});

test('a new provider version asks again, while windows with the old one are left out', async t => {
  const { isCurrent, renderer, scheduled, page, log } = await setup(t);
  const old = provider(() => 'old', { version: 9 });
  const stop = renderer(() => [old]);
  await scheduled();
  await page('doc');
  const updated = provider(() => 'new', { version: 10 });
  renderer(() => [updated]);
  await scheduled();
  assert.equal(isCurrent('doc'), false);
  assert.deepEqual(await page('doc'), {
    complete: true,
    content: [['content', 'new']],
  });
  log.length = 0;
  stop();
  await delay(50);
  assert.deepEqual(log, []);
  assert.equal(isCurrent('doc'), true);
});

test('only blocks of the declared flavours are sent, and other notes cost nothing', async t => {
  const { index, renderer, scheduled } = await setup(t);
  const seen = [];
  const cards = provider(
    ({ signal, ...request }) => {
      assert(signal instanceof AbortSignal);
      seen.push(request);
      return 'card text';
    },
    { flavours: ['org.example:card'] }
  );
  renderer(() => [cards]);
  await scheduled();
  assert.deepEqual([...index.customFlavours()], ['org.example:card']);
  const block = (blockId, flavour) => ({
    get: key => ({ blockId, flavour })[key],
    insert() {},
  });
  const words = block('p', 'affine:paragraph');
  const { complete, version } = await index.enrich('plain', [words], 1);
  assert.equal(complete, true);
  assert.equal(index.isCurrent('plain', version), true);
  assert.deepEqual(seen, []);
  await index.enrich('cards', [words, block('c', 'org.example:card')], 1);
  assert.deepEqual(seen, [
    {
      workspace: 'workspace',
      docId: 'cards',
      blockId: 'c',
      flavour: 'org.example:card',
    },
  ]);
});

test('invalidating notes withdraws their text, even before an indexer exists', async t => {
  const { index, connect, isCurrent, renderer, scheduled, page, log } =
    await setup(t);
  let text = 'one';
  const item = provider(() => text);
  const window = renderer(() => [item]);
  await scheduled();
  await page('a');
  await page('b');
  log.length = 0;
  text = 'two';
  window.invalidate(['a']);
  await scheduled();
  assert.deepEqual(log, [['stale', 'a']]);
  assert.equal(isCurrent('a'), false);
  assert.equal(isCurrent('b'), true);
  assert.deepEqual((await page('a')).content, [['content', 'two']]);
  assert.equal(isCurrent('a'), true);

  index.close();
  window.invalidate(['b']);
  await delay(50);
  log.length = 0;
  const next = connect();
  while (!log.some(entry => entry?.[0] === 'stale')) await scheduled();
  assert.deepEqual(log.at(-1), ['stale', 'b']);
  assert.equal(isCurrent('b', next), false);
  // It was confirmed, so another indexer does not hear of it again.
  await delay(50);
  next.close();
  log.length = 0;
  connect();
  await scheduled();
  await delay(50);
  assert.deepEqual(log, [undefined]);
});

test('a superseded request aborts its signal and frees its place', async t => {
  const { index, renderer, scheduled, page } = await setup(t);
  const signals = [];
  const stuck = provider(({ signal }) => {
    signals.push(signal);
    return new Promise(() => {});
  });
  renderer(() => [stuck]);
  await scheduled();
  await page('doc');
  assert.equal(signals[0].aborted, false);
  await page('doc', 2);
  assert.equal(signals.length, 2);
  assert.deepEqual(
    signals.map(signal => signal.aborted),
    [true, false]
  );
  index.forget('doc');
  await delay(50);
  assert.equal(signals[1].aborted, true);
});

test('one plugin gets four calls at a time and others are not held up', async t => {
  const { index, renderer, scheduled } = await setup(t);
  let running = 0;
  let most = 0;
  const slow = provider(async () => {
    most = Math.max(most, ++running);
    await delay(5);
    running--;
    return 'slow';
  });
  const other = provider(() => 'other', {
    owner: { manifest: { id: 'org.example.other' } },
  });
  renderer(() => [slow, other]);
  await scheduled();
  const texts = [];
  const blocks = Array.from({ length: 30 }, (_, i) => ({
    get: key => ({ blockId: `b${i}`, flavour: 'affine:image' })[key],
    insert: (_, text) => texts.push(text),
  }));
  const { complete } = await index.enrich('doc', blocks, 1);
  assert.equal(most, 4);
  assert.equal(texts.filter(text => text === 'other').length, 30);
  assert.equal(complete, texts.length === 60);
});

test('failures and cut text are reported, and a failed note is asked for at the next start', async t => {
  const { index, isCurrent, renderer, scheduled, page } = await setup(t);
  const problems = [];
  const report = (problem, detail) => problems.push([problem, detail]);
  const failure = new Error('no text');
  const failing = provider(() => Promise.reject(failure), { report });
  const long = provider(() => 'x'.repeat(100_001), { id: 'long', report });
  renderer(() => [failing, long]);
  await scheduled();
  const { complete, content } = await page('doc');
  assert.equal(complete, false);
  assert.equal(content[0][1].length, 100_000);
  assert.deepEqual(problems.map(([problem]) => problem).sort(), [
    'failed',
    'truncated',
  ]);
  assert(problems.some(([, detail]) => detail === failure));
  // Not again and again in this session.
  assert.equal(isCurrent('doc'), true);
  index.forget('doc');
  assert.equal(isCurrent('doc'), false);
});

test('a slow provider without text needs no second read, only the final version', async t => {
  const { index, isCurrent, renderer, scheduled, page } = await setup(t);
  const late = Promise.withResolvers();
  const slow = provider(() => late.promise);
  renderer(() => [slow]);
  await scheduled();
  assert.equal((await page('doc')).complete, false);
  const next = scheduled();
  late.resolve('');
  assert.deepEqual(await next, ['doc']);
  assert.equal(isCurrent('doc'), true);
  const version = index.settled('doc', 1);
  assert(version > 0);
  index.forget('doc');
  assert.equal(index.isCurrent('doc', version), true);
});

test('a window that crashed stops counting, and one that was frozen counts again', async t => {
  const { isCurrent, page, send, requests, log } = await controlledIndex(t);
  const old = page('old');
  const answer = (docId, text, renderer = 'r') =>
    send({
      renderer,
      docId,
      key: requests.at(-1).key,
      results: [{ blockId: 'a', provider: 'one', text }],
      complete: true,
    });
  answer('old', 'old match');
  await old;
  log.length = 0;
  // The user disables the plugin in the only window that is left.
  send({ renderer: 'live', revision: 1, providers: [] });
  t.mock.timers.tick(29_000);
  assert.equal(isCurrent('old'), true);
  t.mock.timers.tick(1000);
  assert.deepEqual(log, [undefined]);
  assert.equal(isCurrent('old'), false);
  assert.deepEqual(await page('old'), { complete: true, content: [] });

  send({ revision: 1 });
  assert.equal(isCurrent('old'), false);
  // Windows that answer stay, however often others come and go.
  for (let revision = 2; revision < 5; revision++) {
    send({ renderer: 'live', revision, providers: [] });
    t.mock.timers.tick(20_000);
    send({ revision: 1 });
    send({ renderer: 'live', revision, providers: [] });
    t.mock.timers.tick(20_000);
  }
  const again = page('old');
  answer('old', 'back');
  assert.deepEqual((await again).content, [['content', 'back']]);
});

test('a crashed window with a newer provider does not keep the others from being asked', async t => {
  const { page, send, requests } = await controlledIndex(t);
  const version = value => [
    { key: 'one', plugin: 'one', version: value, live: 1 },
  ];
  send({ revision: 2, providers: version(2) });
  send({ renderer: 'live', revision: 1, providers: version(1) });
  const stalled = page('doc');
  assert.deepEqual(requests[0].versions, { one: 2 });
  t.mock.timers.tick(2500);
  assert.equal((await stalled).complete, false);
  t.mock.timers.tick(30_000);
  const next = page('doc');
  assert.deepEqual(requests[1].versions, { one: 1 });
  send({
    renderer: 'live',
    docId: 'doc',
    key: requests[1].key,
    results: [{ blockId: 'a', provider: 'one', text: 'rolled back' }],
    complete: true,
  });
  assert.deepEqual(await next, {
    complete: true,
    content: [['content', 'rolled back']],
  });
});

test('withdrawn text is confirmed only once the index has forgotten it', async t => {
  const { listen, createPluginIndex } = await loadModule('../src/search.ts', {
    BroadcastChannel,
    indexedDB: {},
  });
  const window = listen(
    () => 'workspace',
    () => [provider(() => 'text')]
  );
  t.after(window);
  const calls = [];
  const connect = forgotten => {
    const index = createPluginIndex('workspace', (id, stale) => {
      if (stale) {
        calls.push(id);
        return forgotten;
      }
    });
    t.after(() => index.close());
    return index;
  };
  const first = connect(new Promise(() => {}));
  await delay(50);
  window.invalidate();
  await delay(50);
  // Reporting again does not start it twice.
  window.announce();
  assert.deepEqual(calls, [undefined]);
  first.close();

  const second = connect(Promise.resolve());
  await delay(50);
  assert.deepEqual(calls, [undefined, undefined]);
  second.close();
  connect(Promise.resolve());
  await delay(50);
  assert.equal(calls.length, 2);
});
