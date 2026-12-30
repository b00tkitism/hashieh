import assert from 'node:assert/strict';
import { test } from 'node:test';

import { startWith } from 'rxjs';

import { archiveFixture, capabilities } from './record-archives-fixture.mjs';

const granted = [...capabilities, 'records.sync'];
const source = { type: 'entry', source: 'releaseFeed' };
const denied = { code: 'permission_denied' },
  invalid = { code: 'invalid' },
  stale = { code: 'stale' },
  unavailable = { code: 'unavailable' };
const uuid = () => crypto.randomUUID();

async function setup(t, cloud = true) {
  const s = await archiveFixture(t, { cloud, granted });
  const { ws, api, key, host, entry } = s;
  const sync = api.sync;
  const calls = [];
  const point = { version: uuid(), origin: uuid(), cursor: 'first' };
  const mapping = { version: uuid(), id: key.id, externalId: 'ticket-1' };
  const server = {
    point,
    mapping,
    enrollmentId: uuid(),
    policyVersion: uuid(),
    review: { decisionId: uuid(), connectionId: 'test' },
    before: { name: 'First' },
    modify: (_, response) => response,
    onConnect: () => {},
  };
  if (cloud) {
    s.server.realtime.subscribe = name =>
      s.topic(name).pipe(startWith({ type: 'ready' }));
    s.server.realtime.request = async (name, input) => {
      const { task, review, ...identity } = input;
      if (name === 'workspace.records.access') {
        assert.equal(task.action, 'connect');
        await server.onConnect();
        return {
          ...identity,
          result: {
            status: 'connected',
            authority: {
              enrollmentId: server.enrollmentId,
              policyVersion: server.policyVersion,
              leaseId: uuid(),
            },
          },
        };
      }
      calls.push({ name, input });
      const answer = result =>
        server.modify(task.action, { ...identity, result });
      if (task.action === 'checkpoint')
        return answer({ status: 'point', point: server.point });
      if (task.action === 'mapping')
        return answer({ status: 'mapping', mapping: server.mapping });
      if (task.action === 'sync-plan')
        return answer({
          status: 'review',
          validFor: 60000,
          origin: point.origin,
          prior: server.point?.cursor ?? null,
          before: task.step.binding?.action === 'update' ? server.before : null,
          review: server.review,
        });
      assert.equal(name, 'workspace.records.checkpoint.apply');
      assert.equal(task.action, 'sync-apply');
      assert.deepEqual(review, server.review);
      assert.equal(task.origin, point.origin);
      const { binding, cursor } = task.step;
      return answer({
        status: 'saved',
        point: { ...point, version: uuid(), cursor },
        ...(binding && binding.action !== 'unbind'
          ? {
              mapping: {
                id: binding.id,
                externalId: binding.externalId,
                version: binding.action === 'bind' ? binding.version : uuid(),
              },
            }
          : {}),
        ...(binding?.values ? { operationId: uuid() } : {}),
      });
    };
  }
  const checkpoint = options => sync.checkpoint(ws, source, options);
  const lookup = (where = { id: key.id }) =>
    sync.mapping(ws, { ...source, ...where });
  const advance = (changes, opts) =>
    sync.advance(
      ws,
      { ...source, cursor: 'next', expected: null, ...changes },
      opts
    );
  const grant = (key, allowed) => host.grants.set(entry, [key], allowed);
  const update = async () => ({
    expected: (await checkpoint()).version,
    binding: { ...(await lookup()), action: 'update', values: { name: 'New' } },
  });
  const create = {
    binding: {
      id: key.id,
      action: 'create',
      externalId: mapping.externalId,
      values: { name: 'New' },
    },
  };
  return {
    ...s,
    checkpoint,
    lookup,
    advance,
    grant,
    create,
    update,
    server,
    calls,
    applies: () => calls.filter(c => c.input.task.action === 'sync-apply'),
  };
}

test('sync reads and reviewed updates preserve the server source, external ID and origin with fresh per-call leases', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-sync'));
  const point = await s.checkpoint();
  const found = await s.lookup();
  assert.equal(point.origin, s.server.point.origin);
  assert.equal(point.cursor, 'first');
  assert.notEqual(point.version, s.server.point.version);
  assert.equal(found.id, s.key.id);
  assert.deepEqual(await s.lookup({ externalId: found.externalId }), found);
  const update = await s.update();
  s.review.decide = proposal => {
    assert.equal(proposal.kind, 'record-sync');
    assert.equal(proposal.origin, point.origin);
    assert.deepEqual(proposal.row.before, { name: 'First' });
    assert.deepEqual(proposal.row.after, { name: 'New' });
    assert.equal(proposal.binding.externalId, found.externalId);
    assert.equal(proposal.cursor, 'next');
    assert.equal(proposal.prior, 'first');
    update.binding.values.name = 'Changed while pending';
    proposal.row.after.name = 'Changed in review';
    return true;
  };
  const saved = await s.advance(update);
  assert.equal(saved.status, 'saved');
  assert(saved.operationId);
  assert.notEqual(saved.mapping.version, found.version);
  assert.equal(saved.mapping.externalId, found.externalId);
  assert.notEqual(saved.point.version, point.version);
  const applied = s.applies()[0].input;
  assert.equal(applied.task.step.binding.values.name, 'New');
  assert.equal(applied.task.step.expected, s.server.point.version);
  assert.equal(applied.task.step.binding.version, s.server.mapping.version);
  assert.equal(
    new Set(s.calls.map(({ input }) => input.authority.leaseId)).size,
    s.calls.length
  );
});

