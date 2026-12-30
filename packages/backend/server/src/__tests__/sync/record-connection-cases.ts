import { createHmac, randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import ava from 'ava';
import Sinon from 'sinon';

import { RecordConnections } from '../../core/extensions/record-connections';
import { expandDeliveries } from '../../core/extensions/record-fanout';
import type { checkpointFixture, deliveryFixture } from './gateway.spec';

const test = ava.serial;
type Example = Awaited<ReturnType<typeof deliveryFixture>>;
async function loseAcknowledgement(s: Example) {
  const dispatch = RecordConnections.prototype.dispatch;
  const fault = Sinon.stub(RecordConnections.prototype, 'dispatch').callsFake(
    async function (this: RecordConnections, ...args) {
      const response = await dispatch.call(this, ...args);
      if (response.status === 'sent')
        throw new Error('Worker lost after service acceptance');
      return response;
    }
  );
  try {
    await s.worker().drain();
  } finally {
    fault.restore();
  }
}
async function paired(
  s: Example,
  actions = ['create', 'update', 'delete'],
  approved = actions
) {
  const sync = { receive: actions, send: actions };
  await s.write([{ ...s.profile, sync }]);
  const connected = await s.act({ ...s.link, sync });
  await s.saveRoute(s.outgoing({ actions: approved, fields: s.link.send }));
  const incoming = (
    sequence: number,
    action: string,
    revision: number,
    values: object,
    externalId = 'service-19'
  ) => ({
    eventId: createRetryKey(),
    sequence,
    values,
    binding: { action, externalId, revision },
  });
  const send = (input: object) => s.post(connected.revision, input);
  const progress = async () => {
    const page = await s.request({
      action: 'connection-progress',
      id: s.id,
      first: 12,
    });
    if (page.status !== 'progress') throw new Error('No progress');
    return page.items;
  };
  const get = async (record: string) => {
    const reply = await s.run(s.a, { action: 'get', id: record });
    if (reply.status !== 'ok') throw new Error('No row');
    return reply.record;
  };
  const update = async (record: string, estimate: number) => {
    const reply = await s.run(
      s.a,
      s.save(record, { estimate }, (await get(record)).version)
    );
    if (reply.status !== 'ok') throw new Error('No update');
    return reply.record;
  };
  return { connected, send, incoming, progress, get, update };
}
function mapped(s: Example, alternate: boolean) {
  const signature = {
    algorithm: alternate ? 'sha512' : 'sha256',
    encoding: alternate ? ('base64url' as const) : ('hex' as const),
    signature: alternate ? 'x-warehouse-proof' : 'x-register-mac',
    timestamp: alternate ? 'x-warehouse-time' : 'x-register-clock',
    revision: alternate ? 'x-warehouse-channel' : 'x-register-generation',
  };
  const incoming = {
    signature,
    eventId: alternate ? ['arrival', 'batch'] : ['message'],
    sequence: alternate ? ['counter'] : ['info', 'number'],
    ...(alternate ? { issuedAt: ['arrival', 'when'] } : {}),
    fields: [
      {
        field: 'code',
        path: alternate ? ['pallet', 'barcode'] : ['payload', 'line', 'name'],
      },
      { field: 'estimate', path: alternate ? ['pallet', 'weight'] : ['cost'] },
    ],
    response: { status: 'decision', next: 'resume', accepted: 202 },
  };
  const outgoing = {
    signature,
    eventId: ['meta', 'reference'],
    id: ['object'],
    action: ['meta', 'action'],
    at: ['meta', 'when'],
    fields: [{ field: 'estimate', path: ['result', 'value'] }],
  };
  const profile = {
    ...s.profile,
    receive: { ...s.profile.receive, adapter: incoming },
    send: { ...s.profile.send, adapter: outgoing },
  };
  function sign(body: string, revision: string, time: string, send = false) {
    return createHmac(
      signature.algorithm,
      Buffer.from((send ? s.profile.send : s.profile.receive).key, 'hex')
    )
      .update(['v1', send ? 'out' : 'in', s.id, revision, time, ''].join('\n'))
      .update(body)
      .digest(signature.encoding);
  }
  function post(
    revision: string,
    body: object,
    params: { time?: number; signature?: string } = {}
  ) {
    const time = String(params.time ?? Date.now());
    const raw = JSON.stringify(body);
    return s
      .incomingRequest()
      .set(signature.revision, revision)
      .set(signature.timestamp, time)
      .set(signature.signature, params.signature ?? sign(raw, revision, time))
      .send(raw);
  }
  return { profile, post, sign, signature };
}

export function registerConnectionCases(
  fixture: typeof deliveryFixture,
  checkpoints: typeof checkpointFixture
) {
  test('record reconciliation update-only incoming consent permits a narrow patch without create authority', async t => {
    const s = await fixture(t);
    const roles = s.policy.roles.map(role => ({
      ...role,
      actions:
        role.key === 'owner'
          ? role.actions.filter(a => a !== 'create')
          : role.key === 'author'
            ? [...role.actions, 'export']
            : role.actions,
    }));
    const narrow = await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, roles },
    });
    const sync = { receive: ['update'], send: ['create'] };
    const request = { ...s.link, sync, receive: ['estimate'] };
    const profile = {
      ...s.profile,
      sync,
      receive: { ...s.profile.receive, fields: ['estimate'] },
    };
    const available = { action: 'connection-available' };
    await s.write([
      { ...s.profile, sync: { receive: ['create'], send: ['create'] } },
    ]);
    t.deepEqual(await s.request(available), {
      status: 'available',
      profiles: [],
    });
    await s.write([profile]);
    const choices = await s.request(available);
    if (choices.status !== 'available')
      throw new Error('Missing update-only profile');
    t.deepEqual(
      choices.profiles.map(item => item.receive),
      [['estimate']]
    );
    const connected = await s.act(request);
    await s.saveRoute(s.outgoing({ actions: ['create'] }));
    const id = randomUUID();
    const create = s.save(id, { code: 'private-code', estimate: 7 });
    t.is((await s.run(s.a, create)).status, 'error');
    t.is((await s.run(s.b, create)).status, 'ok');
    await s.worker().drain();
    t.is(s.transport.callCount, 1);
    t.deepEqual(JSON.parse(s.transport.firstCall.args[2]).values, {
      estimate: 7,
    });
    const patch = {
      eventId: createRetryKey(),
      sequence: 1,
      binding: { action: 'update', externalId: id, revision: 2 },
      values: { estimate: 12 },
    };
    t.is(
      (
        await s.post(connected.revision, {
          ...patch,
          binding: { ...patch.binding, action: 'create' },
        })
      ).status,
      403
    );
    t.is((await s.post(connected.revision, patch)).status, 200);
    const stored = await s.run(s.a, { action: 'get', id });
    if (stored.status !== 'ok') throw new Error('Updated row missing');
    t.deepEqual(stored.record.values, { code: 'private-code', estimate: 12 });
    await s.enroll(narrow.policyVersion, {
      policy: {
        ...s.policy,
        roles: roles.map(role => ({
          ...role,
          actions: role.actions.filter(action => action !== 'change'),
        })),
      },
    });
    t.deepEqual(await s.request(available), {
      status: 'available',
      profiles: [],
    });
    t.is(
      (
        await s.post(connected.revision, {
          ...patch,
          eventId: createRetryKey(),
          sequence: 2,
          binding: { ...patch.binding, revision: 3 },
        })
      ).status,
      403
    );
  });
  for (const rule of ['create', 'both']) {
    test(
      'record reconciliation first create collision with ' +
        rule +
        ' rule keeps changes until the service accepts',
      async t => {
        const s = await fixture(t);
        const x = await paired(
          s,
          ['create', 'update'],
          rule === 'create' ? ['create'] : undefined
        );
        const row = await s.writeRecord({ code: 'collision', estimate: 7 });
        s.transport.resolves('conflict');
        await s.worker().drain();
        t.is(s.transport.callCount, 1);
        const original = JSON.parse(s.transport.firstCall.args[2]);
        t.is((await x.progress())[0].state, 'awaiting');
        const incoming = x.incoming(
          1,
          'create',
          1,
          { code: 'collision', estimate: 26 },
          row.id
        );
        t.deepEqual((await x.send(incoming)).body, {
          status: 'conflict',
          next: 2,
        });
        const [held] = await x.progress();
        t.is(held.state, 'conflict');
        t.is(held.incoming, 'update');
        const step = {
          id: s.id,
          record: row.id,
          change: 'update',
          accept: 'local',
          token: held.token,
        };
        const review = await s.request({
          action: 'connection-reconcile-plan',
          step,
        });
        if (review.status !== 'resolve') throw new Error('No local decision');
        t.is(
          (
            await s.request(
              { action: 'connection-reconcile-apply', step },
              review.review
            )
          ).status,
          'reconciled'
        );
        const [pending] = await x.progress();
        t.is(pending.state, 'changed');
        t.is(pending.revision, 1);
        t.is((await x.get(row.id)).values.estimate, 7);
        s.transport.resolves(true);
        if (rule === 'create') {
          await s.worker().drain();
          t.is(s.transport.callCount, 1);
          t.is((await x.progress())[0].state, 'changed');
          t.is(
            (await x.send(x.incoming(2, 'update', 2, { estimate: 27 }, row.id)))
              .status,
            409
          );
          t.is((await x.get(row.id)).values.estimate, 7);
          return;
        }
        await loseAcknowledgement(s);
        t.is(s.transport.callCount, 2);
        const retry = JSON.parse(s.transport.secondCall.args[2]);
        t.not(retry.eventId, original.eventId);
        t.is(retry.action, 'update');
        t.deepEqual(retry.binding, {
          externalId: row.id,
          action: 'update',
          revision: 2,
        });
        t.deepEqual(retry.values, { estimate: 7 });
        t.is((await x.progress())[0].state, 'changed');
        await s.db
          .$executeRaw`UPDATE extension_record_deliveries SET available_at=clock_timestamp()
       WHERE workspace_id=${s.workspaceId} AND channel='request' AND state='pending'`;
        await s.worker().drain();
        t.is(s.transport.callCount, 3);
        t.deepEqual(JSON.parse(s.transport.thirdCall.args[2]), retry);
        const [settled] = await x.progress();
        t.is(settled.state, 'current');
        t.is(settled.revision, 2);
      }
    );
  }
  for (const matched of [true, false])
    test(
      'record reconciliation first create acknowledgement lost before scoped deletion with ' +
        (matched ? 'matching proof' : 'different service proof'),
      async t => {
        const s = await fixture(t, true);
        s.profile.receive.fields.push('zone');
        s.link.receive.push('zone');
        const x = await paired(s);
        const row = await s.writeRecord({ zone: 'north', estimate: 7 });
        await loseAcknowledgement(s);
        t.is(s.transport.callCount, 1);
        const first = JSON.parse(s.transport.firstCall.args[2]);
        t.is(first.action, 'create');
        const remoteCreate = matched ? first.eventId : randomUUID();
        s.transport.callsFake(async (_url, _headers, raw) =>
          JSON.parse(raw).binding.priorCreateEventId === remoteCreate
            ? true
            : 'conflict'
        );
        const review = await s.remove(s.a, row.id, row.version);
        if (review.status !== 'review') throw new Error('No removal review');
        t.is(
          (await s.remove(s.a, row.id, row.version, review.review)).status,
          'removed'
        );
        await s.db
          .$executeRaw`UPDATE extension_record_deliveries SET available_at=clock_timestamp()
       WHERE workspace_id=${s.workspaceId} AND channel='request' AND state='pending'`;
        await s.worker().drain();
        t.is(s.transport.callCount, 2);
        const deleted = JSON.parse(s.transport.secondCall.args[2]);
        t.deepEqual(deleted.values, {});
        t.is(deleted.action, 'delete');
        t.deepEqual(deleted.binding, {
          externalId: row.id,
          revision: 2,
          action: 'delete',
          priorCreateEventId: first.eventId,
        });
        t.is((await x.progress())[0].state, matched ? 'removed' : 'awaiting');
        await s.worker().drain();
        t.is(s.transport.callCount, 2);
      }
    );
  test('record reconciliation rejects scheduled requests, incomplete field sets and unsupported actions before review', async t => {
    const s = await fixture(t);
    const sync = { receive: ['create', 'update'], send: ['create', 'update'] };
    s.profile.send.fields.push('code');
    s.link.send.push('code');
    await s.write([{ ...s.profile, sync }]);
    await s.act({ ...s.link, sync });
    const denied = { status: 'error', code: 'permission_denied' };
    const plan = (actions: string[], fields = s.link.send) =>
      s.reviewRoute(s.outgoing({ actions, fields }));
    t.deepEqual(await plan(['delete']), denied);
    t.deepEqual(await plan(['update'], ['estimate']), denied);
    t.is((await plan(['update'])).status, 'review');
    const change = {
      kind: 'schedule',
      id: randomUUID(),
      draft: {
        version: 1,
        startAt: Date.now() - 1000,
        expiresAt: Date.now() + 3600000,
        timeZone: 'UTC',
        attempts: 2,
        missed: 'latest',
        steps: [
          { kind: 'create', values: { code: 'request', estimate: 7 } },
          { kind: 'request', from: 0, fields: s.link.send, connection: s.id },
        ],
      },
    };
    const authority = await s.lease(s.a);
    const response: { data?: { result: unknown } } = await s.a
      .timeout(5000)
      .emitWithAck('realtime:request', {
        clientVersion: '0.27.5',
        op: 'workspace.records.jobs',
        input: {
          ...s.scope,
          type: s.schema.type,
          version: s.schema.version,
          accountId: s.account(s.a),
          authority,
          task: { action: 'job-plan', change },
        },
      });
    t.deepEqual(response.data?.result, denied);
    t.is(s.transport.callCount, 0);
  });
  test('record reconciliation claims six reversed revisions in order without spending successor attempts', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    await x.send(x.incoming(1, 'create', 1, { code: 'ordered', estimate: 1 }));
    const [{ record }] = await x.progress();
    for (let value = 2; value <= 7; value++) await x.update(record, value);
    await expandDeliveries(s.db, 'changes');
    await s.db.$executeRaw`UPDATE extension_record_deliveries d
    SET available_at=clock_timestamp()-((e.current_value->'values'->>'estimate')::int*interval '1 second')
    FROM extension_record_events e WHERE e.event_id=d.event_id AND d.channel='request' AND d.workspace_id=${s.workspaceId}`;
    await s.worker().drain();
    t.deepEqual(
      s.transport
        .getCalls()
        .map(call => JSON.parse(call.args[2]).binding.revision),
      [2, 3, 4, 5, 6, 7]
    );
    const rows = await s.db.$queryRaw<
      { attempts: number }[]
    >`SELECT attempts FROM extension_record_deliveries WHERE channel='request' AND workspace_id=${s.workspaceId}`;
    t.deepEqual(
      rows.map(row => row.attempts),
      [1, 1, 1, 1, 1, 1]
    );
  });
  test('record reconciliation keeps unsent fields visible instead of settling a partial service patch', async t => {
    const s = await fixture(t);
    s.profile.send.fields.push('code');
    s.link.send.push('code');
    const x = await paired(s);
    await x.send(x.incoming(1, 'create', 1, { code: 'initial', estimate: 7 }));
    const [{ record }] = await x.progress();
    const before = await x.get(record);
    t.is(
      (
        await s.run(
          s.a,
          s.save(record, { code: 'other', estimate: 8 }, before.version)
        )
      ).status,
      'ok'
    );
    t.is(
      (await x.send(x.incoming(2, 'update', 2, { estimate: 11 }))).status,
      409
    );
    await s.worker().drain();
    const [item] = await x.progress();
    const step = {
      id: s.id,
      record,
      token: item.token,
      change: 'update',
      accept: 'remote',
    };
    t.deepEqual(
      await s.request({ action: 'connection-reconcile-plan', step }),
      { status: 'error', code: 'conflict' }
    );
    t.deepEqual(await x.progress(), [item]);
    t.is((await x.get(record)).values.code, 'other');
    t.is(s.transport.callCount, 0);
    step.accept = 'local';
    const review = await s.request({
      action: 'connection-reconcile-plan',
      step,
    });
    if (review.status !== 'resolve') throw new Error('Review refused');
    t.is(
      (
        await s.request(
          { action: 'connection-reconcile-apply', step },
          review.review
        )
      ).status,
      'reconciled'
    );
    await s.worker().drain();
    t.deepEqual(JSON.parse(s.transport.firstCall.args[2]).values, {
      code: 'other',
      estimate: 8,
    });
    t.is((await x.progress())[0].state, 'current');
  });
  for (const rejected of [true, false])
    test(
      'record reconciliation handles scoped deletion ' +
        (rejected
          ? 'after provider conflict'
          : 'while an incoming update is pending'),
      async t => {
        const s = await fixture(t, true);
        s.profile.receive.fields.push('zone');
        s.link.receive.push('zone');
        const x = await paired(s);
        t.is(
          (
            await x.send(
              x.incoming(1, 'create', 1, {
                code: 'scoped',
                zone: 'north',
                estimate: 9,
              })
            )
          ).status,
          200
        );
        const [{ record }] = await x.progress();
        const event = x.incoming(2, 'update', 2, { estimate: 10 });
        if (!rejected) {
          await x.update(record, 12);
          t.is((await x.send(event)).status, 409);
        }
        const row = await x.get(record);
        const removal = await s.remove(s.a, record, row.version);
        if (removal.status !== 'review') throw new Error('No removal review');
        t.is(
          (await s.remove(s.a, record, row.version, removal.review)).status,
          'removed'
        );
        if (rejected) s.transport.resolves('conflict');
        await s.worker().drain();
        if (rejected) {
          t.is((await x.progress())[0].state, 'awaiting');
          t.deepEqual((await x.send(event)).body, {
            status: 'conflict',
            next: 3,
          });
        }
        const [item] = await x.progress();
        t.is(item.state, 'conflict');
        t.true(item.deletedLocally);
        const step = {
          id: s.id,
          record,
          token: item.token,
          change: 'update',
          deletedLocally: true,
          accept: 'remote',
        };
        t.deepEqual(
          await s.request({ action: 'connection-reconcile-plan', step }),
          { status: 'error', code: 'permission_denied' }
        );
        step.accept = 'local';
        const decision = await s.request({
          action: 'connection-reconcile-plan',
          step,
        });
        if (decision.status !== 'resolve')
          throw new Error('Missing local deletion choice');
        t.deepEqual(decision.decision.before, {});
        t.is(
          (
            await s.request(
              { action: 'connection-reconcile-apply', step },
              decision.review
            )
          ).status,
          'reconciled'
        );
        s.transport.resolves(true);
        await s.worker().drain();
        const [final] = await x.progress();
        t.is(final.state, 'removed');
        t.is(final.revision, 3);
        const request = JSON.parse(s.transport.lastCall.args[2]);
        t.deepEqual(request.values, {});
        t.is(request.binding.action, 'delete');
        const info = await s.db.$queryRaw<
          { position: number }[]
        >`SELECT 1 AS position FROM extension_records WHERE record_id=${record}::uuid`;
        t.is(info.length, 0);
      }
    );
  test('record reconciliation scopes H12 creates and rechecks guard fields, transitions and scope moves before checkpoint progress', async t => {
    const s = await checkpoints(t, true, true);
    const plan = (step: object) => s.read({ action: 'sync-plan', step });
    const seed = {
      ...s.first,
      binding: {
        ...s.first.binding,
        values: { ...s.first.binding.values, zone: 'north' },
      },
    };
    t.deepEqual(
      await plan({
        ...seed,
        binding: {
          ...seed.binding,
          values: { ...seed.binding.values, zone: 'closed' },
        },
      }),
      { status: 'error', code: 'permission_denied' }
    );
    t.is(await s.checkpoint(), null);
    const created = await s.advance(seed);
    if (!created.mapping) throw new Error('Unbound source');
    const edit = (values: object) => ({
      expected: created.point.version,
      cursor: 'next',
      binding: { action: 'update', ...created.mapping, values },
    });
    t.deepEqual(await plan(edit({ zone: 'closed' })), {
      status: 'error',
      code: 'permission_denied',
    });
    const blocked = await plan(edit({ phase: 'b' }));
    if (blocked.status !== 'invalid')
      throw new Error('Missing conditional refusal');
    t.true(
      blocked.issues.some(
        issue => issue.code === 'required' || issue.code === 'condition'
      )
    );
    t.deepEqual(await s.checkpoint(), created.point);
    const phase = await s.advance(edit({ phase: 'b', estimate: 9 }));
    const update = (values: object) => ({
      expected: phase.point.version,
      cursor: 'no-progress',
      binding: { action: 'update', ...phase.mapping, values },
    });
    const invalid = await plan(update({ phase: 'a' }));
    if (invalid.status !== 'invalid')
      throw new Error('Missing transition refusal');
    t.true(invalid.issues.some(issue => issue.code === 'transition'));
    const held = await s.preview(update({ estimate: 4 }));
    await s.enroll(s.enrolled.policyVersion, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', field: 'estimate', roles: ['author'] }],
      },
    });
    t.deepEqual(await s.publish(update({ estimate: 4 }), held), {
      status: 'error',
      code: 'stale',
    });
    t.deepEqual(await plan(update({ estimate: 4 })), {
      status: 'error',
      code: 'permission_denied',
    });
    t.deepEqual(await s.checkpoint(), phase.point);
  });
  test('record reconciliation Z05 withdraws an accepted but unacknowledged request before the next retry', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    const row = await s.writeRecord();
    const accepted = new Map<string, string>();
    s.transport.callsFake(async (_url, _headers, raw) => {
      const { eventId, id } = JSON.parse(raw);
      if (id !== row.id) return false;
      if (!accepted.has(eventId)) accepted.set(eventId, raw);
      return accepted.get(eventId) === raw;
    });
    const awaken = () => s.db.$executeRaw`UPDATE extension_record_deliveries
      SET available_at=clock_timestamp()
      WHERE workspace_id=${s.workspaceId} AND channel='request' AND state='pending'`;
    // Both workers lose the local acknowledgement after the destination
    // accepts the same payload. Only the destination deduplicates effects.
    await loseAcknowledgement(s);
    const [first] = (await s.log('send')).items;
    t.is(first.state, 'pending');
    t.is(first.attempts, 1);
    t.true(accepted.has(first.event));
    t.is(await awaken(), 1);
    await loseAcknowledgement(s);
    const [second] = (await s.log('send')).items;
    t.is(second.id, first.id);
    t.is(second.state, 'pending');
    t.is(second.attempts, 2);
    t.is(s.transport.callCount, 2);
    t.is(s.transport.secondCall.args[2], s.transport.firstCall.args[2]);
    t.is(accepted.size, 1);
    const stopped = await s.act({
      id: s.id,
      action: 'revoke',
      revision: x.connected.revision,
    });
    t.is(stopped.state, 'revoked');
    t.is(await awaken(), 1);
    await s.worker().drain();
    await s.worker().drain();
    const log = await s.log('send');
    t.is(log.items.length, 1);
    const [ended] = log.items;
    t.is(ended.id, first.id);
    t.is(ended.event, first.event);
    t.is(ended.state, 'revoked');
    t.is(ended.reason, 'stale');
    t.is(ended.attempts, 3);
    t.is(await awaken(), 0);
    t.is(s.transport.callCount, 2);
    t.false(
      JSON.stringify(log).includes('Worker lost after service acceptance')
    );
  });
  test('record reconciliation resumes after acceptance but before local acknowledgement using one remote idempotency key', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    const created = await s.writeRecord();
    const remote = new Map<string, string>();
    let accepted = 0;
    s.transport.callsFake(async (_url, _headers, raw) => {
      const key: string = JSON.parse(raw).eventId;
      if (remote.has(key)) return remote.get(key) === raw;
      remote.set(key, raw);
      accepted++;
      return true;
    });
    await loseAcknowledgement(s);
    t.is(accepted, 1);
    const [uncertain] = await x.progress();
    t.is(uncertain.state, 'awaiting');
    t.is(uncertain.revision, 0);
    t.is((await s.log('send')).items[0].state, 'pending');
    await s.db
      .$executeRaw`UPDATE extension_record_deliveries SET available_at=clock_timestamp()
      WHERE workspace_id=${s.workspaceId} AND channel='request' AND state='pending'`;
    await s.worker().drain();
    t.is(s.transport.callCount, 2);
    t.is(accepted, 1);
    t.is(remote.size, 1);
    const [pair] = await x.progress();
    t.is(pair.record, created.id);
    t.is(pair.revision, 1);
    t.is(pair.state, 'current');
    t.is((await s.log('send')).items[0].state, 'sent');
  });
  test('record reconciliation preserves remote precondition failure until the signed service version arrives', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    await x.send(
      x.incoming(1, 'create', 1, { code: 'remote-advanced', estimate: 7 })
    );
    const [{ record }] = await x.progress();
    s.transport.resolves('conflict');
    await x.update(record, 8);
    await s.worker().drain();
    t.is(s.transport.callCount, 1);
    t.is((await x.progress())[0].state, 'awaiting');
    t.is(
      (await x.send(x.incoming(2, 'update', 2, { estimate: 11 }))).status,
      409
    );
    t.is((await x.progress())[0].state, 'conflict');
    t.is((await x.get(record)).values.estimate, 8);
  });
  test('record reconciliation enforces explicit directional policy and current scope on every received placement', async t => {
    const s = await fixture(t, true);
    s.profile.receive.fields.push('zone');
    s.link.receive.push('zone');
    const x = await paired(s, ['create', 'update']);
    const create = (zone: string) =>
      x.incoming(1, 'create', 1, { zone, code: 'scoped', estimate: 12 });
    t.is((await x.send(create('closed'))).status, 403);
    t.is((await x.send(create('north'))).status, 200);
    const [before] = await x.progress();
    t.is(
      (await x.send(x.incoming(2, 'update', 2, { zone: 'closed' }))).status,
      403
    );
    t.is((await x.send(x.incoming(2, 'delete', 2, {}))).status, 403);
    t.deepEqual(await x.progress(), [before]);
    t.is(
      (await x.send(x.incoming(2, 'update', 2, { estimate: 15 }))).status,
      200
    );
    t.is((await x.get(before.record)).values.estimate, 15);
    const grant = await s.request({
      action: 'connection-plan',
      step: {
        ...s.link,
        sync: { receive: ['delete'], send: ['create'] },
        action: 'renew',
        revision: x.connected.revision,
      },
    });
    t.deepEqual(grant, { status: 'error', code: 'permission_denied' });
  });
  test('record reconciliation pins revisions, blocks out-of-order delete and does not echo signed writes', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    const first = x.incoming(1, 'create', 1, { code: 'remote', estimate: 7 });
    t.deepEqual((await x.send(first)).body, { status: 'accepted', next: 2 });
    const [pair] = await x.progress();
    t.is(pair.externalId, 'service-19');
    t.is(pair.state, 'current');
    t.is(pair.revision, 1);
    t.deepEqual((await x.send(first)).body, { status: 'duplicate', next: 2 });
    t.deepEqual((await x.send(x.incoming(2, 'delete', 3, {}))).body, {
      status: 'conflict',
      next: 2,
    });
    t.is((await x.get(pair.record)).values.estimate, 7);
    t.is(
      (await x.send(x.incoming(2, 'update', 2, { estimate: 11 }))).status,
      200
    );
    t.is((await x.get(pair.record)).values.estimate, 11);
    await s.worker().drain();
    t.is(s.transport.callCount, 0);
    t.is((await x.send(x.incoming(3, 'delete', 1, {}))).status, 409);
    t.is((await x.send(x.incoming(3, 'delete', 3, {}))).status, 200);
    const [removed] = await x.progress();
    t.is(removed.state, 'removed');
    t.is(removed.revision, 3);
    t.is(
      (await x.send(x.incoming(4, 'create', 4, { code: 'reused' }))).status,
      409
    );
    await s.worker().drain();
    t.is(s.transport.callCount, 0);
    const [{ total }] = await s.db.$queryRaw<
      { total: number }[]
    >`SELECT count(*)::int AS total FROM extension_records WHERE workspace_id=${s.workspaceId}`;
    t.is(total, 0);
  });
  test('record reconciliation sends a reviewed local create, update and deletion to one stable external identity', async t => {
    const s = await fixture(t);
    const x = await paired(s);
    const row = await s.writeRecord();
    await s.worker().drain();
    t.is(s.transport.callCount, 1);
    const next = await x.update(row.id, 18);
    t.is((await x.progress())[0].state, 'changed');
    await s.worker().drain();
    const review = await s.remove(s.a, row.id, next.version);
    if (review.status !== 'review') throw new Error('Missing deletion consent');
    t.is(
      (await s.remove(s.a, row.id, next.version, review.review)).status,
      'removed'
    );
    await s.worker().drain();
    t.is(s.transport.callCount, 3);
    for (const [index, action] of ['create', 'update', 'delete'].entries()) {
      const payload = JSON.parse(s.transport.getCall(index).args[2]);
      t.deepEqual(payload.binding, {
        externalId: row.id,
        revision: index + 1,
        action,
      });
      t.false('private' in payload.values);
    }
    t.is((await x.progress())[0].state, 'removed');
  });
  for (const accept of ['local', 'remote'])
    test(
      'record reconciliation preserves both simultaneous changes until a reviewed ' +
        accept +
        ' decision',
      async t => {
        const s = await fixture(t);
        const x = await paired(s);
        await x.send(x.incoming(1, 'create', 1, { code: 'pair', estimate: 1 }));
        const [{ record }] = await x.progress();
        await x.update(record, 12);
        const input = x.incoming(2, 'update', 2, { estimate: 53 });
        t.deepEqual((await x.send(input)).body, {
          status: 'conflict',
          next: 3,
        });
        t.deepEqual((await x.send(input)).body, {
          status: 'conflict',
          next: 3,
        });
        t.is((await x.get(record)).values.estimate, 12);
        await s.worker().drain();
        t.is(s.transport.callCount, 0);
        const [pending] = await x.progress();
        t.is(pending.state, 'conflict');
        const step = {
          id: s.id,
          record,
          token: pending.token,
          change: 'update',
          accept,
        };
        const decision = () =>
          s.request({ action: 'connection-reconcile-plan', step });
        const act = (review: unknown) =>
          s.request({ action: 'connection-reconcile-apply', step }, review);
        const preview = await decision();
        if (preview.status !== 'resolve')
          throw new Error('Conflict review refused');
        t.deepEqual(preview.decision.before, { estimate: 12 });
        t.deepEqual(preview.decision.after, { estimate: 53 });
        await x.update(record, 19);
        t.deepEqual(await act(preview.review), {
          status: 'error',
          code: 'stale',
        });
        const next = await decision();
        if (next.status !== 'resolve')
          throw new Error('Missing fresh approval');
        t.is((await act(next.review)).status, 'reconciled');
        t.is(
          (await x.get(record)).values.estimate,
          accept === 'local' ? 19 : 53
        );
        await s.worker().drain();
        t.is(s.transport.callCount, accept === 'local' ? 1 : 0);
        const [final] = await x.progress();
        t.is(final.state, 'current');
        t.is(final.revision, accept === 'local' ? 3 : 2);
      }
    );
  for (const alternate of [false, true])
    test(
      'record adapters authenticate and map ' +
        (alternate ? 'warehouse events' : 'register entries') +
        ' to one operation',
      async t => {
        const s = await fixture(t);
        const m = mapped(s, alternate);
        await s.write([m.profile]);
        const approved = await s.act(s.link);
        const row = alternate
          ? {
              arrival: { batch: 'supply-42', when: Date.now() },
              counter: 1,
              pallet: { barcode: 'mapped', weight: 5 },
              ignored: 'private',
            }
          : {
              message: createRetryKey(),
              info: { number: 1 },
              payload: { line: { name: 'mapped' } },
              cost: 5,
              irrelevant: 5,
            };
        const post = (params?: { time?: number; signature?: string }) =>
          m.post(approved.revision, row, params);
        t.is((await post({ time: Date.now() - 400000 })).status, 401);
        t.is((await post({ signature: 'wrong' })).status, 401);
        const accepted = await post();
        t.is(accepted.status, 202);
        t.deepEqual(accepted.body, { decision: 'accepted', resume: 2 });
        t.deepEqual((await post()).body, { decision: 'duplicate', resume: 2 });
        const rows = await s.db.$queryRaw<
          { fields: object }[]
        >`SELECT fields FROM extension_records WHERE workspace_id=${s.workspaceId}`;
        t.deepEqual(rows, [{ fields: { code: 'mapped', estimate: 5 } }]);
        for (const key of [
          s.profile.receive.key,
          s.profile.send.key,
          s.profile.send.url,
        ]) {
          t.false(
            JSON.stringify([approved, accepted.body, await s.state()]).includes(
              key
            )
          );
        }
        await s.saveRoute(s.outgoing());
        const created = await s.writeRecord({ estimate: 12 });
        await s.worker().drain();
        t.is(s.transport.callCount, 1);
        const [url, headers, raw] = s.transport.firstCall.args;
        t.true(url === s.profile.send.url);
        const body = JSON.parse(raw);
        t.is(body.object, created.id);
        t.deepEqual(body.result, { value: 12 });
        t.is(body.meta.action, 'create');
        t.deepEqual(Object.keys(body).sort(), ['meta', 'object', 'result']);
        t.false(raw.includes('classified'));
        t.true(
          headers[m.signature.signature] ===
            m.sign(raw, approved.revision, headers[m.signature.timestamp], true)
        );
        t.is(headers[m.signature.revision], approved.revision);
      }
    );
  test('record adapters bind approval to private maps and reject aliases, unsafe paths and unsupported profiles', async t => {
    const s = await fixture(t);
    const m = mapped(s, true);
    await s.write([m.profile]);
    const grant = await s.plan(s.link);
    const adapter = m.profile.receive.adapter;
    for (const overrides of [
      { eventId: adapter.sequence },
      { eventId: ['constructor'] },
      { sequence: ['pallet'] },
      { fields: adapter.fields.slice(1) },
      { fields: [adapter.fields[0], { field: 'private', path: ['private'] }] },
      { signature: { ...adapter.signature, algorithm: 'unsupported' } },
      { signature: { ...adapter.signature, revision: 'authorization' } },
      {
        signature: {
          ...adapter.signature,
          revision: adapter.signature.timestamp,
        },
      },
    ]) {
      await s.write([
        {
          ...m.profile,
          receive: {
            ...m.profile.receive,
            adapter: { ...adapter, ...overrides },
          },
        },
      ]);
      t.deepEqual(await s.request({ action: 'connection-available' }), {
        status: 'error',
        code: 'unavailable',
      });
    }
    await s.write([mapped(s, false).profile]);
    t.deepEqual(await s.apply(s.link, grant.review), {
      status: 'error',
      code: 'stale',
    });
  });
  test('record adapters retain native signed receipts independently of mapping support', async t => {
    const s = await fixture(t);
    const item = await s.act(s.link);
    const input = {
      eventId: createRetryKey(),
      sequence: 1,
      values: { code: 'native', estimate: 7 },
    };
    t.deepEqual((await s.post(item.revision, input)).body, {
      status: 'accepted',
      next: 2,
    });
    t.deepEqual((await s.post(item.revision, input)).body, {
      status: 'duplicate',
      next: 2,
    });
    t.is((await s.state()).next, 2);
  });
}
