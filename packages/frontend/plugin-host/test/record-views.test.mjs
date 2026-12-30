import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const privateView = {
  name: 'صفحه',
  visibility: 'private',
  layout: 'cards',
  columns: ['name'],
  query: {},
  default: true,
};
const shared = {
  ...privateView,
  name: 'Team',
  visibility: 'shared',
  layout: 'table',
  query: { sort: { by: 'size', dir: 'desc' } },
};
const stale = { code: 'stale' },
  invalid = { code: 'invalid' },
  absent = { code: 'not_found' };
const granted = [...capabilities, 'records.share'];
async function setup(t, cloud = false) {
  const s = await archiveFixture(t, { cloud, granted });
  const views = s.api.views;
  const save = (value = privateView, prior) =>
    views.save(s.ws, 'entry', {
      definition: value,
      ...(prior ? { link: prior.link, expected: prior.version } : {}),
    });
  return { ...s, views, save };
}

test('private views survive lookup with stable links and project only selected fields on every page', async t => {
  const { ws, api, views, create, save, review, ctx } = await setup(t);
  assert(ctx.env.supports('record-views'));
  await create({ size: 42 });
  await api.create(ws, {
    type: 'entry',
    id: crypto.randomUUID(),
    values: { name: 'Second', size: 80 },
  });
  const view = await save();
  assert.equal(review.log[0].kind, 'record-view');
  assert.deepEqual(review.log[0].after, privateView);
  assert.deepEqual(view.definition, privateView);
  assert(!view.link.includes(privateView.name));
  assert.deepEqual(await views.list(ws, 'entry'), [view]);
  assert.deepEqual(await views.get(ws, view.link), view);
  const a = await views.open(ws, view.link, { first: 1 });
  assert.equal(a.page.total, 2);
  assert(a.page.next);
  assert.deepEqual(Object.keys(a.page.items[0].values), ['name']);
  const next = { after: a.page.next, snapshot: a.page.snapshot };
  await assert.rejects(views.open(ws, view.link, next), invalid);
  const b = await views.open(ws, view.link, {
    ...next,
    expected: view.version,
  });
  assert.equal(b.page.items.length, 1);
  assert.notEqual(a.page.items[0].id, b.page.items[0].id);
  assert.deepEqual(Object.keys(b.page.items[0].values), ['name']);
  const replacement = await save(
    { ...privateView, columns: ['size', 'name'], layout: 'list' },
    view
  );
  assert.deepEqual(review.log.at(-1).before, view.definition);
  assert.equal(replacement.link, view.link);
  assert.notEqual(replacement.version, view.version);
  await assert.rejects(
    views.open(ws, view.link, { ...next, expected: view.version }),
    stale
  );
  await assert.rejects(views.remove(ws, view), stale);
  assert.equal(await views.remove(ws, replacement), 'removed');
  assert.deepEqual(await views.list(ws, 'entry'), []);
  await assert.rejects(views.get(ws, view.link), absent);
  assert.equal((await api.query(ws, 'entry')).total, 2);
});

test('rejects malformed, unsupported and foreign definitions before review', async t => {
  const { ws, views, save, review } = await setup(t);
  for (const bad of [
    { name: 'hidden\u202e' },
    { name: '' },
    { name: ' trimmed ' },
    { name: 'x'.repeat(129) },
    { columns: ['size', 'size'] },
    { columns: ['missing'] },
    { columns: [] },
    { layout: 'board' },
    { layout: 'unknown' },
    { query: { first: 2 } },
    { query: { after: 'a' } },
    { query: { sort: { by: 'missing', dir: 'asc' } } },
    {
      query: { filters: [{ field: 'size', op: 'contains', value: 'orange' }] },
    },
    { query: { search: { fields: ['name'], text: 'ok' }, raw: true } },
  ])
    await assert.rejects(save({ ...privateView, ...bad }), invalid);
  await assert.rejects(save(shared), { code: 'unavailable' });
  await assert.rejects(save({ ...privateView, query: shared.query }), {
    code: 'unavailable',
  });
  assert.equal(review.log.length, 0);
  const view = await save();
  for (const link of [
    view.link + '/unrelated',
    view.link.replace('/' + ws.id + '/', '/other/'),
    view.link.replace('org.example.test', 'org.other.plugin'),
    view.link + '?next',
    'https://example.test/',
  ])
    await assert.rejects(views.get(ws, link), invalid);
  await assert.rejects(
    views.save(ws, 'entry', { definition: privateView, link: view.link }),
    invalid
  );
});

test('defaults are unique within each personal scope, and stale or cancelled changes leave prior content intact', async t => {
  const { ws, views, save, review } = await setup(t);
  review.decide = () => false;
  assert.equal(await save(), 'cancelled');
  assert.deepEqual(await views.list(ws, 'entry'), []);
  review.decide = () => true;
  const original = await save();
  await assert.rejects(save(), { code: 'conflict' });
  const replacement = await save({ ...privateView, default: false }, original);
  const current = await save();
  await assert.rejects(
    save({ ...privateView, default: false }, original),
    stale
  );
  review.decide = () => false;
  assert.equal(await views.remove(ws, current), 'cancelled');
  assert.deepEqual(await views.list(ws, 'entry'), [current, replacement]);
});

