// The clock must load before lib0.
// oxlint-disable-next-line simple-import-sort/imports
import { pass } from './clock.mjs';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness';

import { createHost, fixture, id } from './host-fixture.mjs';
import { loadModule, Y } from './load-module.mjs';

const slot = `${id}:`;
const tick = async () => {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
};

/** A network that carries awareness between real clients, as the server does. */
function network(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const online = new Set();
  const connect = awareness => {
    const send = clients => {
      const update = encodeAwarenessUpdate(awareness, clients);
      for (const other of online) {
        if (other !== awareness) {
          applyAwarenessUpdate(other, update, 'network');
        }
      }
    };
    const changed = ({ added, updated, removed }, origin) => {
      if (origin !== 'network' && online.has(awareness)) {
        sent.push(awareness.getLocalState());
        send([...added, ...updated, ...removed]);
      }
    };
    const sent = [];
    awareness.on('change', changed);
    t.after(() => awareness.destroy());
    const go = () => {
      online.add(awareness);
      send([awareness.clientID]);
      for (const other of online) {
        if (other !== awareness) {
          const update = encodeAwarenessUpdate(other, [other.clientID]);
          applyAwarenessUpdate(awareness, update, 'network');
        }
      }
    };
    go();
    return { sent, connect: go, disconnect: () => online.delete(awareness) };
  };

  let count = 0;
  async function open(user, { writable = true, capabilities } = {}) {
    const notes = new Map();
    for (const name of ['note', 'other']) {
      const spaceDoc = new Y.Doc();
      for (const key of ['a', 'b']) {
        spaceDoc
          .getMap('blocks')
          .set(key, new Y.Map([['sys:flavour', 'affine:paragraph']]));
      }
      const awareness = new Awareness(spaceDoc);
      awareness.setLocalStateField('user', user);
      notes.set(name, {
        loaded: true,
        spaceDoc,
        store: { spaceDoc, awarenessStore: { awareness }, readonly: !writable },
      });
    }
    const ws = {
      id: 'notes',
      rootYDoc: new Y.Doc(),
      docCollection: {
        docs: notes,
        slots: { docListUpdated: { subscribe: () => ({ unsubscribe() {} }) } },
      },
      engine: { doc: { waitForDocLoaded: async () => {} } },
    };
    const host = createHost();
    const shown = [notes.get('note').store, notes.get('other').store];
    host.binding.editors = doc => shown.filter(s => s.spaceDoc === doc);
    host.binding.editor = doc => {
      const [store] = host.binding.editors(doc);
      const active = notes.get(host.binding.activeDocId)?.spaceDoc;
      return store && active === doc ? { store } : undefined;
    };
    let access = writable ? 'allowed' : 'denied';
    let read = 'allowed';
    host.binding.access = {
      known: () => ({ read, write: access }),
      refresh() {},
      watch: () => () => {},
    };
    host.binding.docPermission = async () => () => access === 'allowed';
    await host.load([
      fixture(
        id,
        { capabilities: capabilities ?? ['workspace.write'] },
        { activate: ctx => ctx }
      ),
    ]);
    await host.start();
    host.binding.set(ws, 'note', !writable);
    const ctx = await host.activate(id);
    t.after(() => host.binding.set());
    const { awareness } = notes.get('note').store.awarenessStore;
    const get = async name =>
      ctx.docs.get(ctx.workspaces.current, name ?? 'note');
    return {
      host,
      ws,
      ctx,
      shown,
      notes,
      awareness,
      doc: await get(),
      other: await get('other'),
      id: String(awareness.clientID),
      link: connect(awareness),
      number: ++count,
      setAccess(next) {
        access = next;
        host.binding.accessChanged.emit();
      },
      setRead(next) {
        read = next;
        host.binding.accessChanged.emit();
      },
    };
  }
  /** Time passes for everyone, in steps that no timer misses. */
  const wait = seconds => {
    for (let i = 0; i < seconds; i++) {
      pass(1000);
      t.mock.timers.tick(1000);
    }
  };
  return { open, wait };
}
const alice = { id: 'u1', name: 'Alice', avatar: 'https://a.test/1.png' };
const bob = { id: 'u2', name: 'Bob' };

