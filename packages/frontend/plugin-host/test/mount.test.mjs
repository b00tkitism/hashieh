import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

const { MountPoint } = await loadModule('../src/mount.ts');
const { Lifetime } = await loadModule('../src/lifetime.ts');

// A place that records what the host does. The mounts below add to it.
function place(options) {
  const calls = [];
  let opened = 0;
  const point = new MountPoint({
    name: 'View',
    open: () => ({ id: ++opened }),
    close: error => calls.push(error ? `close: ${error.message}` : 'close'),
    ...options,
  });
  return { calls, point };
}
const view = (calls, name, update) => el => {
  calls.push(`mount ${name} in ${el.id}`);
  return { update, dispose: () => calls.push(`dispose ${name}`) };
};
const quiet = t => t.mock.method(console, 'error', () => {});

test('props reach the same view as separate copies, only when they differ', () => {
  const { calls, point } = place();
  const lifetime = new Lifetime();
  const seen = [];
  const mount = (el, props) => {
    seen.push(props);
    return {
      ...view(calls, 'a')(el),
      update: next => void seen.push(next),
    };
  };
  const props = { nested: { count: 1 } };
  point.show({ lifetime, mount, props });
  point.show({ lifetime, mount, props: structuredClone(props) });
  assert.equal(seen.length, 1);
  // The host's values stay out of reach.
  seen[0].nested.count = 100;
  assert.deepEqual(props, { nested: { count: 1 } });
  point.show({ lifetime, mount, props: { nested: { count: 2 } } });
  assert.deepEqual(seen[1], { nested: { count: 2 } });
  point.dispose();
  point.dispose();
  assert.deepEqual(
    calls.filter(call => call !== 'close'),
    ['mount a in 1', 'dispose a']
  );
  assert.equal(lifetime.subscriptions.length, 0);
  // The place can be used again, as when a block moves.
  point.show({ lifetime, mount, props });
  assert.equal(calls.at(-1), 'mount a in 2');
});

test('host objects reach a view as they are and count as a change', () => {
  const { point } = place();
  const lifetime = new Lifetime();
  const seen = [];
  const mount = (_, props) => {
    seen.push(props);
    return { update: next => void seen.push(next), dispose() {} };
  };
  const first = new AbortController().signal;
  const second = new AbortController().signal;
  const show = signal =>
    point.show({ lifetime, mount, props: { row: 1 }, live: { signal } });
  show(first);
  show(first);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal, first);
  show(second);
  assert.equal(seen[1].signal, second);
  assert.equal(seen[1].row, 1);
});

test('another mount or plugin run starts over instead of updating', () => {
  const { calls, point } = place();
  const lifetime = new Lifetime();
  const update = () => assert.fail('Not the same view');
  const a = view(calls, 'a', update);
  const b = view(calls, 'b', update);
  point.show({ lifetime, mount: a, props: {} });
  point.show({ lifetime, mount: b, props: {} });
  point.show({ lifetime: new Lifetime(), mount: b, props: { count: 1 } });
  assert.deepEqual(
    calls.filter(call => call !== 'close'),
    ['mount a in 1', 'dispose a', 'mount b in 2', 'dispose b', 'mount b in 3']
  );
});

test('a view that cannot update is disposed once and mounted again', t => {
  const logged = quiet(t);
  for (const [update, errors] of [
    [undefined, 0],
    [() => false, 0],
    [() => assert.fail('Broken'), 1],
    [async () => {}, 1],
    [async () => assert.fail('Late'), 1],
  ]) {
    const { calls, point } = place();
    const lifetime = new Lifetime();
    const mount = view(calls, 'a', update);
    logged.mock.resetCalls();
    point.show({ lifetime, mount, props: { count: 1 } });
    point.show({ lifetime, mount, props: { count: 2 } });
    assert.deepEqual(
      calls.filter(call => call !== 'close'),
      ['mount a in 1', 'dispose a', 'mount a in 2']
    );
    assert.equal(logged.mock.callCount(), errors);
  }
});

test('a failed mount closes its place and is tried again with new props', () => {
  const { calls, point } = place();
  const lifetime = new Lifetime();
  const mount = (el, { count }) => {
    if (count === 1) {
      throw new Error('Broken');
    }
    return count === 2 ? undefined : view(calls, 'a')(el);
  };
  for (const count of [1, 1, 2, 3]) {
    point.show({ lifetime, mount, props: { count } });
  }
  assert.deepEqual(calls, [
    'close',
    'close: Broken',
    'close',
    'close: View must return a disposable',
    'close',
    'mount a in 3',
  ]);
  const slot = place({ lenient: true });
  slot.point.show({ lifetime, mount: () => {}, props: {} });
  slot.point.dispose();
  assert.deepEqual(slot.calls, ['close', 'close']);
});

test('disabling the plugin disposes its views once and at once', () => {
  const { calls, point } = place();
  const lifetime = new Lifetime();
  const mount = view(calls, 'a', () => assert.fail('Disabled'));
  point.show({ lifetime, mount, props: { count: 1 } });
  lifetime.dispose();
  const after = ['close', 'mount a in 1', 'dispose a', 'close'];
  assert.deepEqual(calls, after);
  point.show({ lifetime, mount, props: { count: 2 } });
  point.dispose();
  assert.deepEqual(
    calls.filter(call => call !== 'close'),
    ['mount a in 1', 'dispose a']
  );
});

test('a view can disable its plugin or change its place while it is called', () => {
  for (const when of ['mount', 'update']) {
    const { calls, point } = place();
    const lifetime = new Lifetime();
    const mount = (el, { stop }) => {
      if (stop) {
        lifetime.dispose();
      }
      return view(calls, 'a', next => {
        if (next.stop) {
          lifetime.dispose();
        }
        return false;
      })(el);
    };
    if (when === 'update') {
      point.show({ lifetime, mount, props: {} });
    }
    point.show({ lifetime, mount, props: { stop: true } });
    assert.deepEqual(
      calls.filter(call => call !== 'close'),
      ['mount a in 1', 'dispose a']
    );
    assert.equal(calls.at(-1), 'close');
  }
  const { calls, point } = place();
  const lifetime = new Lifetime();
  const inner = view(calls, 'inner');
  const outer = el => {
    point.show({ lifetime, mount: inner, props: {} });
    return view(calls, 'outer')(el);
  };
  point.show({ lifetime, mount: outer, props: {} });
  assert.deepEqual(
    calls.filter(call => call !== 'close'),
    ['mount inner in 2', 'mount outer in 1', 'dispose outer']
  );
  // The nested view is the one that stays.
  point.dispose();
  assert.deepEqual(calls.slice(-2), ['dispose inner', 'close']);
});
