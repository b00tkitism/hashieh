import { randomUUID } from 'node:crypto';

import { page } from '@affine/realtime/record-query';
import {
  recordQuotaReport,
  standardQuota,
} from '@affine/realtime/record-quota';
import ava from 'ava';

import { expireRecordHistory } from '../../core/extensions/record-events';
import { claimJob, scheduleDue } from '../../core/extensions/record-job-queue';
import {
  applyQuota,
  ceiling,
  operatorQuota,
} from '../../core/extensions/record-quota';
import type { jobFixture, recordFixture } from './gateway.spec';
import { registerChainCases } from './record-chain-cases';
import { registerObjectCases } from './record-object-cases';
import { registerRetentionCases } from './record-retention-cases';
import { registerVolumeCases } from './record-volume-cases';

type Fixture = Awaited<ReturnType<typeof recordFixture>>;
const test = ava.serial;
const limit = { status: 'error', code: 'limit' } as const;

async function report(s: Fixture, client = s.a) {
  const result = await s.query(client, { capacity: true }, 'quotas');
  if (result.status !== 'quotas') throw new Error('No capacity response');
  return recordQuotaReport.parse(result.report);
}

async function populate(
  s: Fixture,
  total: number,
  padding: number,
  scoped: boolean
) {
  // Populate the baseline with valid synthetic rows and matching sequence,
  // uniqueness and size counters. Exercise all boundary writes over RPC.
  const { workspaceId: w, extensionId: e, accountId: a } = s.scope;
  const started = performance.now();
  await s.db.$transaction(
    async tx => {
      await tx.$executeRaw`INSERT INTO extension_records
        (workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by,created_at,updated_at)
        SELECT ${w},${e},'entry',gen_random_uuid(),gen_random_uuid(),i,
          jsonb_build_object('code','row-'||i,'phase',CASE WHEN i%2=0 THEN 'a' ELSE 'b' END,
            'estimate',i,'private',repeat('界',${padding}::int)) ||
            CASE WHEN ${scoped} THEN jsonb_build_object('zone','closed') ELSE '{}'::jsonb END,${a},${a},now(),now()
        FROM generate_series(1,${total}::int) i`;
      // A previous case can leave statistics for an empty table. This fixture
      // inserts every row in one transaction, before autovacuum can see them.
      // Let the foreign key checks plan against the populated parent table.
      await tx.$executeRaw`ANALYZE extension_records`;
      await tx.$executeRaw`INSERT INTO extension_record_unique
        (workspace_id,extension_id,type_id,record_id,field_id,value)
        SELECT workspace_id,extension_id,type_id,record_id,'code',(fields->'code')::text
          FROM extension_records WHERE workspace_id=${w} AND extension_id=${e} AND type_id='entry'`;
      await tx.$executeRaw`UPDATE extension_record_types SET issued=${total},size_bytes=(
        SELECT sum(octet_length(fields::text)) FROM extension_records
        WHERE workspace_id=${w} AND extension_id=${e} AND type_id='entry'
        ) WHERE workspace_id=${w} AND extension_id=${e} AND type_id='entry'`;
    },
    { timeout: 30000 }
  );
  return performance.now() - started;
}