test('idle collaborators stay present, and one who vanished is listed until forgotten', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const events = [];
  const session = a.doc.presence.join('a', event => events.push(event));
  const other = b.doc.presence.join('a', () => {});
  await tick();
  wait(120);
  const { length } = events;
  assert.deepEqual(
    events.at(-1).peers.map(peer => peer.name),
    ['Bob']
  );
  assert.deepEqual(events.at(-1).disconnected, []);
  b.link.disconnect();
  const before = Date.now();
  wait(45);
  const [lost] = events.at(-1).disconnected;
  assert.equal(events.length, length + 1);
  assert.deepEqual(events.at(-1).peers, []);
  assert.equal(lost.id, b.id);
  assert.equal(lost.userId, 'u2');
  assert.equal(lost.name, 'Bob');
  assert(lost.since >= before + 20_000 && lost.since <= Date.now());
  // The same page comes back by itself.
  b.link.connect();
  assert.equal(events.at(-1).peers.length, 1);
  assert.deepEqual(events.at(-1).disconnected, []);
  b.link.disconnect();
  wait(45);
  assert.equal(events.at(-1).disconnected.length, 1);
  session.forget(b.id);
  await tick();
  assert.deepEqual(events.at(-1), { peers: [], disconnected: [] });
  assert.equal(other.active, true);
});

test('a tab that reloads replaces its old self, and leaving is no disconnection', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const events = [];
  a.doc.presence.join('a', event => events.push(event));
  b.doc.presence.join('a', () => {});
  await tick();
  // The page is gone without a word. A new one of the same tab joins.
  b.link.disconnect();
  const again = await open(bob);
  const session = again.doc.presence.join('a', () => {});
  await tick();
  assert.equal(events.at(-1).peers.length, 2);
  wait(45);
  assert.deepEqual(
    events.at(-1).peers.map(peer => peer.id),
    [again.id]
  );
  assert.deepEqual(events.at(-1).disconnected, []);
  session.dispose();
  assert.deepEqual(events.at(-1), { peers: [], disconnected: [] });
  // Someone who comes back after the timeout clears it too.
  const third = await open(bob);
  third.doc.presence.join('a', () => {});
  third.link.disconnect();
  wait(45);
  assert.equal(events.at(-1).disconnected.length, 1);
  const fourth = await open(bob);
  fourth.doc.presence.join('a', () => {}).dispose();
  assert.deepEqual(events.at(-1), { peers: [], disconnected: [] });
});

test('a tab that reloads and then leaves is not listed for its old self', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const events = [];
  a.doc.presence.join('a', event => events.push(event));
  b.doc.presence.join('a', () => {});
  await tick();
  b.link.disconnect();
  const again = await open(bob);
  const session = again.doc.presence.join('a', () => {});
  await tick();
  wait(5);
  // The old page has not timed out yet.
  session.dispose();
  wait(60);
  assert.deepEqual(events.at(-1), { peers: [], disconnected: [] });
});

test('a page that shows life after its tab left is still listed when it vanishes', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  // The browser can bring back a page while the leave of the next is underway.
  const b = await open(bob);
  const next = await open(bob);
  const events = [];
  a.doc.presence.join('a', event => events.push(event));
  b.doc.presence.join('a', () => {});
  next.doc.presence.join('a', () => {}).dispose();
  wait(60);
  assert.equal(events.at(-1).peers[0].id, b.id);
  b.link.disconnect();
  wait(45);
  assert.deepEqual(
    events.at(-1).disconnected.map(lost => lost.id),
    [b.id]
  );
});

