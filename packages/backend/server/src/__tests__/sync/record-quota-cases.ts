import { randomUUID } from 'node:crypto';

import ava from 'ava';

import { claimJob, scheduleDue } from '../../core/extensions/record-job-queue';
import { applyQuota, operatorQuota } from '../../core/extensions/record-quota';
import type { jobFixture, recordFixture } from './gateway.spec';

const limit = { status: 'error', code: 'limit' } as const;
const denied = { status: 'error', code: 'permission_denied' } as const;

async function usage(s: Awaited<ReturnType<typeof recordFixture>>) {
  const result = await s.query(s.a, {}, 'quotas');
  if (result.status !== 'quotas' || !result.report.usage)
    throw new Error('Missing authorized usage');
  return result.report.usage;
}

const test = ava.serial;
export function registerQuotaCases(
  fixture: typeof recordFixture,
  jobs?: typeof jobFixture
) {
  test('record queries X17 reject malformed operator settings and preserve stricter allocations', t => {
    const operator = operatorQuota(
      JSON.stringify({ rows: 40, attemptsPerDay: 12, queriesPerDay: 0 })
    );
    t.is(applyQuota({ rows: 20 }, operator).rows, 20);
    t.is(applyQuota({ rows: 60 }, operator).rows, 40);
    t.is(applyQuota(undefined, operator).attemptsPerDay, 12);
    t.is(applyQuota({ queriesPerDay: 1 }, operator).queriesPerDay, 0);
    for (const input of [
      '{',
      '{"rows":500001}',
      '{"rowBytes":4294967297}',
      '{"writes":1000001}',
      '{"receipts":1000001}',
      '{"writes":-1}',
      '{"receipts":1.5}',
      '{"historyDays":0}',
      '{"historyDays":7,"historyMinDays":8}',
      '{"workspaceSchedules":513}',
      '{"workspaceJobsPerDay":8193}',
      '{"fileSize":262144001}',
      '{"files":4097}',
      '{"fileBytes":107374182401}',
      '{"workspaceFileBytes":107374182401}',
      '{"jobs":10}',
      '{"schedules":2.5}',
      '{"queriesPerDay":-1}',
      '{"pageSize":0}',
    ]) {
      t.throws(() => operatorQuota(input), {
        message: 'Invalid AFFINE_RECORD_QUOTAS settings',
      });
    }
  });

  test('record queries X17 enforce concurrent row, byte and file limits while permitting authorized cleanup after reductions', async t => {
    const s = await fixture(t, true);
    const limits = { rows: 2, rowBytes: 100, files: 1, fileBytes: 4 };
    const grant = await s.enroll(null, { policy: { ...s.policy, limits } });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const writes = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        s.run(
          i % 2 ? s.a : s.other,
          s.save(randomUUID(), { code: 'larger-' + i })
        )
      )
    );
    const saved = writes.flatMap(r => (r.status === 'ok' ? [r.record] : []));
    t.is(saved.length, 2);
    t.is(
      writes.filter(r => r.status === 'error' && r.code === 'limit').length,
      4
    );
    const [row] = saved;
    t.deepEqual(
      await s.run(s.a, s.save(row.id, { code: 'w'.repeat(100) }, row.version)),
      limit
    );
    const stage = {
      action: 'stage',
      id: row.id,
      field: 'asset',
      mime: 'text/plain',
      bytes: Buffer.from('1234').toString('base64'),
    };
    t.deepEqual(
      await s.file(s.a, {
        ...stage,
        bytes: Buffer.from('12345').toString('base64'),
      }),
      limit
    );
    const files = await Promise.all([
      s.file(s.a, stage),
      s.file(s.other, stage),
    ]);
    t.is(files.filter(file => file.status === 'staged').length, 1);
    t.is(
      files.filter(file => file.status === 'error' && file.code === 'limit')
        .length,
      1
    );
    const before = await usage(s);
    t.is(before.rows, 2);
    t.true(before.rowBytes > 0);
    t.is(before.files, 1);
    t.is(before.fileBytes, 4);
    await s.enroll(grant.policyVersion, {
      policy: {
        ...s.policy,
        limits: { rows: 0, rowBytes: 0, files: 0, fileBytes: 0 },
      },
    });
    const over = await s.query(s.a);
    if (over.status !== 'page')
      throw new Error('Rows unreadable after quota reduction');
    t.is(over.total, 2);
    t.deepEqual(
      await s.run(s.a, s.save(row.id, { code: 'larger-again' }, row.version)),
      limit
    );
    const reduced = await s.run(
      s.a,
      s.save(row.id, { code: 'x' }, row.version)
    );
    if (reduced.status !== 'ok') throw new Error('Cannot shrink existing data');
    t.true((await usage(s)).rowBytes < before.rowBytes);
    const review = await s.remove(s.a, row.id, reduced.record.version);
    if (review.status !== 'review') throw new Error('Cannot review cleanup');
    t.is(
      (await s.remove(s.a, row.id, reduced.record.version, review.review))
        .status,
      'removed'
    );
    t.is((await usage(s)).rows, 1);
    t.deepEqual(await s.run(s.a, s.save(randomUUID(), { code: 'new' })), limit);
  });

  test('record queries X17 daily pages are shared across clients, survive policy changes and reset at UTC midnight', async t => {
    const s = await fixture(t);
    const grant = await s.enroll(null, {
      policy: { ...s.policy, limits: { queriesPerDay: 3, pageSize: 1 } },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    for (const code of ['a', 'b'])
      t.is((await s.run(s.a, s.save(randomUUID(), { code }))).status, 'ok');
    t.deepEqual(await s.query(s.a, { first: 2 }), limit);
    const response = await s.query(s.b, {}, 'quotas');
    if (response.status !== 'quotas') throw new Error('Missing reader limits');
    t.is(response.report.usage, undefined);
    t.is(response.report.limits.pageSize, 1);
    t.is(response.report.resetsAt % 86400000, 0);
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) => s.query([s.a, s.other, s.b][i % 3]))
    );
    const admitted = results.filter(page => page.status === 'page');
    t.is(admitted.length, 3);
    t.true(admitted.every(page => page.items.length === 1 && !!page.next));
    t.is(
      results.filter(r => r.status === 'error' && r.code === 'limit').length,
      5
    );
    t.is((await usage(s)).queriesToday, 3);
    await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { queriesPerDay: 2 } },
    });
    t.deepEqual(await s.query(s.other), limit);
    t.is((await usage(s)).queriesToday, 3);
    await s.db
      .$executeRaw`UPDATE extension_quota_days SET day=day-1 WHERE workspace_id=${s.workspaceId}`;
    t.is((await s.query(s.a)).status, 'page');
    t.is((await usage(s)).queriesToday, 1);
  });

  test('record queries X20 offline authorization is opt-in, bound to role expiry and limited to visible approved scalar fields', async t => {
    const s = await fixture(t);
    const grant = await s.enroll();
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const hidden = randomUUID();
    const id = randomUUID();
    for (const record of [hidden, id]) {
      t.is(
        (
          await s.run(
            s.a,
            s.save(record, { code: record, estimate: 10, private: 'for owner' })
          )
        ).status,
        'ok'
      );
    }
    t.deepEqual(await s.query(s.a, {}, 'cache'), denied);
    const expiresAt = Date.now() + 60_000;
    const policy = {
      ...s.policy,
      offline: [{ type: 'entry', fields: ['code', 'private'], seconds: 120 }],
      bindings: s.policy.bindings.map(b =>
        b.native === 'editor' ? { ...b, expiresAt } : b
      ),
      restrictions: [{ type: 'entry', record: hidden, roles: ['owner'] }],
    };
    const issued = await s.enroll(grant.policyVersion, { policy });
    const reader = await s.query(s.b, {}, 'cache');
    if (reader.status !== 'cached') throw new Error('Missing approved cache');
    t.true(reader.validFor > 0 && reader.validFor <= 60_000);
    t.is(reader.items.length, 1);
    const [item] = reader.items;
    t.is(item.id, id);
    t.deepEqual(Object.keys(item).sort(), [
      'id',
      'schemaVersion',
      'type',
      'values',
      'version',
    ]);
    t.deepEqual(item.values, { code: id });
    t.deepEqual(
      await s.query(s.b, { sort: { by: 'estimate', dir: 'asc' } }, 'cache'),
      denied
    );
    t.deepEqual(await s.query(s.b, { measure: 'estimate' }, 'cache'), denied);
    const owner = await s.query(s.a, {}, 'cache');
    if (owner.status !== 'cached')
      throw new Error('Owner authorization unavailable');
    t.is(owner.items.length, 2);
    t.true(
      owner.items.every(
        r => r.values.private === 'for owner' && r.values.estimate === undefined
      )
    );
    await s.enroll(issued.policyVersion, { policy: s.policy });
    t.deepEqual(await s.query(s.b, {}, 'cache'), denied);
  });

  if (!jobs) return;

  test('record queries X17 resurrecting a failed batch rechecks capacity at approval and commit', async t => {
    const s = await jobs(t);
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, limits: { schedules: 1 } },
    });
    const batch = await s.runChange(
      s.schedule([], {
        attempts: 1,
        batch: {
          size: 1,
          changes: [
            { action: 'create', id: randomUUID(), values: { code: 'first' } },
            { action: 'create', id: randomUUID(), values: { code: 'second' } },
          ],
        },
      })
    );
    t.true(await scheduleDue(s.db));
    const hold = await s.claim();
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=now()-interval '1 minute' WHERE id=${hold.job}::uuid`;
    t.is(await claimJob(s.db), null);
    t.is((await usage(s)).schedules, 0);
    const retry = {
      kind: 'retry',
      job: hold.job,
      id: batch.id,
      revision: batch.revision,
    };
    const plan = await s.reviewJob(retry);
    if (plan.status !== 'review') throw new Error('Missing retry review');
    const active = await s.runChange(
      s.schedule([{ kind: 'create', values: { code: 'fills-last' } }])
    );
    t.deepEqual(await s.applyJob(retry, plan.review), limit);
    t.deepEqual(await s.reviewJob(retry), limit);
    t.is((await usage(s)).schedules, 1);
    await s.runChange({
      kind: 'cancel',
      id: active.id,
      revision: active.revision,
    });
    t.is((await s.runChange(retry)).state, 'active');
    await s.worker().drain();
    const counts = await usage(s);
    t.is(counts.schedules, 0);
    t.is(counts.jobsToday, 1);
    t.is(counts.attemptsToday, 3);
  });

  test('record queries X17 an empty restricted scope never exposes cross-scope or day totals', async t => {
    const s = await jobs(t, false, true);
    const first = await s.query(s.a, {}, 'quotas');
    if (first.status !== 'quotas') throw new Error('No limits');
    t.is(first.report.usage, undefined);
    t.is(first.report.limits.pageSize, 50);
    const policy = {
      ...s.policy,
      scopes: [
        { key: 'north', bindings: [{ role: 'owner', native: 'admin' }] },
        { key: 'closed', bindings: [{ role: 'owner', native: 'admin' }] },
      ],
    };
    await s.enroll(s.enrollment.policyVersion, { policy });
    t.is((await usage(s)).rows, 0);
  });

  test('record queries X17 simultaneous cron admissions and claims respect hard caps without starving another workspace', async t => {
    const s = await jobs(t);
    const policy = {
      ...s.policy,
      limits: { schedules: 3, jobsPerDay: 2, attemptsPerDay: 1 },
    };
    const granted = await s.enroll(s.enrollment.policyVersion, { policy });
    const plans = Array.from({ length: 5 }, (_, i) =>
      s.schedule([{ kind: 'create', values: { code: 'quota-' + i } }])
    );
    const reviews = await Promise.all(plans.map(change => s.reviewJob(change)));
    const replies = await Promise.all(
      reviews.map((reply, i) => {
        if (reply.status !== 'review')
          throw new Error('Review refused before admission');
        return s.applyJob(plans[i], reply.review);
      })
    );
    t.is(replies.filter(r => r.status === 'saved').length, 3);
    t.is(
      replies.filter(r => r.status === 'error' && r.code === 'limit').length,
      2
    );
    t.is((await usage(s)).schedules, 3);
    await Promise.all(Array.from({ length: 5 }, () => scheduleDue(s.db)));
    t.false(await scheduleDue(s.db));
    const claims = await Promise.all(
      Array.from({ length: 4 }, () => claimJob(s.db))
    );
    t.is(claims.filter(Boolean).length, 1);
    t.is(await claimJob(s.db), undefined);
    const counters = await usage(s);
    t.is(counters.jobsToday, 2);
    t.is(counters.attemptsToday, 1);
    const other = await jobs(t);
    const scheduled = await other.runChange(
      other.schedule([{ kind: 'create', values: { code: 'separate' } }])
    );
    t.true(await scheduleDue(other.db));
    const isolated = await other.claim();
    t.is(isolated.schedule, scheduled.id);
    await other.worker().execute(isolated);
    t.is((await usage(other)).rows, 1);
    await s.enroll(granted.policyVersion, {
      policy: {
        ...s.policy,
        limits: { schedules: 0, jobsPerDay: 0, attemptsPerDay: 0 },
      },
    });
    const available = await s.jobCall(s.a, { action: 'schedules', first: 12 });
    if (available.status !== 'schedules') throw new Error('Missing schedules');
    const active = available.items.find(r => r.state === 'active');
    if (!active) throw new Error('Missing remaining schedule');
    t.is(
      (
        await s.runChange({
          kind: 'cancel',
          id: active.id,
          revision: active.revision,
        })
      ).state,
      'cancelled'
    );
    t.is((await usage(s)).schedules, 0);
  });

  test('record queries X17 an exhausted event budget leaves the next event pending and preserves retry accounting', async t => {
    const s = await jobs(t);
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, limits: { jobsPerDay: 1, attemptsPerDay: 0 } },
    });
    const plan = await s.runChange(
      s.schedule([{ kind: 'updateEvent', values: { phase: 'b' } }], {
        trigger: { actions: ['create'], fields: ['phase'] },
      })
    );
    for (const code of ['event-1', 'event-2'])
      t.is(
        (await s.run(s.a, s.save(randomUUID(), { code, phase: 'a' }))).status,
        'ok'
      );
    await Promise.all([s.worker().drain(), s.worker().drain()]);
    const { items } = await s.runs(plan.id);
    t.is(items.length, 1);
    t.is(items[0].state, 'waiting');
    t.is((await usage(s)).jobsToday, 1);
    t.is((await usage(s)).attemptsToday, 0);
    await s.db
      .$executeRaw`UPDATE extension_quota_days SET day=day-1 WHERE workspace_id=${s.workspaceId}`;
    await s.worker().drain();
    const queued = await s.runs(plan.id);
    t.is(queued.items.length, 2);
    t.is(new Set(queued.items.map(r => r.id)).size, 2);
    t.is((await usage(s)).jobsToday, 1);
    t.is((await usage(s)).attemptsToday, 0);
  });
}