export function registerCapacityCases(
  fixture: typeof recordFixture,
  jobs: typeof jobFixture
) {
  registerVolumeCases(fixture);
  registerObjectCases(fixture);
  registerChainCases(jobs);
  registerRetentionCases(fixture, jobs);
  test('record capacity Y09/Y11/Y13 keeps defaults, rejects bad configuration and negotiates the old wire shape', async t => {
    const defaults = operatorQuota();
    for (const [key, value] of Object.entries(standardQuota))
      t.is(defaults[key as keyof typeof defaults], value);
    t.is(defaults.workspaceSchedules, 128);
    t.is(defaults.workspaceJobsPerDay, 2048);
    const raised = operatorQuota(
      JSON.stringify({
        rows: 50000,
        rowBytes: 268435456,
        fileSize: 8388608,
        schedules: 256,
        workspaceSchedules: 512,
        jobsPerDay: 8192,
        workspaceJobsPerDay: 8192,
      })
    );
    t.is(applyQuota({ rows: 6000, fileSize: 100 }, raised).rows, 6000);
    t.is(applyQuota({ fileSize: 100 }, raised).fileSize, 100);
    t.is(applyQuota({ rows: 50000 }, defaults).rows, 10000);
    t.is(applyQuota({ rowBytes: 268435456 }, defaults).rowBytes, 67108864);
    const s = await fixture(t);
    const limits = {
      rows: 4,
      rowBytes: 1024,
      fileSize: 100,
      schedules: 2,
      jobsPerDay: 20,
    };
    await s.enroll(null, { policy: { ...s.policy, limits } });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const prior = await s.query(s.a, {}, 'quotas');
    if (prior.status !== 'quotas' || !prior.report.usage)
      throw new Error('Missing compatible response');
    t.false('fileSize' in prior.report.limits);
    t.false('scopes' in prior.report.usage);
    const modern = await report(s);
    t.is(modern.limits.fileSize, 100);
    t.is(modern.usage?.scopes, 0);
    t.is((await report(s, s.b)).usage, undefined);
  });

  // Dedicated scale runs use reviewed, elevated installation settings on
  // an isolated test database. Ordinary suites exercise the defaults.
  if (process.env.QA_RECORD_CAPACITY !== '1') return;

  test('record capacity Z12 interrupted upload expires, releases capacity and reopens on another client', async t => {
    const s = await fixture(t, true);
    const size = ceiling.fileSize;
    const limits = { fileSize: size, fileBytes: size, files: 1 };
    await s.enroll(null, { policy: { ...s.policy, limits } });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const before = process.memoryUsage.rss();
    let peak = before;
    const sample = () => {
      peak = Math.max(peak, process.memoryUsage.rss());
    };
    const timer = setInterval(sample, 20);
    t.teardown(() => clearInterval(timer));
    const id = randomUUID();
    const stage = {
      action: 'stage',
      id,
      field: 'asset',
      mime: 'application/octet-stream',
      bytes: Buffer.alloc(size, 113).toString('base64'),
    };
    const abandoned = await s.file(s.a, stage);
    if (abandoned.status !== 'staged') throw new Error('Stage failed');
    const read = { action: 'read', id, field: 'asset', file: abandoned.file };
    const stale = { status: 'error', code: 'stale' };
    t.deepEqual(await s.file(s.b, read), stale);
    t.deepEqual(await s.file(s.a, stage), limit);
    t.is((await report(s)).usage?.fileBytes, size);
    t.is(
      await s.db.$executeRaw`UPDATE extension_record_files
        SET expires_at = now() - interval '1 minute'
        WHERE workspace_id=${s.workspaceId} AND extension_id=${s.scope.extensionId}
          AND file_id=${abandoned.file}::uuid AND expires_at IS NOT NULL`,
      1
    );
    const clean = () => s.db.$transaction(tx => expireRecordHistory(tx));
    await clean();
    t.is((await report(s)).usage?.fileBytes, 0);
    t.is((await report(s)).usage?.files, 0);
    const started = performance.now();
    const bytes = Buffer.alloc(size, 42).toString('base64');
    const retry = await s.file(s.other, { ...stage, bytes });
    if (retry.status !== 'staged') throw new Error('No capacity after expiry');
    t.not(retry.file, abandoned.file);
    t.is(
      (await s.run(s.other, s.save(id, { code: 'resumed', asset: retry.file })))
        .status,
      'ok'
    );
    await clean();
    t.is((await report(s)).usage?.files, 1);
    t.deepEqual(await s.file(s.b, read), stale);
    const opened = await s.file(s.b, { ...read, file: retry.file });
    if (opened.status !== 'file') throw new Error('Reopen failed');
    t.true(opened.bytes === bytes);
    sample();
    t.log(
      'Z12.file',
      JSON.stringify({
        size,
        before,
        peak,
        restageMs: performance.now() - started,
      })
    );
  });

  test('record capacity Y13 larger files, aggregate races and read access after a reduction', async t => {
    const s = await fixture(t, true);
    // At 8 MiB a single extra decoded byte has the same encoded length.
    const size =
      ceiling.fileSize === 8388608 ? ceiling.fileSize : 3 * 1024 * 1024;
    const limits = { fileSize: size, fileBytes: size * 2 - 1, files: 8 };
    const grant = await s.enroll(null, { policy: { ...s.policy, limits } });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const id = randomUUID();
    const stage = {
      action: 'stage',
      id,
      field: 'asset',
      mime: 'application/octet-stream',
      bytes: Buffer.alloc(size, 227).toString('base64'),
    };
    t.deepEqual(
      await s.file(s.a, {
        ...stage,
        bytes: Buffer.alloc(size + 1).toString('base64'),
      }),
      limit
    );
    const started = performance.now();
    const results = await Promise.all([
      s.file(s.a, stage),
      s.file(s.other, stage),
    ]);
    const accepted = results.find(r => r.status === 'staged');
    if (!accepted || accepted.status !== 'staged')
      throw new Error('Missing large file');
    t.is(
      results.filter(r => r.status === 'error' && r.code === 'limit').length,
      1
    );
    const saved = await s.run(
      s.a,
      s.save(id, { code: 'binary', asset: accepted.file })
    );
    t.is(saved.status, 'ok');
    const before = await report(s);
    t.is(before.usage?.files, 1);
    t.is(before.usage?.fileBytes, size);
    t.is(before.limits.fileSize, size);
    const stageMs = performance.now() - started;
    await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { fileSize: 1, fileBytes: 1, files: 0 } },
    });
    const get = { action: 'read', field: 'asset', id, file: accepted.file };
    const readAt = performance.now();
    const read = await s.file(s.a, get);
    if (read.status !== 'file')
      throw new Error('Existing file became unreadable');
    t.true(read.bytes === stage.bytes);
    t.is(read.mime, stage.mime);
    const readMs = performance.now() - readAt;
    t.deepEqual(await s.file(s.a, { ...stage, bytes: 'YQ==' }), limit);
    t.is((await report(s)).usage?.fileBytes, size);
    t.deepEqual(await s.file(s.a, { ...get, id: randomUUID() }), {
      status: 'error',
      code: 'stale',
    });
    t.log('resources.timing', JSON.stringify({ size, stageMs, readMs }));
  });

  test('record capacity Y11 two workers, lease recovery, cancelled run, 130 reviewed triggers and 2050 admitted occurrences', async t => {
    const s = await jobs(t);
    t.is(ceiling.workspaceSchedules, 130);
    t.is(ceiling.workspaceJobsPerDay, 2050);
    const once = async (code: string) => {
      const plan = await s.runChange(
        s.schedule([{ kind: 'create', values: { code } }])
      );
      t.true(await scheduleDue(s.db));
      const claim = await s.claim();
      t.is(claim.schedule, plan.id);
      return { plan, claim };
    };
    const cancelled = await once('cancelled-once');
    await s.runChange({
      kind: 'cancelRun',
      id: cancelled.plan.id,
      revision: cancelled.plan.revision,
      job: cancelled.claim.job,
    });
    await s.worker().execute(cancelled.claim);
    const lost = await once('retried-once');
    // Simulate process death after the first claim. Expire this lease only.
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=clock_timestamp()-interval '1 second'
      WHERE id=${lost.claim.job}::uuid`;
    const reclaimed = await s.claim();
    t.is(reclaimed.job, lost.claim.job);
    t.not(reclaimed.lease, lost.claim.lease);
    await Promise.all([
      s.worker().execute(reclaimed),
      s.worker().execute(lost.claim),
    ]);
    await s.worker().execute(reclaimed);
    const page = await s.query(s.a);
    if (page.status !== 'page' || page.total !== 1)
      throw new Error('Duplicate committed action');
    t.is(page.items[0].values.code, 'retried-once');
    const template = () =>
      s.schedule(
        [
          { kind: 'lookup', id: page.items[0].id, fields: ['code'] },
          { kind: 'notify', from: 0 },
        ],
        { trigger: { actions: ['create'], fields: ['phase'] } }
      );
    const start = performance.now();
    for (let i = 0; i < 130; i++) await s.runChange(template());
    t.deepEqual(await s.reviewJob(template()), limit);
    const usage = await report(s);
    t.is(usage.usage?.schedules, 130);
    const configuredMs = performance.now() - start;
    // An unrelated allocation edit must carry all live schedules in the
    // same transaction. The drains below verify that they actually run.
    const carryAt = performance.now();
    const current = await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, limits: { pageSize: 40 } },
    });
    const carriedMs = performance.now() - carryAt;
    const [bound] = await s.db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM extension_schedules
      WHERE workspace_id=${s.workspaceId} AND state='active'
        AND scope->>'policyVersion'=${current.policyVersion}`;
    t.is(bound.n, 130);
    for (let i = 0; i < 16; i++)
      t.is(
        (
          await s.run(
            s.a,
            s.save(randomUUID(), { code: 'input-' + i, phase: 'a' })
          )
        ).status,
        'ok'
      );
    for (const client of [s.a, s.b, s.c, s.other]) client.disconnect();
    const workAt = performance.now();
    let attempts = 0;
    for (let i = 0; i < 300; i++) {
      const workers = await Promise.all([
        s.worker().drain(),
        s.worker().drain(),
      ]);
      attempts += workers.reduce((n, w) => n + w.attempted, 0);
      if (workers.every(w => !w.attempted && !w.queued)) break;
    }
    const drainedMs = performance.now() - workAt;
    t.is(attempts, 2048);
    t.is(await claimJob(s.db), undefined);
    const [stats] = await s.db.$queryRaw<
      {
        done: number;
        attempts: number;
        unique_effects: number;
        effects: number;
        cancelled: number;
        admitted: number;
        p50: number;
        p95: number;
      }[]
    >`WITH work AS (
      SELECT j.* FROM extension_jobs j JOIN extension_schedules s ON s.id=j.schedule_id
      WHERE s.workspace_id=${s.workspaceId}
    ), delays AS (
      SELECT extract(epoch FROM min(a.occurred_at)-j.created_at)*1000 AS ms
      FROM work j JOIN extension_job_audit a ON a.job_id=j.id AND a.action='claim'
      WHERE j.source_event IS NOT NULL GROUP BY j.id,j.created_at
    )
    SELECT count(*) FILTER(WHERE state='completed')::int AS done,
      count(*) FILTER(WHERE state='cancelled')::int AS cancelled,
      sum(attempts)::int AS attempts,
      (SELECT count(*)::int FROM extension_job_effects e JOIN work w ON w.id=e.job_id) AS effects,
      (SELECT count(DISTINCT (w.schedule_id,w.source_event,e.step))::int FROM extension_job_effects e JOIN work w ON w.id=e.job_id) AS unique_effects,
      (SELECT sum(scheduled)::int FROM extension_job_days WHERE workspace_id=${s.workspaceId}) AS admitted,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) FROM delays) AS p50,
      (SELECT percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) FROM delays) AS p95
    FROM work`;
    t.is(stats.admitted, 2050);
    t.is(stats.attempts, 2051);
    t.is(stats.done, 2049);
    t.is(stats.cancelled, 1);
    t.is(stats.effects, 2048);
    t.is(stats.unique_effects, stats.effects);
    const other = await jobs(t);
    const next = await other.runChange(
      other.schedule([{ kind: 'create', values: { code: 'unrelated' } }])
    );
    t.true(await scheduleDue(other.db));
    const claim = await other.claim();
    t.is(claim.schedule, next.id);
    await other.worker().execute(claim);
    t.is((await report(other)).usage?.rows, 1);
    t.log(
      'resources.timing',
      JSON.stringify({ configuredMs, carriedMs, drainedMs, ...stats })
    );
  });

  test('record capacity Y09 transactional final slots and isolated grouped pages above 10000 rows and 64 MiB', async t => {
    const s = await fixture(t);
    const limits = { rows: 10004, rowBytes: 80 * 1024 * 1024 };
    const grant = await s.enroll(null, { policy: { ...s.policy, limits } });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const populatedMs = await populate(s, 9999, 2500, false);
    const writesAt = performance.now();
    const writes = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        s.run(
          i % 2 ? s.a : s.other,
          s.save(randomUUID(), {
            code: 'new-' + i,
            phase: 'a',
            estimate: 10000 + i,
          })
        )
      )
    );
    const writesMs = performance.now() - writesAt;
    t.is(writes.filter(r => r.status === 'ok').length, 5);
    t.is(
      writes.filter(r => r.status === 'error' && r.code === 'limit').length,
      5
    );
    const counters = await report(s);
    t.is(counters.usage?.rows, 10004);
    t.true((counters.usage?.rowBytes ?? 0) > 64 * 1024 * 1024);
    t.deepEqual(await s.query(s.a, {}, 'quotas'), limit);
    const at = performance.now();
    const filtered = await s.query(s.b, {
      filters: [{ field: 'phase', op: 'eq', value: 'a' }],
      sort: { by: 'estimate', dir: 'asc' },
      first: 25,
    });
    const filteredMs = performance.now() - at;
    if (filtered.status !== 'page') throw new Error('No filtered page');
    t.is(filtered.total, 5004);
    t.is(filtered.items.length, 25);
    t.true(filtered.items.every(row => !('private' in row.values)));
    t.truthy(filtered.next);
    const groupedAt = performance.now();
    const grouped = await s.query(s.a, {
      grouping: [{ field: 'phase' }],
      measure: 'estimate',
      first: 4,
    });
    const groupedMs = performance.now() - groupedAt;
    if (grouped.status !== 'page') throw new Error('No grouped page');
    const { status: _, ...body } = grouped;
    t.true(page.safeParse(body).success);
    t.is(grouped.total, 10004);
    t.deepEqual(grouped.buckets?.items.map(b => b.count).sort(), [5000, 5004]);
    const lowered = (counters.usage?.rowBytes ?? 0) + 6;
    await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { rows: 10005, rowBytes: lowered } },
    });
    t.deepEqual(
      await s.run(s.a, s.save(randomUUID(), { code: 'over-byte-cap' })),
      limit
    );
    const other = await fixture(t);
    await other.enroll();
    t.is((await other.run(other.a, other.prepare)).status, 'ready');
    t.is((await report(other)).usage?.rows, 0);
    t.is(
      (await other.run(other.a, other.save(randomUUID(), { code: 'row-1' })))
        .status,
      'ok'
    );
    t.is((await report(other)).usage?.rows, 1);
    t.is((await report(s)).usage?.rows, 10004);
    t.log(
      'resources.timing',
      JSON.stringify({
        populatedMs,
        writesMs,
        filteredMs,
        groupedMs,
        rows: counters.usage?.rows,
        rowBytes: counters.usage?.rowBytes,
      })
    );
  });

  test('record capacity Z16 final row, rejection, visible totals and cleanup after reduction', async t => {
    const s = await fixture(t);
    const rows = ceiling.rows;
    const grant = await s.enroll();
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const before = process.memoryUsage.rss();
    const populatedMs = await populate(s, rows - 1, 0, false);
    const id = randomUUID();
    const final = await s.run(
      s.a,
      s.save(id, { code: 'last', phase: 'a', estimate: rows })
    );
    if (final.status !== 'ok') throw new Error('Final slot unavailable');
    const excess = () => s.run(s.a, s.save(randomUUID(), { code: 'excess' }));
    t.deepEqual(await excess(), limit);
    const usage = await report(s);
    t.is(usage.usage?.rows, rows);
    const timings: number[] = [];
    let rss = process.memoryUsage.rss();
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      const page = await s.query(s.b, {
        filters: [{ field: 'phase', op: 'eq', value: 'a' }],
        sort: { by: 'estimate', dir: 'desc' },
        first: 25,
      });
      timings.push(performance.now() - start);
      rss = Math.max(process.memoryUsage.rss(), rss);
      if (page.status !== 'page') throw new Error('Missing authorized page');
      t.is(page.total, Math.floor((rows - 1) / 2) + 1);
      t.is(page.items[0].id, id);
      t.true(page.items.every(item => !('private' in item.values)));
    }
    const start = performance.now();
    await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { rows: rows - 1 } },
    });
    t.deepEqual(await excess(), limit);
    t.is((await report(s)).usage?.rows, rows);
    const plan = await s.remove(s.a, id, final.record.version);
    if (plan.status !== 'review') throw new Error('Cleanup denied');
    t.deepEqual(await s.remove(s.a, id, final.record.version, plan.review), {
      status: 'removed',
      id,
    });
    t.is((await report(s)).usage?.rows, rows - 1);
    t.deepEqual(await excess(), limit);
    const cleanupMs = performance.now() - start;
    timings.sort((a, b) => a - b);
    t.log(
      'Z16.rows',
      JSON.stringify({
        rows,
        rowBytes: usage.usage?.rowBytes,
        populatedMs,
        before,
        rss,
        p50: (timings[9] + timings[10]) / 2,
        p95: timings[18],
        cleanupMs,
      })
    );
  });

  if (ceiling.rows !== 50000) return;
  test('record capacity Y09 maximum allocation excludes 49998 restricted rows and keeps a claimed Y10 write', async t => {
    const s = await jobs(t, false, true);
    const policy = (allowViewer: boolean) => ({
      ...s.policy,
      scopes: [
        { key: 'north', bindings: s.policy.bindings },
        {
          key: 'closed',
          bindings: s.policy.bindings.filter(
            b => b.native === 'admin' || (allowViewer && b.native === 'viewer')
          ),
        },
      ],
    });
    const approved = await s.enroll(s.enrollment.policyVersion, {
      policy: policy(false),
    });
    const populatedMs = await populate(s, 49998, 0, true);
    const visible = { zone: 'north', phase: 'a' };
    const row = await s.run(
      s.a,
      s.save(randomUUID(), { ...visible, code: 'visible' })
    );
    if (row.status !== 'ok')
      throw new Error('Missing visible seed ' + row.status);
    // Global uniqueness cannot be probed by a member with partial access.
    t.deepEqual(
      await s.run(s.b, s.save(randomUUID(), { ...visible, code: 'blocked' })),
      { status: 'error', code: 'permission_denied' }
    );
    const scheduled = await s.runChange(
      s.schedule([
        { kind: 'lookup', id: row.record.id, fields: ['code'] },
        { kind: 'create', values: { ...visible, code: 'final' } },
      ])
    );
    t.true(await scheduleDue(s.db));
    const claim = await s.claim();
    t.is(claim.schedule, scheduled.id);
    const carryAt = performance.now();
    await s.enroll(approved.policyVersion, { policy: policy(true) });
    const carriedMs = performance.now() - carryAt;
    await s.worker().execute(claim);
    t.is((await s.runs(scheduled.id)).items[0].state, 'completed');
    const pageAt = performance.now();
    const page = await s.query(s.b, {
      filters: [{ field: 'phase', op: 'eq', value: 'a' }],
      first: 1,
    });
    const pageMs = performance.now() - pageAt;
    if (page.status !== 'page') throw new Error('Missing scoped page');
    t.is(page.total, 2);
    t.is(page.items.length, 1);
    t.is(page.items[0].values.zone, 'north');
    t.truthy(page.next);
    const groupAt = performance.now();
    const grouped = await s.query(s.a, {
      grouping: [{ field: 'phase' }],
      first: 4,
    });
    const groupedMs = performance.now() - groupAt;
    if (grouped.status !== 'page') throw new Error('Missing grouped page');
    t.is(grouped.total, 50000);
    t.deepEqual(
      grouped.buckets?.items.map(b => b.count).sort(),
      [24999, 25001]
    );
    t.deepEqual(
      await s.run(s.a, s.save(randomUUID(), { ...visible, code: 'excess' })),
      limit
    );
    t.log(
      'resources.timing',
      JSON.stringify({ populatedMs, carriedMs, pageMs, groupedMs })
    );
  });
}