/** Load the host as a page of a browser tab does, and join a block. */
async function page(
  t,
  saved,
  { type = 'navigate', discarded = false, globals = {} } = {}
) {
  const window = new EventTarget();
  const { presence } = await loadModule('../src/presence.ts', {
    ...globals,
    window,
    document: Object.assign(new EventTarget(), {
      hidden: false,
      wasDiscarded: discarded,
    }),
    performance: { getEntriesByType: () => [{ type }] },
    sessionStorage: {
      getItem: key => saved.get(key) ?? null,
      setItem: (key, value) => saved.set(key, String(value)),
      removeItem: key => saved.delete(key),
    },
  });
  return {
    window,
    tab: () => {
      const awareness = new Awareness(new Y.Doc());
      t.after(() => awareness.destroy());
      const session = presence(id, {
        open: () => awareness,
        follow: (_block, _awareness, _role, ended) => ({
          check() {},
          end: ended,
        }),
      }).join('a', () => {});
      const { __affineTab } = awareness.getLocalState()[id];
      session.dispose();
      return __affineTab;
    },
  };
}

test('a tab keeps its ID, and tabs opened from it get their own', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const saved = new Map();
  const first = await page(t, saved);
  const tab = first.tab();
  // The browser copies the storage into a tab that this page opens.
  const copied = new Map(saved);
  const opened = (await page(t, copied)).tab();
  assert.notEqual(opened, tab);
  const duplicate = await page(t, new Map(saved), { type: 'back_forward' });
  assert.notEqual(duplicate.tab(), tab);
  // It crashed, or the browser unloaded it in the background.
  const crashed = await page(t, new Map(saved), { type: 'reload' });
  assert.equal(crashed.tab(), tab);
  const discarded = await page(t, new Map(saved), { discarded: true });
  assert.equal(discarded.tab(), tab);
  // It closed in the usual way, for a reload or another address.
  first.window.dispatchEvent(new Event('pagehide'));
  const next = await page(t, new Map(saved));
  assert.equal(next.tab(), tab);
  // Unless the browser brings it back.
  first.window.dispatchEvent(new Event('pageshow'));
  assert.notEqual((await page(t, new Map(saved))).tab(), tab);

  // A tab has its own ID before its first plugin joins.
  const unused = new Map(copied);
  await page(t, unused);
  const later = await page(t, unused, { type: 'reload' });
  assert.notEqual(later.tab(), opened);
});

test('a page on a plain HTTP address loads and can join', async t => {
  // Browsers have no randomUUID there.
  const crypto = {
    getRandomValues: array => globalThis.crypto.getRandomValues(array),
  };
  const first = await page(t, new Map(), { globals: { crypto } });
  const second = await page(t, new Map(), { globals: { crypto } });
  assert.ok(first.tab());
  assert.notEqual(first.tab(), second.tab());
});

