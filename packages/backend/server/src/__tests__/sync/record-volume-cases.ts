import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import { recordQuotaReport } from '@affine/realtime/record-quota';
import ava from 'ava';

import { expireRecordHistory } from '../../core/extensions/record-events';
import {
  applyQuota,
  ceiling,
  operatorQuota,
} from '../../core/extensions/record-quota';
import type { recordFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof recordFixture>>;
const test = ava.serial;
const limit = { status: 'error', code: 'limit' } as const;

const create = (code: string) => ({
  id: randomUUID(),
  type: 'entry',
  version: 1,
  values: { code },
});
const plan = (...labels: string[]) => ({
  retryKey: createRetryKey(),
  operations: labels.map(create),
});

async function usage(s: Fixture) {
  const result = await s.query(s.a, { capacity: true }, 'quotas');
  if (result.status !== 'quotas') throw new Error('Missing quota response');
  const report = recordQuotaReport.parse(result.report);
  if (!report.usage) throw new Error('Missing authorized usage');
  return report.usage;
}

export function registerVolumeCases(fixture: typeof recordFixture) {
  test('record volume enforces separate operator and policy ceilings', t => {
    const defaults = operatorQuota();
    const settings = {
      rows: 500000,
      rowBytes: 4294967296,
      writes: 1000000,
      receipts: 1000000,
    };
    const high = operatorQuota(JSON.stringify(settings));
    t.is(defaults.writes, 50000);
    t.is(defaults.receipts, 50000);
    for (const field of Object.keys(settings) as (keyof typeof settings)[]) {
      t.is(high[field], settings[field]);
      t.is(applyQuota(settings, defaults)[field], defaults[field]);
      t.is(applyQuota({ [field]: 0 }, high)[field], 0);
      t.throws(() =>
        operatorQuota(JSON.stringify({ [field]: settings[field] + 1 }))
      );
    }
  });

  test('record volume rolls back previews and rejects competing clients at the last receipt', async t => {
    const s = await fixture(t);
    const { workspaceId: w } = s.scope;
    await s.enroll(null, {
      policy: { ...s.policy, limits: { writes: 1, receipts: 1 } },
    });
    await s.run(s.a, s.prepare);
    const stamp = async () =>
      (
        await s.db.$queryRaw<{ value: string }[]>`
      SELECT change_stamp AS value FROM extension_record_types WHERE workspace_id=${w}`
      )[0].value;
    const start = await stamp();
    const preview = (transaction: ReturnType<typeof plan>, client = s.a) =>
      s.transaction(client, { action: 'plan', transaction });
    const excess = await preview(plan('one', 'two'));
    t.like(excess, { status: 'rejected', index: 1, code: 'limit' });
    const clients = [s.a, s.other],
      plans = [plan('first'), plan('second')];
    const tokens = await Promise.all(
      plans.map(async (p, i) => {
        const result = await preview(p, clients[i]);
        if (result.status !== 'review') throw new Error('Missing review');
        return result.review;
      })
    );
    t.like(await usage(s), { rows: 0, rowBytes: 0, writes: 0, receipts: 0 });
    t.is(await stamp(), start);
    const results = await Promise.all(
      plans.map((transaction, i) =>
        s.transaction(clients[i], { action: 'commit', transaction }, tokens[i])
      )
    );
    const winner = results.findIndex(r => r.status === 'committed');
    if (winner < 0) throw new Error('Neither commit succeeded');
    t.deepEqual(results[1 - winner], limit);
    t.deepEqual(await preview(plans[winner]), results[winner]);
    t.not(await stamp(), start);
    t.like(await usage(s), { rows: 1, writes: 1, receipts: 1 });
    const row = plans[winner].operations[0];
    const saved = await s.run(s.a, { action: 'get', id: row.id });
    if (saved.status !== 'ok') throw new Error('Missing row');
    t.is(
      (await s.run(s.a, s.save(row.id, row.values, saved.record.version)))
        .status,
      'ok'
    );
    t.deepEqual(
      await s.run(s.other, s.save(randomUUID(), { code: 'blocked' })),
      limit
    );
    const restricted = await s.query(s.b, { capacity: true }, 'quotas');
    if (restricted.status !== 'quotas')
      throw new Error('Missing private quota response');
    t.is(restricted.report.usage, undefined);
    await s.db
      .$executeRaw`UPDATE extension_record_event_days SET day=day-30 WHERE workspace_id=${w}`;
    t.deepEqual(
      await s.run(s.a, s.save(randomUUID(), { code: 'yesterday' })),
      limit
    );
    await s.db
      .$executeRaw`UPDATE extension_record_event_days SET day=day-1 WHERE workspace_id=${w}`;
    t.like(await usage(s), { writes: 0, receipts: 1 });
    t.deepEqual(await preview(plan('no-receipt-space')), limit);

    // Leave more than two request cleanup batches. A stopped worker must
    // neither block admission nor let the transaction delete an entire backlog.
    await s.db
      .$executeRaw`UPDATE extension_record_receipts SET recorded_at=now()-interval '32 days' WHERE workspace_id=${w}`;
    await s.db.$executeRaw`INSERT INTO extension_record_receipts
      SELECT workspace_id,extension_id,account_id,gen_random_uuid(),request_hash,policy_version,generation,
        gen_random_uuid(),affected,outcome,recorded_at FROM extension_record_receipts,generate_series(1,96)
      WHERE workspace_id=${w}`;
    const retained = async () =>
      (
        await s.db.$queryRaw<{ value: number }[]>`
      SELECT retained::int AS value FROM extension_record_receipt_usage WHERE workspace_id=${w}`
      )[0].value;
    t.is(await retained(), 97);
    t.like(await usage(s), { writes: 0, receipts: 0 });
    const next = plan('after-expiry');
    const review = await preview(next);
    if (review.status !== 'review')
      throw new Error('Expired receipts consumed capacity');
    t.is(await retained(), 65);
    const result = await s.transaction(
      s.a,
      { action: 'commit', transaction: next },
      review.review
    );
    t.is(result.status, 'committed');
    t.is(await retained(), 34);
    t.deepEqual(await preview(plan('still-full')), limit);
    await s.db.$transaction(tx => expireRecordHistory(tx));
    t.is(await retained(), 1);
    t.deepEqual(await preview(next), result);
    t.like(await usage(s), { rows: 2, writes: 1, receipts: 1 });
  });

  test('record volume uses only readable flat scopes for paging, fields, totals and counters', async t => {
    const s = await fixture(t);
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f => ({ ...f, unique: false })),
        { key: 'zone', kind: 'text', required: true },
      ],
      scope: { field: 'zone', counters: [{ key: 'number', maximum: 100 }] },
    });
    const owner = { native: 'admin', role: 'owner' };
    const editor = { accountId: s.member.user.id, role: 'author' };
    const reader = { ...editor, role: 'reader' };
    const policy = {
      ...s.policy,
      bindings: [owner, editor, reader],
      scopes: [
        {
          key: 'north',
          bindings: [owner, editor],
          counterReaders: [
            { type: 'entry', counter: 'number', roles: ['author'] },
          ],
        },
        { key: 'east', bindings: [owner, reader] },
        ...Array.from({ length: 8 }, (_, i) => ({
          key: 'closed' + i,
          bindings: [owner],
        })),
      ],
      restrictions: [
        { type: 'entry', field: 'estimate', roles: ['owner', 'author'] },
      ],
    };
    const approved = await s.enroll(null, { policy, definitions: [s.schema] });
    await s.run(s.a, s.prepare);
    const save = async (zone: string, estimate: number) => {
      const row = await s.run(
        s.a,
        s.save(randomUUID(), {
          zone,
          code: String(estimate),
          phase: 'a',
          estimate,
          private: 'secret',
        })
      );
      if (row.status !== 'ok') throw new Error('Missing scoped row');
      return row.record;
    };
    const north = await save('north', 2);
    await save('north', 3);
    const east = await save('east', 11);
    const hidden = await save('closed1', 77);
    const list = async (q: object, client = s.b) => {
      const page = await s.query(client, q);
      if (page.status !== 'page')
        throw new Error('Missing scoped page ' + JSON.stringify(page));
      return page;
    };
    const all = await list({}, s.a);
    const single = await s.run(s.b, { action: 'get', id: north.id });
    if (single.status !== 'ok') throw new Error('Expected assigned record');
    t.deepEqual(single.record.counters, north.counters);
    t.false(Object.hasOwn(single.record.values, 'private'));
    t.like(await s.run(s.b, { action: 'get', id: hidden.id }), {
      status: 'error',
      code: 'permission_denied',
    });
    const usage = await s.query(s.b, { capacity: true }, 'quotas');
    if (usage.status !== 'quotas') throw new Error('No quota reply');
    t.is(usage.report.usage, undefined);
    const report = async () => {
      const result = await s.query(s.a, { capacity: true }, 'quotas');
      if (result.status !== 'quotas') throw new Error('Missing owner quotas');
      return recordQuotaReport.parse(result.report);
    };
    t.like(await report(), { usage: { rows: 4 }, history: { events: 4 } });
    t.is(all.total, 4);
    t.deepEqual(
      all.items.find(item => item.id === north.id)?.counters,
      north.counters
    );
    const first = await list({ first: 1 });
    t.is(first.total, 3);
    t.truthy(first.next);
    const update = await s.run(
      s.a,
      s.save(hidden.id, { estimate: 90 }, hidden.version)
    );
    t.is(update.status, 'ok');
    t.like(await report(), { usage: { rows: 4 }, history: { events: 5 } });
    const next = await list({ after: first.next });
    t.is(next.snapshot, first.snapshot);
    const combined = [...first.items, ...next.items];
    t.false(
      combined.some(
        item => item.id === hidden.id || item.sequence || item.values.private
      )
    );
    t.is(
      combined.find(item => item.id === east.id)?.values.estimate,
      undefined
    );
    t.is(combined.find(item => item.id === east.id)?.counters, undefined);
    t.is(combined.find(item => item.id === north.id)?.values.estimate, 2);
    t.deepEqual(
      combined.find(item => item.id === north.id)?.counters,
      north.counters
    );
    const measured = await list({
      measure: 'estimate',
      groupBy: 'phase',
      filters: [{ field: 'phase', op: 'eq', value: 'a' }],
    });
    t.is(measured.total, 2);
    t.is(measured.measures?.sum, 5);
    t.is(measured.groups?.[0].count, 2);
    const sorted = await list({ sort: { by: 'estimate', dir: 'desc' } });
    t.deepEqual(
      sorted.items.map(row => row.values.estimate),
      [3, 2]
    );
    t.is(
      (await list({ filters: [{ field: 'zone', op: 'eq', value: 'closed1' }] }))
        .total,
      0
    );
    t.deepEqual(
      await s.query(s.b, { search: { fields: ['private'], text: 'secret' } }),
      { status: 'error', code: 'permission_denied' }
    );
    await s.enroll(approved.policyVersion, {
      policy: {
        ...policy,
        restrictions: [
          ...policy.restrictions,
          { type: 'entry', record: north.id, roles: ['owner'] },
        ],
      },
      definitions: [s.schema],
    });
    t.deepEqual(await s.query(s.b, { after: first.next }), {
      status: 'error',
      code: 'stale',
    });
    const narrowed = await list({ measure: 'estimate' });
    t.is(narrowed.total, 1);
    t.is(narrowed.measures?.sum, 3);
  });

  test('record volume counts each row in a batch and preserves usage after a policy reduction', async t => {
    const s = await fixture(t);
    const auth = await s.enroll(null, {
      policy: { ...s.policy, limits: { rows: 2, writes: 2, receipts: 1 } },
    });
    await s.run(s.a, s.prepare);
    const transaction = plan('left', 'right');
    const preview = await s.transaction(s.a, { action: 'plan', transaction });
    if (preview.status !== 'review') throw new Error('Missing preview');
    const committed = await s.transaction(
      s.a,
      { action: 'commit', transaction },
      preview.review
    );
    t.is(committed.status, 'committed');
    t.like(await usage(s), { rows: 2, writes: 2, receipts: 1 });
    await s.enroll(auth.policyVersion, {
      policy: { ...s.policy, limits: { rows: 1, writes: 0, receipts: 0 } },
    });
    t.like(await usage(s), { rows: 2, writes: 2, receipts: 1 });
    t.deepEqual(
      await s.transaction(s.a, { action: 'plan', transaction: plan('extra') }),
      limit
    );
    const id = transaction.operations[0].id;
    const current = await s.run(s.a, { action: 'get', id });
    if (current.status !== 'ok') throw new Error('Lowering limits hid the row');
    t.deepEqual(
      await s.run(s.a, s.save(id, { code: 'changed' }, current.record.version)),
      limit
    );
  });

  if (
    ceiling.rowBytes < 4294967296 ||
    ceiling.writes < 1000000 ||
    ceiling.receipts < 1000000
  )
    return;
  test('record volume reports 64-bit byte counts and admits the last write above the old ceilings', async t => {
    const s = await fixture(t);
    const { workspaceId: w, extensionId: e } = s.scope;
    await s.enroll();
    await s.run(s.a, s.prepare);
    // Deliberately synthetic byte counter to check the wire at the exact
    // boundary without requiring a multi-gigabyte fixture in the unit suite.
    await s.db
      .$executeRaw`UPDATE extension_record_types SET size_bytes=4294967296-octet_length('{"code": "last"}')
      WHERE workspace_id=${w}`;
    await s.db.$executeRaw`INSERT INTO extension_record_event_days VALUES
      (${w},${e},(now() AT TIME ZONE 'UTC')::date,999999)`;
    t.is(
      (await s.run(s.a, s.save(randomUUID(), { code: 'last' }))).status,
      'ok'
    );
    t.like(await usage(s), { rowBytes: 4294967296, writes: 1000000 });
    await s.db
      .$executeRaw`UPDATE extension_record_types SET size_bytes=0 WHERE workspace_id=${w}`;
    t.deepEqual(
      await s.run(s.a, s.save(randomUUID(), { code: 'too-many-writes' })),
      limit
    );
    await s.db
      .$executeRaw`UPDATE extension_record_event_days SET writes=0 WHERE workspace_id=${w}`;
    await s.db
      .$executeRaw`UPDATE extension_record_types SET size_bytes=4294967296 WHERE workspace_id=${w}`;
    t.deepEqual(
      await s.run(s.a, s.save(randomUUID(), { code: 'too-many-bytes' })),
      limit
    );
  });
}