test('sync checkpoints require server support and the dedicated read and sync grants', async t => {
  const local = await setup(t, false);
  await assert.rejects(local.checkpoint(), unavailable);
  await assert.rejects(local.advance({}), unavailable);
  const s = await setup(t);
  for (const name of ['records.sync', 'records.read']) {
    s.grant(name, false);
    await assert.rejects(s.checkpoint(), denied);
    await assert.rejects(s.lookup(), denied);
    await assert.rejects(s.advance({}), denied);
    s.grant(name, true);
  }
  assert.equal(s.calls.length, 0);
  s.server.point = null;
  s.server.mapping = null;
  assert.equal(await s.checkpoint(), null);
  assert.equal(await s.lookup(), null);
  const created = await s.advance(s.create);
  assert.equal(created.status, 'saved');
  assert.equal(created.mapping.id, s.key.id);
  assert.deepEqual(s.review.log[0].row.before, {});
});

test('sync metadata-only changes never acquire write access and row writes require current file grants', async t => {
  const s = await setup(t);
  const edit = await s.update();
  const ref = await s.lookup();
  s.grant('records.files.write', false);
  await assert.rejects(
    s.advance({
      ...edit,
      binding: { ...edit.binding, values: { asset: null } },
    }),
    denied
  );
  s.grant('records.write', false);
  await assert.rejects(s.advance(edit), denied);
  const bound = await s.advance({
    expected: edit.expected,
    binding: { ...ref, action: 'bind' },
  });
  assert.equal(bound.mapping.version, ref.version);
  const unbound = await s.advance({
    expected: bound.point.version,
    binding: { ...ref, action: 'unbind' },
  });
  assert.equal(unbound.mapping, undefined);
  assert(s.review.log[1].binding.unlink);
  const reset = await s.advance({
    expected: unbound.point.version,
    cursor: null,
  });
  assert.equal(reset.point.cursor, null);
  assert.equal(reset.operationId, undefined);
});

test('sync access loss in a held decision and cancellation in the final lease request both prevent dispatch', async t => {
  const s = await setup(t);
  const update = await s.update();
  s.review.decide = () => false;
  assert.equal(await s.advance(update), 'cancelled');
  s.review.decide = () => {
    s.grant('records.sync', false);
    s.grant('records.sync', true);
    return true;
  };
  await assert.rejects(s.advance(update));
  await assert.rejects(s.advance(update), stale);
  const current = await s.update();
  const controller = new AbortController();
  s.review.decide = () => {
    s.server.onConnect = () => controller.abort();
    return true;
  };
  await assert.rejects(s.advance(current, { signal: controller.signal }), {
    name: 'AbortError',
  });
  assert.equal(s.applies().length, 0);
});

test('sync rejects mismatched server identity and loaded rows outside the requested source', async t => {
  const s = await setup(t);
  for (const override of [
    { source: 'otherFeed' },
    { accountId: 'other' },
    { type: 'another' },
    { version: 2 },
  ]) {
    s.server.modify = (_, reply) => ({ ...reply, ...override });
    await assert.rejects(s.checkpoint(), denied);
  }
  s.server.modify = (_, response) => response;
  await assert.rejects(s.lookup({ externalId: 'another' }), unavailable);
  await assert.rejects(s.lookup({ id: uuid() }), unavailable);
  const current = await s.update();
  s.server.before.private = 'not reviewed';
  await assert.rejects(s.advance(current), unavailable);
  assert.equal(s.review.log.length, 0);
});

test('sync refuses unknown cursors, oversized IDs, duplicate lookup selectors and stale policy tokens before review', async t => {
  const s = await setup(t);
  for (const value of [
    '',
    'secret\n',
    'https://example.test/',
    'c'.repeat(1025),
  ]) {
    await assert.rejects(s.advance({ cursor: value }), invalid);
  }
  await assert.rejects(s.lookup({ externalId: 'a'.repeat(193) }), invalid);
  await assert.rejects(s.lookup({ externalId: 'one', id: s.key.id }), invalid);
  await assert.rejects(
    s.advance({ binding: { ...s.create.binding, action: 'run' } }),
    invalid
  );
  assert.equal(s.calls.length, 0);
  const current = await s.update();
  s.server.policyVersion = uuid();
  await assert.rejects(s.advance(current), stale);
  assert.equal(s.review.log.length, 0);
});

test('sync conflicts and validation issues are recoverable before or after a review without automatic retries', async t => {
  const s = await setup(t);
  const conflict = { status: 'conflict' };
  const bad = {
    status: 'invalid',
    issues: [{ field: 'name', code: 'duplicate' }],
  };
  const update = await s.update();
  s.server.modify = (_, reply) => ({ ...reply, result: bad });
  assert.deepEqual(await s.advance(update), bad);
  assert.equal(s.review.log.length, 0);
  s.server.modify = (action, reply) =>
    action === 'sync-apply' ? { ...reply, result: conflict } : reply;
  assert.deepEqual(await s.advance(update), conflict);
  assert.equal(s.review.log.length, 1);
  assert.equal(s.applies().length, 1);
  s.server.modify = (action, reply) =>
    action === 'sync-apply'
      ? {
          ...reply,
          result: {
            ...reply.result,
            point: { ...reply.result.point, origin: uuid() },
          },
        }
      : reply;
  await assert.rejects(s.advance(update), unavailable);
  assert.equal(s.applies().length, 2);
});
