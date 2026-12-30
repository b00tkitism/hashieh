import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { collaboration } from './collaboration-fixture.mjs';
import { app } from './documents-fixture.mjs';
import { id as plugin } from './host-fixture.mjs';
import { Y } from './load-module.mjs';

const grant = 'editor.suggest',
  read = 'notes.read',
  write = 'workspace.write';
const perms = [grant, read, write];
const text = { kind: 'text', text: 'پیشنهاد <test>' };
const web = { kind: 'url', url: 'https://example.test/guide' };
const note = docId => ({ kind: 'note', docId });
async function waitFor(fn) {
  const end = Date.now() + 5000;
  while (!fn()) {
    assert(Date.now() < end, 'timed out waiting for menu state');
    await delay(10);
  }
}
async function setup(t, cloud = false, capabilities = perms) {
  const space = await collaboration(t, {
    personal: true,
    cloud,
    hostClass: app.Host,
    manifest: { capabilities },
  });
  const { ctx, ws, workspace, server, host } = space;
  const requests = [];
  const register = (spec = {}) =>
    ctx.editor.registerSuggestionGroup({
      id: 'terms',
      label: 'واژه‌ها',
      picker: 'mention',
      provide(query, request) {
        requests.push({ query, request });
        return [text];
      },
      ...spec,
    });
  const docId = capabilities.includes(write)
    ? await ctx.docs.create(ws, { title: 'Source' })
    : 'none';
  const visible = new Set([docId]);
  server.catalog = ({ only }, audience) => ({
    ...audience,
    ids: only.filter(id => visible.has(id)).toSorted(),
    hasMore: false,
  });
  host.binding.set(workspace, docId);
  const target = {
    workspace: ws.id,
    docId,
    surface: 'inline',
    live: () => true,
  };
  const source = host.input.suggestions;
  const open = (query = 'واژه', surface = 'inline') => {
    const stop = new AbortController();
    t.after(() => stop.abort());
    return {
      groups: source.open({ ...target, surface }, query, stop.signal),
      stop,
    };
  };
  const set = (name, granted) =>
    host.grants.set(host.entries.get(plugin), [name], granted);
  const create = async title => {
    const id = await ctx.docs.create(ws, { title });
    visible.add(id);
    return id;
  };
  return {
    ...space,
    register,
    open,
    source,
    requests,
    set,
    create,
    visible,
    docId,
    target,
  };
}

test('editor groups require all grants and a unique plain label, cannot claim triggers or custom actions', async t => {
  for (const name of perms) {
    const s = await setup(
      t,
      false,
      perms.filter(p => p !== name)
    );
    assert.throws(() => s.register(), { code: 'missing_capability' });
    assert(!s.source.any);
  }
  const s = await setup(t);
  assert(s.ctx.env.supports('editor-suggestions'));
  for (const trigger of ['/', '@', '[[', '【【', ' @', ' /', ' [['])
    assert.throws(
      () => s.ctx.editor.registerCompletion({ trigger, provide: () => [] }),
      { code: 'conflict' }
    );
  for (const bad of [
    { label: ' ' },
    { label: 'a\u202eb' },
    { label: 'a'.repeat(61) },
    { id: '/' },
    { trigger: '@' },
    { picker: 'slash' },
    { provide: 42 },
    { apply() {} },
  ])
    assert.throws(() => s.register(bad), { code: 'invalid' });
  const first = s.register();
  assert.throws(() => s.register(), { code: 'conflict' });
  for (const id of ['one', 'two', 'three']) s.register({ id });
  assert.throws(() => s.register({ id: 'extra' }), { code: 'limit' });
  first.dispose();
  first.dispose();
  assert.equal(s.open('a'.repeat(129)).groups.length, 0);
  assert.equal(s.open('a\n').groups.length, 0);
  assert.equal(s.open().groups.length, 3);
  assert.equal(s.open('q', 'insert-link').groups.length, 0);
});