test('people who only read can watch without publishing', async t => {
  const { open } = network(t);
  const a = await open(alice);
  const reader = await open(bob, { writable: false, capabilities: [] });
  const events = [];
  const watch = reader.doc.presence.watch('a', event => events.push(event));
  assert.equal(events.length, 0, 'The caller has its handle first');
  await tick();
  assert.deepEqual(events, [{ peers: [], disconnected: [] }]);
  const session = a.doc.presence.join('a', () => {});
  assert.deepEqual(events.at(-1).peers, [
    {
      id: a.id,
      name: 'Alice',
      userId: 'u1',
      avatarUrl: 'https://a.test/1.png',
      color: events.at(-1).peers[0].color,
      role: 'editor',
      self: false,
      data: {},
    },
  ]);
  assert.match(events.at(-1).peers[0].color, /^var\(--affine-multi-players-/);
  session.update({ cursor: { x: 1 } });
  assert.deepEqual(events.at(-1).peers[0].data, { cursor: { x: 1 } });
  session.dispose();
  assert.deepEqual(events.at(-1), { peers: [], disconnected: [] });
  assert.equal(events.length, 4);
  assert.deepEqual(Object.keys(reader.awareness.getLocalState()), ['user']);
  assert.equal(watch.signal.aborted, false);
  assert.throws(() => reader.doc.presence.join('a', assert.fail), {
    code: 'read_only',
  });
  assert.throws(
    () => reader.doc.presence.join('a', assert.fail, { role: 'viewer' }),
    { code: 'missing_capability' }
  );
  reader.setRead('denied');
  assert.equal(watch.signal.reason, 'permission');
  a.doc.presence.join('a', () => {});
  assert.equal(events.length, 4);
  assert.throws(() => a.doc.presence.watch('missing', assert.fail), {
    code: 'not_found',
  });
});

test('viewers can show that they are there, also after losing write access', async t => {
  const { open } = network(t);
  const a = await open(alice);
  const b = await open(alice);
  const events = [];
  a.doc.presence.watch('a', event => events.push(event));
  const editor = b.doc.presence.join('a', () => {});
  assert.equal(events.at(-1).peers[0].role, 'editor');
  assert.equal(events.at(-1).peers[0].self, true, 'The same account');
  b.setAccess('denied');
  assert.equal(editor.signal.reason, 'permission');
  assert.deepEqual(events.at(-1).peers, []);
  assert.throws(() => b.doc.presence.join('a', () => {}), {
    code: 'read_only',
  });
  const viewer = b.doc.presence.join('a', () => {}, { role: 'viewer' });
  viewer.update({ following: true });
  assert.equal(events.at(-1).peers[0].role, 'viewer');
  assert.deepEqual(events.at(-1).peers[0].data, { following: true });
  b.ws.openOptions = { isSharedMode: true };
  b.host.binding.accessChanged.emit();
  assert.equal(viewer.signal.reason, 'permission');
  assert.throws(() => b.doc.presence.join('a', () => {}, { role: 'admin' }), {
    code: 'invalid',
  });
});

test('a session tells once why it ended', async t => {
  const { open } = network(t);
  const a = await open(alice);
  const reasons = [];
  const join = (block = 'a', doc = a.doc) => {
    const session = doc.presence.join(block, () => {});
    session.signal.addEventListener('abort', () =>
      reasons.push(session.signal.reason)
    );
    return session;
  };
  const expect = reason => {
    assert.deepEqual(reasons.splice(0), [reason]);
  };
  const first = join();
  const second = join();
  expect('replaced');
  assert.equal(first.active, false);
  assert.throws(() => first.update({}), { code: 'closed' });
  first.dispose();
  assert.equal(second.active, true);
  second.dispose();
  second.dispose();
  expect('disposed');
  assert.equal(a.awareness.getLocalState()[id], null);
  join();
  a.setAccess('denied');
  a.setAccess('allowed');
  expect('permission');
  join('b');
  a.doc.transact(() => {});
  a.notes.get('note').spaceDoc.getMap('blocks').delete('b');
  expect('removed');
  join();
  const [store] = a.shown.splice(0, 1);
  a.host.binding.viewChanged.emit();
  expect('navigated');
  a.shown.unshift(store);
  join();
  a.host.binding.set();
  expect('navigated');
  const b = await open(bob);
  const last = b.doc.presence.join('a', () => {});
  await b.host.setEnabled?.(id, false);
  if (!last.signal.aborted) {
    b.host.entries.get(id).lifetime.dispose();
  }
  assert.equal(last.signal.reason, 'disposed');
});

test('panes keep their sessions while the focus moves, one for each block', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const left = a.doc.presence.join('a', () => {});
  const right = a.other.presence.join('a', () => {});
  for (const name of ['other', 'note', 'other']) {
    a.host.binding.set(a.ws, name);
    a.host.binding.viewChanged.emit();
    assert(left.active && right.active);
  }
  a.shown.splice(0, 1);
  a.host.binding.viewChanged.emit();
  assert.equal(left.active, false);
  assert.equal(right.active, true);
  // Two blocks of one note, seen by a current and by an older client.
  const seen = { a: [], b: [] };
  for (const block of ['a', 'b']) {
    a.host.binding.set(a.ws, 'note');
    b.doc.presence.watch(block, event =>
      seen[block].push([event.peers.length, event.disconnected.length])
    );
  }
  a.shown.push(a.notes.get('note').store);
  const one = a.doc.presence.join('a', () => {});
  const two = a.doc.presence.join('b', () => {});
  await tick();
  const legacy = () => b.awareness.getStates().get(a.awareness.clientID)[id];
  assert(one.active && two.active);
  assert.deepEqual(
    [seen.a.at(-1), seen.b.at(-1)],
    [
      [1, 0],
      [1, 0],
    ]
  );
  assert.equal(legacy().blockId, 'b');
  one.update({ x: 1 });
  two.update({ x: 2 });
  assert.equal(b.doc.presence.peers('a')[0].data.x, 1);
  assert.equal(b.doc.presence.peers('b')[0].data.x, 2);
  wait(60);
  two.dispose();
  assert.deepEqual(
    [seen.a.at(-1), seen.b.at(-1)],
    [
      [1, 0],
      [0, 0],
    ]
  );
  assert.equal(legacy().blockId, 'a');
  assert.equal(one.active, true);
  assert(seen.a.every(([, lost]) => !lost));
  one.dispose();
  assert.equal(legacy(), null);
  assert.equal(
    b.awareness.getStates().get(a.awareness.clientID)[slot + 'a'],
    null
  );
});

