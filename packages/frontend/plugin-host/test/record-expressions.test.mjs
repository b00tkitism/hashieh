import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const grant = 'records.history';
const granted = [...capabilities, grant];
const snapshot = 'a'.repeat(64);
const invalid = { code: 'invalid' },
  unavailable = { code: 'unavailable' };
const uuid = () => crypto.randomUUID();
const filter = { field: 'size', op: 'gt', value: 0 };
const grouping = [{ field: 'size' }];
const at = 1672531200000;

async function fixture(t) {
  const s = await archiveFixture(t, { cloud: true, granted });
  const enrollmentId = uuid(),
    policyVersion = uuid();
  const row = {
    ...s.key,
    version: uuid(),
    values: { name: 'one', size: 2 },
    schemaVersion: 1,
  };
  const page = { snapshot, total: 1, items: [row] };
  const state = {
    tasks: [],
    before: () => {},
    result: () => ({ status: 'page', ...page }),
  };
  s.server.realtime.subscribe = name =>
    s.topic(name).pipe(startWith({ type: 'ready' }));
  s.server.realtime.request = async (name, { task, ...scope }) => {
    if (name === 'workspace.records.access') {
      assert.equal(task.action, 'connect');
      return {
        ...scope,
        result: {
          status: 'connected',
          authority: { leaseId: uuid(), enrollmentId, policyVersion },
        },
      };
    }
    assert.equal(name, 'workspace.records.query');
    state.tasks.push(task);
    await state.before();
    return { ...scope, result: state.result(task) };
  };
  return { ...s, state, row, page };
}

test('X14 validates node and byte budgets, cycles, field types and the separate flat predicate limit locally', async t => {
  const { api, ws, state } = await fixture(t);
  const query = q => api.query(ws, 'entry', q);
  const many = n => Array.from({ length: n }, () => filter);
  const unary = (n, leaf) =>
    Array.from({ length: n }).reduce(term => ({ op: 'not', term }), leaf);
  const cyclic = { op: 'not' };
  cyclic.term = cyclic;
  const path = { kind: 'hierarchy', direction: 'ancestors', depth: 8 };
  const valid = { op: 'and', terms: many(8) };
  const bad = [
    { filters: many(13) },
    { where: cyclic },
    { where: unary(10000, filter) },
    { where: unary(6, filter) },
    { where: { op: 'and', terms: [] } },
    { where: { op: 'or', terms: many(9) } },
    { where: { op: 'or', terms: Array.from({ length: 4 }, () => valid) } },
    {
      where: {
        op: 'and',
        terms: Array.from({ length: 4 }, () => ({
          op: 'eq',
          field: 'name',
          value: 'x'.repeat(4096),
        })),
      },
    },
    { where: { op: 'not', term: { field: 'asset', op: 'gt', value: 20 } } },
    { where: { op: 'not', term: { field: 'missing', op: 'empty' } } },
    { where: { op: 'exists', path, where: { op: 'exists', path } } },
    { where: { op: 'exists', path: { ...path, depth: 9 } } },
    { where: { ...filter, raw: 'unknown' } },
    { grouping: [] },
    { grouping: Array.from({ length: 4 }, () => ({ field: 'size' })) },
    { groupAfter: 'g' + snapshot + '.1' },
    { groupFirst: 2 },
    { grouping, groupBy: 'size' },
    { grouping: [{ field: 'name', bucket: 'month' }] },
    { grouping: [{ clock: 'updatedAt', bucket: 'day', zone: '08:00' }] },
  ];
  for (const q of bad) await assert.rejects(query(q), invalid);
  assert.equal(state.tasks.length, 0);
  await query({ filters: many(12), where: unary(5, filter) });
  await query({ where: valid });
  assert.equal(state.tasks.length, 2);
});

