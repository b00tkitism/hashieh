import { randomUUID } from 'node:crypto';

import { recordQuotaReport } from '@affine/realtime/record-quota';
import ava from 'ava';

import { expireRecordHistory } from '../../core/extensions/record-events';
import { applyQuota, operatorQuota } from '../../core/extensions/record-quota';
import { initializeRetention } from '../../core/extensions/record-retention';
import type { jobFixture, recordFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof recordFixture>>;
const day = 86400000;
const test = ava.serial;

// Model elapsed wall time without changing the test application's clock.
// Keep each audit row and its corresponding committed image at the same instant.
async function age(s: Fixture, created: number, updated = created) {
  const at = new Date(Date.now() - created * day);
  const then = new Date(Date.now() - updated * day);
  await s.db.$transaction(async tx => {
    await tx.$executeRaw`UPDATE extension_record_types SET history_since=${new Date(Date.now() - 80 * day)}
      WHERE workspace_id=${s.workspaceId} AND extension_id=${s.scope.extensionId}`;
    await tx.$executeRaw`UPDATE extension_record_events SET occurred_at=CASE WHEN action='create' THEN ${at} ELSE ${then} END
      WHERE workspace_id=${s.workspaceId} AND extension_id=${s.scope.extensionId}`;
    await tx.$executeRaw`UPDATE extension_record_audit SET occurred_at=CASE WHEN action='create' THEN ${at} ELSE ${then} END
      WHERE workspace_id=${s.workspaceId} AND extension_id=${s.scope.extensionId}`;
  });
}
async function quota(s: Fixture, client = s.a) {
  const r = await s.query(client, { capacity: true }, 'quotas');
  if (r.status !== 'quotas') throw new Error('No capacity response');
  return recordQuotaReport.parse(r.report);
}

export function registerRetentionCases(
  fixture: typeof recordFixture,
  jobs: typeof jobFixture
) {
  test('record retention Y05 changing a ceiling does not silently opt in to longer retention', t => {
    const operator = operatorQuota('{"historyMinDays":7,"historyDays":90}');
    t.is(applyQuota(undefined, operator).historyDays, 30);
    t.is(applyQuota({ historyDays: 1 }, operator).historyDays, 7);
    t.is(applyQuota({ historyDays: 75 }, operator).historyDays, 75);
    t.is(
      applyQuota({ historyDays: 75 }, operatorQuota('{"historyDays":21}'))
        .historyDays,
      21
    );
    t.throws(() => operatorQuota('{"historyDays":91}'));
  });

  test('record retention Y05 pending recovery and active replay retain physical evidence without extending authority', async t => {
    const s = await jobs(t);
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, limits: { historyDays: 1 } },
    });
    const make = () =>
      s.schedule([{ kind: 'updateEvent', values: { phase: 'b' } }], {
        trigger: { actions: ['create'], fields: ['phase'], delayMinutes: 30 },
      });
    const pending = await s.runChange(make());
    t.is(
      (await s.run(s.a, s.save(randomUUID(), { code: 'pending', phase: 'a' })))
        .status,
      'ok'
    );
    t.is((await s.worker().drain()).attempted, 0);
    const waiting = async () => {
      const page = await s.jobCall(s.a, {
        action: 'job-runs',
        id: pending.id,
        first: 1,
        summary: true,
      });
      if (page.status !== 'runs' || !page.summary)
        throw new Error('Missing summary');
      return page.summary.waiting;
    };
    t.is(await waiting(), 1);
    const [job] = (await s.runs(pending.id)).items;
    t.is(job.state, 'waiting');
    const replay = await s.runChange(make());
    await s.runChange({
      kind: 'replay',
      id: replay.id,
      revision: replay.revision,
      after: null,
    });
    await age(s, 2);
    t.is((await expireRecordHistory(s.db)).events, 0);
    t.is((await s.runs(pending.id)).items.length, 0);
    t.is(await waiting(), 0);
    // Let the replay pass the now-ineligible event. The pending job is
    // still pinned until the worker checks its current read horizon.
    await s.worker().drain();
    t.is((await expireRecordHistory(s.db)).events, 0);
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=clock_timestamp()
      WHERE id=${job.id}::uuid`;
    t.is((await s.worker().drain()).attempted, 1);
    const [state] = await s.db.$queryRaw<
      { reason: string }[]
    >`SELECT reason FROM extension_jobs WHERE id=${job.id}::uuid`;
    t.is(state.reason, 'stale');
    t.is((await expireRecordHistory(s.db)).events, 1);
    const after = await s.query(s.a);
    if (after.status !== 'page') throw new Error('Source unreadable');
    t.is(after.items[0].values.phase, 'a');
  });

  if (process.env.QA_RECORD_CAPACITY !== '1') return;
  test('record capacity Z16 history honors both sides of the configured horizon', async t => {
    const days = operatorQuota(process.env.AFFINE_RECORD_QUOTAS).historyDays;
    const s = await fixture(t);
    await s.enroll(null, {
      policy: { ...s.policy, limits: { historyDays: days } },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const id = randomUUID();
    const saved = await s.run(s.a, s.save(id, { code: 'base', estimate: 7 }));
    if (saved.status !== 'ok') throw new Error('No history seed');
    t.is(
      (await s.run(s.a, s.save(id, { estimate: 11 }, saved.record.version)))
        .status,
      'ok'
    );
    await age(s, days + 1, days - 1);
    await s.db
      .$executeRaw`UPDATE extension_record_types SET history_since=${new Date(Date.now() - (days + 2) * day)}
      WHERE workspace_id=${s.workspaceId} AND extension_id=${s.scope.extensionId}`;
    const ask = (offset: number) =>
      s.query(s.b, { at: Date.now() - offset * day }, 'as-of');
    const then = performance.now();
    t.deepEqual(await ask(days + 1), { status: 'gap', reason: 'expired' });
    const page = await ask(days - 0.5);
    if (page.status !== 'snapshot')
      throw new Error('Missing data within retained coverage');
    t.is(page.page.items[0].values.estimate, 7);
    t.is((await expireRecordHistory(s.db)).events, 1);
    const retained = await s.changes(s.a);
    if (retained.status !== 'page')
      throw new Error('History unavailable after cleanup');
    t.is(retained.events.length, 1);
    t.is(retained.events[0].after?.values.estimate, 11);
    t.is((await expireRecordHistory(s.db)).events, 0);
    t.log(
      'Z16.days',
      JSON.stringify({ days, boundaryMs: performance.now() - then })
    );
  });

  test('record retention Y05 operator changes fence existing and new allocations before any cleanup', async t => {
    const existing = await fixture(t);
    const db = existing.db;
    const restart = (high: number, low = 1) =>
      db.$transaction(tx =>
        initializeRetention(
          tx,
          operatorQuota(
            JSON.stringify({ historyMinDays: low, historyDays: high })
          )
        )
      );
    // The test harness starts each case with empty tables. Race two
    // service starts, then exercise the same durable row on each change.
    await Promise.all([restart(90), restart(90)]);
    const prepare = async (s: Fixture, days?: number) => {
      await s.enroll(null, {
        policy: {
          ...s.policy,
          ...(days ? { limits: { historyDays: days } } : {}),
        },
      });
      t.is((await s.run(s.a, s.prepare)).status, 'ready');
      t.is(
        (
          await s.run(
            s.a,
            s.save(randomUUID(), { code: 'before-restart', estimate: 7 })
          )
        ).status,
        'ok'
      );
      await age(s, 15);
    };
    await prepare(existing, 60);
    const unchanged = await fixture(t);
    await prepare(unchanged, 7);
    t.is((await quota(existing)).history?.events, 1);
    await restart(10);
    t.is((await quota(existing)).history?.events, 0);
    const [untouched] = await db.$queryRaw<{ same: boolean }[]>`
      SELECT retention_floor='epoch' AS same FROM extension_record_types
      WHERE workspace_id=${unchanged.workspaceId}`;
    t.true(untouched.same);
    // This allocation only existed under the short ceiling. Return to
    // ninety days while all physical images are still present.
    const fresh = await fixture(t);
    await prepare(fresh);
    await Promise.all([restart(90), restart(90)]);
    for (const workspace of [existing, fresh]) {
      const [stored] = await db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM extension_record_events
        WHERE workspace_id=${workspace.workspaceId}`;
      t.is(stored.n, 1);
      t.is((await quota(workspace)).history?.events, 0);
      t.deepEqual(
        await workspace.query(
          workspace.a,
          { at: Date.now() - 12 * day },
          'as-of'
        ),
        { status: 'gap', reason: 'missing' }
      );
      const history = await workspace.changes(workspace.a);
      t.is(history.status === 'page' ? history.events.length : -1, 0);
    }
    await restart(90, 14);
    const [floor] = await db.$queryRaw<{ fenced: boolean }[]>`
      SELECT retention_floor>now()-interval '8 days' AS fenced FROM extension_record_types
      WHERE workspace_id=${unchanged.workspaceId}`;
    t.true(floor.fenced);
    await restart(90);
  });

  test('record retention Y05 reviewed shortening, separate clocks and irreversible coverage gaps after cleanup and re-extension', async t => {
    const setup = async (days: number) => {
      const s = await fixture(t);
      const grant = await s.enroll(null, {
        policy: { ...s.policy, limits: { historyDays: days } },
      });
      t.is((await s.run(s.a, s.prepare)).status, 'ready');
      const id = randomUUID();
      const saved = await s.run(
        s.a,
        s.save(id, {
          code: 'sample',
          estimate: 7,
          private: 'for-authorized-viewers',
        })
      );
      if (saved.status !== 'ok') throw new Error('No original record');
      t.is(
        (await s.run(s.a, s.save(id, { estimate: 11 }, saved.record.version)))
          .status,
        'ok'
      );
      await age(s, 46, 35);
      return { s, grant };
    };
    const { s, grant } = await setup(60);
    const { s: short } = await setup(7);
    const at = Date.now() - 40 * day;
    const ask = (r: Fixture) => r.query(r.b, { at }, 'as-of');
    const expired = { status: 'gap', reason: 'expired' } as const;
    t.deepEqual(await ask(short), expired);
    t.is((await expireRecordHistory(s.db)).events, 2);
    const point = await ask(s);
    if (point.status !== 'snapshot')
      throw new Error('Missing extended history');
    t.deepEqual(point.page.items[0].values, { code: 'sample', estimate: 7 });
    const changes = await s.changes(s.b);
    if (changes.status !== 'page') throw new Error('Missing retained journal');
    t.is(changes.events.length, 2);
    t.false(JSON.stringify(changes).includes('for-authorized-viewers'));
    t.is((await quota(s, s.b)).history, undefined);
    const before = await quota(s);
    t.is(before.limits.historyDays, 60);
    t.is(before.limits.historyMaxDays, 90);
    t.is(before.history?.events, 2);
    t.true((before.history?.earliestAt ?? Infinity) < at);
    t.true((before.history?.bytes ?? 0) > 0);
    t.is(before.history?.shortening.find(x => x.days === 40)?.events, 1);
    const shrink = { policy: { ...s.policy, limits: { historyDays: 10 } } };
    const request = s.approve(grant.policyVersion, shrink);
    t.deepEqual(await s.check(s.b, request), {
      status: 'error',
      code: 'permission_denied',
    });
    const preview = await s.check(s.a, request);
    if (preview.status !== 'review') throw new Error('No review');
    t.is(preview.retention?.previousDays, 60);
    t.is(preview.retention?.days, 10);
    t.is(preview.retention?.losing?.events, 2);
    t.is(preview.retention?.losing?.bytes, before.history?.bytes);
    t.deepEqual(await ask(s), point);
    const shortened = await s.enroll(grant.policyVersion, shrink);
    t.deepEqual(await ask(s), expired);
    t.deepEqual(await s.changes(s.b, { after: changes.cursor }), {
      status: 'gap',
    });
    t.is((await expireRecordHistory(s.db)).events, 2);
    t.is((await expireRecordHistory(s.db)).events, 0);
    await s.enroll(shortened.policyVersion, {
      policy: { ...s.policy, limits: { historyDays: 60 } },
    });
    t.deepEqual(await ask(s), { status: 'gap', reason: 'missing' });
    const after = await quota(s);
    t.is(after.history?.events, 0);
    t.true((after.history?.earliestAt ?? 0) > at);
    t.true(!!after.history?.gaps.some(g => g.before > at));
    t.deepEqual(await ask(short), expired);
    const recent = await s.query(s.b, { at: Date.now() - day }, 'as-of');
    if (recent.status !== 'snapshot')
      throw new Error('Recent snapshot missing');
    t.is(recent.page.items[0].values.estimate, 11);
  });
}