test('only what this plugin can see calls its listener', async t => {
  const { open, wait } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  let calls = 0;
  a.doc.presence.watch('a', () => calls++);
  await tick();
  const expect = (count, what) => {
    assert.equal(calls, count, what);
    calls = 0;
  };
  expect(1, 'the first list');
  const session = b.doc.presence.join('a', () => {});
  expect(1, 'a join');
  b.awareness.setLocalStateField('selectionV2', { text: 1 });
  b.awareness.setLocalStateField('org.example.other', { blockId: 'a' });
  wait(60);
  expect(0, 'other fields and renewals');
  session.update({ cursor: 1 });
  expect(1, 'a cursor');
  b.awareness.setLocalStateField('user', { ...bob, name: 'Bobby' });
  expect(1, 'a name');
  session.dispose();
  expect(1, 'a leave');
});

test('many updates send two messages and end with the last value', async t => {
  const { open } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const session = b.doc.presence.join('a', () => {});
  b.link.sent.length = 0;
  for (let cursor = 0; cursor < 100; cursor++) {
    session.update({ cursor });
  }
  assert.equal(b.link.sent.length, 1);
  t.mock.timers.tick(40);
  assert.equal(b.link.sent.length, 2);
  assert.equal(a.doc.presence.peers('a')[0].data.cursor, 99);
  t.mock.timers.tick(40);
  assert.equal(b.link.sent.length, 2);
  assert.throws(() => session.update({ text: 'x'.repeat(8192) }), {
    code: 'limit',
  });
  assert.equal(session.active, true);
});

test('what others claim is cut down to its documented form', async t => {
  const { open } = network(t);
  const a = await open(alice);
  const b = await open(bob);
  const events = [];
  a.doc.presence.watch('a', event => events.push(event));
  const claim = (user, message, color) => {
    b.awareness.setLocalStateField('color', color);
    b.awareness.setLocalStateField('user', user);
    b.awareness.setLocalStateField(id, message);
    return events.at(-1).peers[0];
  };
  const peer = claim(
    { id: 7, name: ' ', avatar: 'javascript:alert(1)' },
    { blockId: 'a', session: 's', __affinePulse: 1, big: 'x'.repeat(9000) },
    'url(https://track.test)'
  );
  assert.equal(peer.name, `Editor ${b.id}`);
  assert.equal('userId' in peer || 'avatarUrl' in peer, false);
  assert.match(peer.color, /^var\(--affine-multi-players-[a-z]+\)$/);
  assert.deepEqual(peer.data, {});
  const next = claim(
    { name: 'x'.repeat(500) },
    { blockId: 'a', session: 's', note: 'fine' },
    'var(--affine-multi-players-red)'
  );
  assert.equal(next.name.length, 100);
  assert.equal(next.color, 'var(--affine-multi-players-red)');
  assert.deepEqual(next.data, { note: 'fine' });
  // An older client has the same fields without the newer ones.
  assert.equal(next.role, 'editor');
});
