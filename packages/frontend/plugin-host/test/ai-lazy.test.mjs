import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { loadModule } from './load-module.mjs';

test('the AI adapter loads on first use, and listeners wait for it', async () => {
  const listeners = new Set();
  let failing = true;
  const adapter = {
    availability: async (...values) => values,
    async *chat(input) {
      yield input;
    },
    quota: async () => 'quota',
    search: async (...values) => values,
    problem: () => 'offline',
    watch(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const { lazyAI } = await loadModule(
    '../src/ai-lazy.ts',
    {},
    {
      get './ai-adapter'() {
        if (failing) throw new Error('Offline');
        return { affineAI: () => adapter };
      },
    },
    { supported: { 'dynamic-import': false } }
  );
  const ai = lazyAI(() => {});
  let changes = 0;
  const stop = ai.watch(() => changes++);
  const stopEarly = ai.watch(() => assert.fail('Stopped before the start'));
  stopEarly();
  await delay(5);
  assert.equal(ai.problem(), undefined);
  assert.equal(listeners.size, 0);
  // The next request loads it, and the listener starts then.
  failing = false;
  assert.deepEqual(await ai.availability('scope', 'signal', true), [
    'scope',
    'signal',
    true,
  ]);
  assert.equal(listeners.size, 1);
  assert.equal(ai.problem(), 'offline');
  for (const listener of listeners) listener();
  assert.equal(changes, 1);
  stop();
  assert.equal(listeners.size, 0);
  ai.watch(() => {})();
  assert.equal(listeners.size, 0);
  assert.equal(await ai.quota(), 'quota');
  assert.deepEqual(await ai.search('plan', 3), [
    'plan',
    3,
    undefined,
    undefined,
  ]);
  assert.deepEqual((await ai.chat('input').next()).value, 'input');
});