test('native groups disclose only the query, keep Unicode labels as plain text and limit Insert Link to notes', async t => {
  const s = await setup(t);
  const id = await s.create('سند تازه');
  s.register();
  s.register({
    id: 'links',
    picker: 'link',
    provide: () => [web, web, note(id), note(id), text, note(s.docId)],
  });
  const { groups } = s.open();
  const [a, b] = groups;
  await waitFor(() => a.items.value.length && b.items.value.length);
  assert.deepEqual(
    s.requests.map(x => x.query),
    ['واژه']
  );
  const [{ request }] = s.requests;
  assert.deepEqual(Object.keys(request).sort(), ['signal', 'surface']);
  assert(request.signal instanceof AbortSignal);
  assert.equal(request.surface, 'inline');
  assert.equal(a.name, plugin + ' · واژه‌ها');
  assert.deepEqual(
    a.items.value.map(x => x.name),
    [text.text]
  );
  assert.deepEqual(
    b.items.value.map(x => x.name),
    [web.url, 'سند تازه · ' + id]
  );
  const all = [...a.items.value, ...b.items.value];
  assert.equal(new Set(all.map(x => x.key)).size, 3);
  const applied = [];
  const choose = () => all[0].choose(choice => applied.push(choice));
  assert.deepEqual(await Promise.all([choose(), choose()]), [true, false]);
  assert.equal(await choose(), false);
  assert.deepEqual(applied, [text]);
  assert(request.signal.aborted);
  assert.deepEqual(a.items.value, []);
  const links = s.open('done', 'insert-link').groups;
  assert.equal(links.length, 1);
  await waitFor(() => links[0].items.value.length);
  const rows = links[0].items.value;
  assert.deepEqual(
    rows.map(x => x.kind),
    ['note']
  );
  assert(await rows[0].choose(choice => applied.push(choice)));
  assert.deepEqual(applied, [text, note(id)]);
});

test('slow, invalid and oversized responses cannot delay native menus or substitute a different target', async t => {
  const s = await setup(t);
  const release = Promise.withResolvers();
  let signal;
  s.register({
    provide: (_, request) => {
      signal = request.signal;
      return release.promise;
    },
  });
  s.register({
    id: 'insecure',
    provide: () => [{ kind: 'url', url: 'javascript:abc' }],
  });
  s.register({
    id: 'long',
    provide: () => Array.from({ length: 7 }, () => text),
  });
  s.register({ id: 'good' });
  const { groups } = s.open();
  await waitFor(() => groups[3].items.value.length);
  assert(signal && !signal.aborted);
  assert.deepEqual(
    groups.map(x => x.items.value.length),
    [0, 0, 0, 1]
  );
  await waitFor(() => signal.aborted);
  release.resolve([text]);
  await delay(15);
  assert.deepEqual(
    groups.map(x => x.items.value.length),
    [0, 0, 0, 1]
  );
});

test('replacing a query, changing account, revoking any grant or disposing the provider cancels late responses', async t => {
  for (const action of ['query', 'dispose', 'account', 'workspace', ...perms]) {
    const s = await setup(t, true);
    const started = Promise.withResolvers(),
      reply = Promise.withResolvers();
    const sub = s.register({
      provide: (_, request) => {
        started.resolve(request.signal);
        return reply.promise;
      },
    });
    const { stop, groups } = s.open();
    const signal = await started.promise;
    if (action === 'query') stop.abort();
    else if (action === 'workspace') s.host.binding.set(undefined);
    else if (action === 'dispose') sub.dispose();
    else if (action === 'account') s.server.account$.next({ id: 'new' });
    else s.set(action, false);
    reply.resolve([text]);
    await waitFor(() => signal.aborted);
    await delay(10);
    assert.deepEqual(groups[0].items.value, []);
    if (action === 'dispose') assert(!s.source.any);
  }
});

test('read-only, offline, unauthorized and mismatched server replies never release the query', async t => {
  const s = await setup(t, true);
  s.register();
  s.host.binding.set(s.workspace, s.docId, true);
  s.open();
  await delay(220);
  s.host.binding.set(s.workspace, s.docId, false);
  s.visible.delete(s.docId);
  s.open();
  await delay(220);
  s.visible.add(s.docId);
  s.server.actor = 'someone-else';
  s.open();
  await delay(220);
  s.server.actor = 'alice';
  s.host.binding.permission = async () => undefined;
  s.open();
  await delay(220);
  s.host.binding.permission = async () => false;
  s.open();
  await delay(220);
  assert.deepEqual(s.requests, []);
});

