import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BroadcastChannel } from 'node:worker_threads';

import { loadModule } from './load-module.mjs';

test('one indexing channel routes concurrent pages and isolates slow and failed providers', async t => {
  const channels = [];
  class Channel extends BroadcastChannel {
    delay = 0;
    timers = new Set();

    close() {
      for (const timer of this.timers) {
        clearTimeout(timer);
      }
      super.close();
    }

    postMessage(data) {
      if (this.delay && data.results) {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          super.postMessage(data);
        }, this.delay);
        this.timers.add(timer);
      } else {
        super.postMessage(data);
      }
    }

    constructor(name) {
      super(name);
      channels.push(this);
    }
  }
  t.after(() => channels.forEach(c => c.close()));
  const { listen, addPluginContent } = await loadModule('../src/search.ts', {
    BroadcastChannel: Channel,
    indexedDB: {},
  });
  const ws = 'workspace';
  const page = async id => {
    const content = [];
    await addPluginContent(ws, id, [
      {
        get: key => (key === 'blockId' ? ['a'] : ['photo']),
        insert: (field, text) => content.push([field, text]),
      },
    ]);
    return content;
  };
  let providers = [];
  const stop = listen(
    () => ws,
    () => providers
  );
  const foreign = listen(
    () => 'other',
    () => [() => 'unrelated']
  );
  await page('no-plugins');
  providers = [
    ({ docId, blockId, blobId }) => [docId, blockId, blobId].join(':'),
  ];
  stop.announce();
  await new Promise(resolve =>
    channels[2].addEventListener('message', event => {
      if (event.data.available === ws) {
        resolve();
      }
    })
  );
  const results = await Promise.all(
    Array.from({ length: 100 }, (_, i) => page(String(i)))
  );
  for (const [i, result] of results.entries()) {
    assert.deepEqual(result, [['content', `${i}:a:photo`]]);
  }
  assert.equal(channels.length, 3);
  // The renderer may be busy mounting a viewer when the worker indexes
  // its new attachment. A missed reply leaves that block unsearchable.
  const empty = listen(
    () => ws,
    () => []
  );
  channels[0].delay = 600;
  assert.deepEqual(await page('busy'), [['content', 'busy:a:photo']]);
  channels[0].delay = 0;
  empty();
  providers.push(
    () => Promise.reject(new Error('failed')),
    () => new Promise(() => {})
  );
  assert.deepEqual(await page('partial'), [['content', 'partial:a:photo']]);
  stop();
  foreign();
});