test('signal and grant changes cancel held local writes, shared and private changes require the right grants', async t => {
  const s = await setup(t);
  const { ws, views, entry, host, save, review } = s;
  host.grants.set(entry, ['records.share'], false);
  await assert.rejects(save(shared), { code: 'permission_denied' });
  const abort = new AbortController();
  review.decide = () => {
    abort.abort();
    return true;
  };
  await assert.rejects(
    views.save(
      ws,
      'entry',
      { definition: privateView },
      { signal: abort.signal }
    )
  );
  review.decide = () => {
    host.grants.set(entry, ['records.write'], false);
    host.grants.set(entry, ['records.write'], true);
    return true;
  };
  await assert.rejects(save());
  assert.deepEqual(await views.list(ws, 'entry'), []);
  review.decide = () => true;
  const view = await save();
  host.grants.set(entry, ['records.read'], false);
  await assert.rejects(views.get(ws, view.link), { code: 'permission_denied' });
  host.grants.set(entry, ['records.read'], true);
  await assert.rejects(views.remove(ws, view), stale);
});

async function connected(t) {
  const s = await setup(t, true);
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  const authority = {
    enrollmentId: crypto.randomUUID(),
    policyVersion: crypto.randomUUID(),
  };
  const review = { decisionId: crypto.randomUUID(), connectionId: 'test' };
  const state = {
    authority,
    review,
    changes: [],
    calls: [],
    view: {
      id: crypto.randomUUID(),
      version: crypto.randomUUID(),
      definition: shared,
    },
    values: () => ({ status: 'list', views: [state.view] }),
  };
  s.server.realtime.request = async (name, input) => {
    const { task, review: actual, ...scope } = input;
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: { ...authority, leaseId: crypto.randomUUID() },
        },
      };
    }
    state.calls.push({ name, input });
    if (name === 'workspace.records.views.apply') {
      assert.deepEqual(actual, review);
      assert.equal(task.action, 'commit');
      state.changes.push(task.change);
      const { id, definition } = task.change;
      return {
        ...scope,
        result: definition
          ? {
              status: 'saved',
              view: { id, definition, version: crypto.randomUUID() },
            }
          : { status: 'removed', id },
      };
    }
    assert.equal(name, 'workspace.records.views');
    return {
      ...scope,
      ...state.override,
      result:
        task.action === 'plan'
          ? {
              status: 'review',
              validFor: 60000,
              review,
              before: task.change.expected ? state.view : null,
            }
          : state.values(task),
    };
  };
  return { ...s, state };
}
test('cloud links revalidate each response and never fall back to a cached, hidden or foreign view', async t => {
  const { ws, views, state } = await connected(t);
  const [view] = await views.list(ws, 'entry');
  state.values = () => ({ status: 'error', code: 'not_found' });
  await assert.rejects(views.open(ws, view.link), absent);
  await assert.rejects(views.get(ws, view.link), absent);
  state.values = () => ({ status: 'view', view: state.view });
  assert.deepEqual(await views.get(ws, view.link), view);
  state.override = { workspaceId: 'other' };
  await assert.rejects(views.get(ws, view.link));
  state.override = undefined;
  state.values = () => ({
    status: 'view',
    view: { ...state.view, id: crypto.randomUUID() },
  });
  await assert.rejects(views.get(ws, view.link));
  state.values = () => ({ status: 'list', views: [state.view, state.view] });
  await assert.rejects(views.list(ws, 'entry'));
  state.values = () => ({
    status: 'view',
    view: { ...state.view, definition: { ...shared, columns: ['missing'] } },
  });
  await assert.rejects(views.get(ws, view.link));
});
test('shared changes renew enrollment after approving the exact proposal, refuse changed policy, and support removal', async t => {
  const { ws, views, save, state, review } = await connected(t);
  review.decide = () => false;
  assert.equal(await save(shared), 'cancelled');
  review.decide = () => {
    state.authority.policyVersion = crypto.randomUUID();
    return true;
  };
  await assert.rejects(save(shared), stale);
  assert.equal(state.changes.length, 0);
  review.decide = () => true;
  const view = await save(shared);
  const [plan, commit] = state.calls.slice(-2).map(item => item.input);
  assert.notEqual(plan.authority.leaseId, commit.authority.leaseId);
  assert.deepEqual(commit.task.change, plan.task.change);
  assert.deepEqual(view.definition, shared);
  const [existing] = await views.list(ws, 'entry');
  assert.equal(await views.remove(ws, existing), 'removed');
  assert.equal(state.changes.at(-1).definition, null);
  assert.equal(state.changes.at(-1).expected, state.view.version);
});