test('hidden documents are excluded. Stale input and losing source or destination rights block selection', async t => {
  const s = await setup(t, true);
  const ok = await s.create('Visible'),
    hidden = await s.create('Hidden');
  s.visible.delete(hidden);
  s.register({ provide: () => [note(ok), note(hidden)] });
  const choose = async change => {
    const [group] = s.open().groups;
    await waitFor(() => group.items.value.length);
    assert.deepEqual(
      group.items.value.map(x => x.name),
      ['Visible · ' + ok]
    );
    const [row] = group.items.value;
    change();
    let applied = false;
    assert.equal(
      await row.choose(() => {
        applied = true;
      }),
      false
    );
    assert.equal(applied, false);
    assert.deepEqual(group.items.value, []);
  };
  await choose(() => s.visible.delete(ok));
  s.visible.add(ok);
  let live = true;
  s.target.live = () => live;
  await choose(() => (live = false));
  live = true;
  await choose(() => (s.host.binding.permission = async () => false));
});

test('the last approval to edit belongs to one open menu and one continuous permission grant', async t => {
  const s = await setup(t, true);
  s.register();
  for (const what of ['query', 'revoke', 'account']) {
    const {
      stop,
      groups: [group],
    } = s.open();
    await waitFor(() => group.items.value.length);
    const [row] = group.items.value;
    const arrived = Promise.withResolvers(),
      release = Promise.withResolvers();
    s.host.binding.permission = async (_, action, id, mode) => {
      arrived.resolve({ action, id, mode });
      return release.promise;
    };
    let applied = false;
    const result = row.choose(() => {
      applied = true;
    });
    assert.deepEqual(await arrived.promise, {
      action: 'Doc_Update',
      id: s.docId,
      mode: 'fresh',
    });
    if (what === 'query') stop.abort();
    if (what === 'revoke') {
      s.set(write, false);
      assert.deepEqual(group.items.value, []);
      assert.equal(s.ctx.permissions.has(write), false);
      s.set(write, true);
    }
    if (what === 'account') s.server.account$.next({ id: 'other' });
    release.resolve(true);
    assert.equal(await result, false);
    assert.equal(applied, false);
    assert.deepEqual(group.items.value, []);
    s.host.binding.permission = async () => true;
  }
});

test('a provider cannot attach a hidden URL, markup or action to a note or an ordinary text choice', async t => {
  const s = await setup(t);
  const target = await s.create('Visible');
  const yes = s.register();
  s.register({
    id: 'bad-note',
    provide: () => [{ kind: 'note', docId: target, title: 'Spoof' }],
  });
  s.register({
    id: 'hidden-url',
    provide: () => [{ kind: 'text', text: 'Other title', url: web.url }],
  });
  s.register({
    id: 'bad-url',
    provide: () => [{ kind: 'url', url: 'https://login@example.test/guide' }],
  });
  const { groups } = s.open();
  await waitFor(() => groups[0].items.value.length);
  await delay(50);
  assert.deepEqual(
    groups.map(group => group.items.value.length),
    [1, 0, 0, 0]
  );
  yes.dispose();
  assert.deepEqual(groups[0].items.value, []);
});

test('completion patterns and string fragments cannot overlap reserved editor triggers', () => {
  const { completionMatcher } = app;
  for (const name of ['@alice', '/link', '[[doc', '【【doc']) {
    const find = completionMatcher(/(?:^|\s)(.*)/);
    assert.equal(find(' ' + name), undefined);
    assert.equal(completionMatcher(/(\w+)/)(' ' + name), undefined);
  }
  assert.deepEqual(completionMatcher(':')('@alice :day'), {
    start: 7,
    query: 'day',
  });
  assert.equal(completionMatcher('[')('[[page'), undefined);
  assert.equal(completionMatcher('【')('【【page'), undefined);
  assert.deepEqual(completionMatcher(':')('Note :idea'), {
    start: 5,
    query: 'idea',
  });
  assert.deepEqual(completionMatcher(/:(\w+)/)('Note :idea'), {
    start: 5,
    query: 'idea',
  });
});

test('inline picker refuses a link beside an identical native reference on either side', async t => {
  const s = await setup(t);
  const a = await s.create('A'),
    b = await s.create('B');
  s.register({ provide: () => [note(a), note(b), text] });
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  for (const left of [true, false]) {
    const rich = doc.getText(left ? 'left' : 'right');
    rich.insert(0, '@a');
    rich.insert(left ? 0 : 2, ' ', {
      reference: { type: 'LinkedPage', pageId: a },
    });
    s.target.replacement = { text: rich, offset: left ? 1 : 0, length: 2 };
    const [group] = s.open('a').groups;
    await waitFor(() => group.items.value.length);
    assert.deepEqual(
      group.items.value.map(row => row.name),
      ['B · ' + b, text.text]
    );
  }
});