test('X14–X18 advanced requests fail explicitly offline without downgrading filters or opening a local review', async t => {
  const { api, ws, create, review } = await archiveFixture(t, { granted });
  await create({ size: 1 });
  assert.equal((await api.query(ws, 'entry')).total, 1);
  for (const query of [{ where: filter }, { grouping }]) {
    await assert.rejects(api.query(ws, 'entry', query), unavailable);
    const definition = {
      name: 'Local',
      default: false,
      layout: 'table',
      visibility: 'private',
      columns: ['name'],
      query,
    };
    await assert.rejects(
      api.views.save(ws, 'entry', { definition }),
      unavailable
    );
  }
  await assert.rejects(api.asOf(ws, 'entry', { at }), unavailable);
  assert.equal(review.log.length, 0);
});

test('X16 receiving a group page validates its separate continuation, keys, prefix counts and totals', async t => {
  const { api, ws, page, state } = await fixture(t);
  const query = {
    grouping: [{ field: 'size' }, { clock: 'updatedAt', bucket: 'day' }],
    groupFirst: 1,
  };
  const leaf = { path: [2, '2026-03-01'], parents: [1], count: 1 };
  let buckets = { total: 1, items: [leaf] };
  state.result = () => ({ status: 'page', ...page, buckets });
  const ask = () => api.query(ws, 'entry', query);
  assert.deepEqual((await ask()).buckets, buckets);
  for (const changed of [
    { path: ['two', '2026-03-01'] },
    { path: [2, '2026-02-29'] },
    { path: [2] },
    { parents: [] },
    { parents: [0] },
    { parents: [2] },
    { count: 2 },
  ]) {
    buckets = { total: 1, items: [{ ...leaf, ...changed }] };
    await assert.rejects(ask(), unavailable);
  }
  buckets = { total: 1, items: [leaf], next: 'g' + snapshot + '.1' };
  await assert.rejects(ask(), unavailable);
  await assert.rejects(
    api.query(ws, 'entry', { ...query, groupAfter: snapshot + '.1' }),
    invalid
  );
});

test('X18 snapshots stay read-only and preserve explicit gaps; no guessed or partial series', async t => {
  const { api, ws, page, state } = await fixture(t);
  const input = { at, series: [at - 10, at] };
  const ask = () => api.asOf(ws, 'entry', input);
  state.result = () => ({ status: 'gap', reason: 'expired' });
  assert.deepEqual(await ask(), { status: 'gap', reason: 'expired' });
  const result = {
    status: 'snapshot',
    at,
    page,
    series: [
      { at: at - 10, total: 0 },
      { at, total: 1 },
    ],
  };
  state.result = () => result;
  const saved = await ask();
  assert.equal(saved.series[1].total, 1);
  assert.match(saved.page.items[0].version, /^history\./);
  await assert.rejects(api.update(ws, saved.page.items[0], { size: 5 }), {
    code: 'stale',
  });
  for (const series of [
    [at, at],
    [at + 1],
    [],
    Array.from({ length: 13 }, (_, i) => i),
  ])
    await assert.rejects(api.asOf(ws, 'entry', { at, series }), invalid);
  for (const bad of [
    { at: at + 10 },
    { series: [] },
    {
      series: [
        { at: at - 10, total: 0 },
        { at, total: 2 },
      ],
    },
    { status: 'page' },
  ]) {
    state.result = () => ({ ...result, ...bad });
    await assert.rejects(ask(), unavailable);
  }
});

test('X18 cancellation and grant withdrawal with a held response prevent disclosure', async t => {
  const { api, ws, page, state, host, entry } = await fixture(t);
  state.result = () => ({ status: 'snapshot', at, page, series: [] });
  for (const cause of ['cancel', 'revoke']) {
    const held = Promise.withResolvers(),
      entered = Promise.withResolvers();
    state.before = () => {
      entered.resolve();
      return held.promise;
    };
    const controller = new AbortController();
    const pending = api.asOf(
      ws,
      'entry',
      { at },
      { signal: controller.signal }
    );
    const rejected = assert.rejects(pending);
    await entered.promise;
    if (cause === 'cancel') controller.abort();
    else host.grants.set(entry, [grant], false);
    held.resolve();
    await rejected;
  }
  const attempts = state.tasks.length;
  await assert.rejects(api.asOf(ws, 'entry', { at }), {
    code: 'permission_denied',
  });
  assert.equal(state.tasks.length, attempts);
});
