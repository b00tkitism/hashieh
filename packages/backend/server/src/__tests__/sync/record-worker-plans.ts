import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import ava from 'ava';

import {
  type Claim,
  claimJob,
  scheduleDue,
} from '../../core/extensions/record-job-queue';
import type { jobFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof jobFixture>>;
const test = ava.serial;

function disconnect(s: Fixture) {
  for (const client of [s.a, s.b, s.c, s.other]) client.disconnect();
}

// Exercise the actual dispatch path. Fail at the boundary between the
// committed result and the caller receiving acknowledgement, then replay
// the same token at replacement workers. Neither the data nor lease clock
// is patched in this case.
async function interruptAfterCommit(s: Fixture) {
  const worker = s.worker();
  const execute = worker.execute.bind(worker);
  const interruption = new Error('Simulated lost worker acknowledgement');
  let delivery: Claim | undefined;
  worker.execute = async claim => {
    await execute(claim);
    delivery = claim;
    throw interruption;
  };
  try {
    await worker.drain();
  } catch (error) {
    if (error !== interruption) throw error;
  }
  if (!delivery) throw new Error('Expected the worker to execute a claim');
  const current = delivery;
  await Promise.all([s.worker().execute(current), s.worker().execute(current)]);
  if ((await s.worker().drain()).attempted !== 0)
    throw new Error('The acknowledged work was claimed a second time');
  return current;
}

async function outputs(s: Fixture, schedule: string) {
  return s.db.$queryRaw<
    {
      state: string;
      effects: number;
      events: number;
      outbox: number;
      receipts: number;
      audit: number;
      completed: number;
    }[]
  >`SELECT j.state,
    (SELECT count(*)::int FROM extension_job_effects WHERE job_id=j.id) AS effects,
    (SELECT count(*)::int FROM extension_record_events WHERE operation_id=j.operation_id) AS events,
    (SELECT count(*)::int FROM extension_record_events JOIN extension_change_outbox USING (event_id)
      WHERE operation_id=j.operation_id) AS outbox,
    (SELECT count(*)::int FROM extension_record_receipts
      WHERE retry_key=j.id AND operation_id=j.operation_id) AS receipts,
    (SELECT count(*)::int FROM extension_record_audit WHERE operation_id=j.operation_id) AS audit,
    (SELECT count(*)::int FROM extension_job_audit WHERE job_id=j.id AND action='complete') AS completed
    FROM extension_jobs j WHERE j.schedule_id=${schedule}::uuid ORDER BY j.id`;
}

export function registerWorkerPlanCases(fixture: typeof jobFixture) {
  test('worker plans respect a future activation even when replay selects earlier commits', async t => {
    const s = await fixture(t);
    t.is(
      (await s.run(s.a, s.save(randomUUID(), { code: 'future', phase: 'a' })))
        .status,
      'ok'
    );
    const startAt = Date.now() + 120000;
    const plan = await s.runChange(
      s.schedule([{ kind: 'updateEvent', values: { phase: 'b' } }], {
        startAt,
        trigger: { actions: ['create'], fields: ['phase'] },
      })
    );
    await s.runChange({
      kind: 'replay',
      id: plan.id,
      revision: plan.revision,
      after: null,
    });
    t.is((await s.worker().drain()).attempted, 0);
    const [job] = (await s.runs(plan.id)).items;
    t.is(job.state, 'waiting');
    t.is(job.at, startAt);
    t.is(job.availableAt, startAt);
  });

  test('worker plans recheck the 32-pending limit inside the enrollment lock under competing drains', async t => {
    const s = await fixture(t);
    const plan = await s.runChange(
      s.schedule([{ kind: 'updateEvent', values: { phase: 'b' } }], {
        trigger: { actions: ['create'], fields: ['phase'], delayMinutes: 20 },
      })
    );
    async function queue(first: number, count: number) {
      const transaction = {
        retryKey: createRetryKey(),
        operations: Array.from({ length: count }, (_, i) => ({
          type: s.schema.type,
          version: s.schema.version,
          id: randomUUID(),
          values: { code: 'event-' + (first + i), phase: 'a' },
        })),
      };
      const review = await s.transaction(s.a, { action: 'plan', transaction });
      if (review.status !== 'review') throw new Error('Queue denied');
      t.is(
        (
          await s.transaction(
            s.a,
            { action: 'commit', transaction },
            review.review
          )
        ).status,
        'committed'
      );
    }
    await queue(0, 16);
    await queue(16, 15);
    const counts = () =>
      s.db
        .$queryRaw`SELECT count(*)::int AS jobs FROM extension_jobs WHERE schedule_id=${plan.id}::uuid`;
    for (let i = 0; i < 2; i++) await s.worker().drain();
    t.deepEqual(await counts(), [{ jobs: 31 }]);
    await queue(31, 3);
    await Promise.all([
      s.worker().drain(),
      s.worker().drain(),
      s.worker().drain(),
    ]);
    t.deepEqual(await counts(), [{ jobs: 32 }]);
    const [job] = (await s.runs(plan.id)).items;
    await s.runChange({
      kind: 'cancelRun',
      id: plan.id,
      revision: plan.revision,
      job: job.id,
    });
    await s.worker().drain();
    t.deepEqual(await counts(), [{ jobs: 33 }]);
    const [failed] = await s.db.$queryRaw<
      { id: string }[]
    >`UPDATE extension_jobs
       SET state='failed', reason='unavailable', ended_at=clock_timestamp()
       WHERE id=(SELECT id FROM extension_jobs WHERE schedule_id=${plan.id}::uuid AND state='waiting' LIMIT 1)
       RETURNING id`;
    const current = (await s.runs(plan.id)).schedule;
    const retry = {
      kind: 'retry',
      id: plan.id,
      revision: current.revision,
      job: failed.id,
    };
    const proposed = await s.reviewJob(retry);
    if (proposed.status !== 'review') throw new Error('Review refused');
    await s.worker().drain();
    t.deepEqual(await counts(), [{ jobs: 34 }]);
    t.deepEqual(await s.applyJob(retry, proposed.review), {
      status: 'error',
      code: 'limit',
    });
    t.deepEqual(await s.reviewJob(retry), { status: 'error', code: 'limit' });
  });
  if (process.env.QA_SPLIT_JOB_RECOVERY === '1') {
    test('split worker recovery after committed trigger work and before acknowledgement', async t => {
      const { assertPostcommitRestart } = await import('./job-recovery');
      const s = await fixture(t);
      const live = await s.runChange(
        s.schedule(
          [
            { kind: 'updateEvent', values: { phase: 'b' } },
            { kind: 'notify', from: 0 },
          ],
          {
            trigger: { actions: ['create', 'update'], fields: ['phase'] },
            condition: {
              from: 'event',
              field: 'phase',
              test: 'eq',
              value: 'a',
            },
          }
        )
      );
      t.is(
        (
          await s.run(
            s.a,
            s.save(randomUUID(), { code: 'recovery-event', phase: 'a' })
          )
        ).status,
        'ok'
      );
      disconnect(s);
      const settled = async () =>
        t.deepEqual(await outputs(s, live.id), [
          {
            state: 'completed',
            effects: 1,
            events: 1,
            outbox: 1,
            receipts: 1,
            audit: 1,
            completed: 1,
          },
        ]);
      await assertPostcommitRestart(t, live.id, 'verify-event', async () => {
        await settled();
      });
      await settled();
    });

    test('split worker recovery after the first chunk stops on a reviewed cancellation after the second', async t => {
      const { assertPostcommitRestart } = await import('./job-recovery');
      const s = await fixture(t);
      const changes = Array.from({ length: 6 }, (_, i) => ({
        action: 'create',
        id: randomUUID(),
        values: { code: 'split-part-' + i },
      }));
      const active = await s.runChange(
        s.schedule([], { batch: { size: 2, changes } })
      );
      const progress = async () => (await s.runs(active.id)).items[0];
      await assertPostcommitRestart(t, active.id, 'resume-batch', async () => {
        t.deepEqual((await progress()).progress, {
          completed: 2,
          remaining: 4,
          total: 6,
          chunks: 1,
        });
      });
      t.deepEqual((await progress()).progress, {
        completed: 4,
        remaining: 2,
        total: 6,
        chunks: 2,
      });
      await s.runChange({
        kind: 'cancel',
        id: active.id,
        revision: active.revision,
      });
      t.is(await claimJob(s.db), undefined);
      t.is((await progress()).state, 'cancelled');
      t.deepEqual(
        await s.db
          .$queryRaw`SELECT count(*)::int AS events,count(DISTINCT record_id)::int AS records,
        count(DISTINCT operation_id)::int AS commits FROM extension_record_events WHERE workspace_id=${s.workspaceId}`,
        [{ events: 4, records: 4, commits: 2 }]
      );
    });
  }

  test('worker plans retain the locked placement when an update can read the amount but not its zone', async t => {
    const s = await fixture(t, false, true);
    const id = randomUUID();
    t.is(
      (
        await s.run(
          s.a,
          s.save(id, { code: 'hidden-zone', zone: 'north', estimate: 1 })
        )
      ).status,
      'ok'
    );
    await s.enroll(s.enrollment.policyVersion, {
      policy: {
        ...s.enrollment.policy,
        restrictions: [{ type: 'entry', field: 'zone', roles: [] }],
      },
    });
    const source = await s.run(s.a, { action: 'get', id });
    if (source.status !== 'ok') throw new Error('Expected visible row');
    t.false(Object.hasOwn(source.record.values, 'zone'));
    const scheduled = await s.runChange(
      s.schedule([
        {
          kind: 'update',
          id,
          version: source.record.version,
          values: { estimate: 2 },
        },
      ])
    );
    await s.worker().drain();
    t.is((await s.runs(scheduled.id)).items[0].state, 'completed');
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT fields->>'zone' AS zone,fields->>'estimate' AS estimate FROM extension_records
      WHERE workspace_id=${s.workspaceId} AND record_id=${id}::uuid`,
      [{ zone: 'north', estimate: '2' }]
    );
  });
  test('worker plans resume after a lost chunk lease, pause safely and cancel with accurate remaining work', async t => {
    const s = await fixture(t);
    const changes = Array.from({ length: 7 }, (_, i) => ({
      action: 'create',
      id: randomUUID(),
      values: { code: 'part-' + i },
    }));
    const active = await s.runChange(
      s.schedule([], { batch: { size: 2, changes } })
    );
    t.is(active.kind, 'batch');
    t.true(await scheduleDue(s.db));
    const first = await s.claim();
    await s.worker().execute(first);
    const progress = async () => (await s.runs(active.id)).items[0];
    t.deepEqual((await progress()).progress, {
      completed: 2,
      remaining: 5,
      total: 7,
      chunks: 1,
    });
    const firstStatus = await progress();
    t.is(firstStatus.attempts, 1);
    t.is(firstStatus.limit, 4);
    // Pause governs whatever is still unfinished. A lease change and a
    // newly committed group during review must not make it impossible.
    const pause = { kind: 'pause', id: active.id, revision: active.revision };
    const plan = await s.reviewJob(pause);
    if (plan.status !== 'review') throw new Error('Review refused');
    const abandoned = await s.claim();
    t.not(abandoned.lease, first.lease);
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=clock_timestamp()-interval '1 second'
      WHERE id=${abandoned.job}::uuid`;
    const recovered = await s.claim();
    t.is(abandoned.job, recovered.job);
    t.not(abandoned.lease, recovered.lease);
    await Promise.all([
      s.worker().execute(recovered),
      s.worker().execute(first),
      s.worker().execute(abandoned),
    ]);
    t.deepEqual((await progress()).progress, {
      completed: 4,
      remaining: 3,
      total: 7,
      chunks: 2,
    });
    const running = await s.claim();
    const applied = await s.applyJob(pause, plan.review);
    if (applied.status !== 'saved') throw new Error('Pause refused');
    const paused = applied.schedule;
    await s.worker().execute(running);
    t.is(await claimJob(s.db), undefined);
    const resumed = await s.runChange({
      kind: 'resume',
      id: active.id,
      revision: paused.revision,
    });
    const next = await s.claim();
    t.not(next.lease, running.lease);
    await s.worker().execute(next);
    const raced = await s.claim();
    await s.runChange({
      kind: 'cancel',
      id: active.id,
      revision: resumed.revision,
    });
    await s.worker().execute(raced);
    const result = await progress();
    t.is(result.state, 'cancelled');
    t.deepEqual(result.progress, {
      completed: 6,
      remaining: 1,
      total: 7,
      chunks: 3,
    });
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT completed FROM extension_job_chunks WHERE job_id=${first.job}::uuid ORDER BY ordinal`,
      [{ completed: 2 }, { completed: 4 }, { completed: 6 }]
    );
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT count(*)::int AS events, count(DISTINCT record_id)::int AS records,
         count(DISTINCT operation_id)::int AS commits FROM extension_record_events WHERE workspace_id=${s.workspaceId}`,
      [{ events: 6, records: 6, commits: 3 }]
    );
  });

  test('worker plans return the claim between chunks and let another ready job make progress', async t => {
    const s = await fixture(t);
    const changes = Array.from({ length: 5 }, (_, i) => ({
      action: 'create',
      id: randomUUID(),
      values: { code: 'large-' + i },
    }));
    const large = await s.runChange(
      s.schedule([], { batch: { size: 1, changes } })
    );
    t.true(await scheduleDue(s.db));
    const first = await s.claim();
    const other = await s.runChange(
      s.schedule([{ kind: 'create', values: { code: 'other' } }])
    );
    t.true(await scheduleDue(s.db));
    disconnect(s);
    await s.worker().execute(first);
    const second = await s.claim();
    t.is(second.schedule, other.id);
    await s.worker().execute(second);
    await Promise.all([s.worker().drain(), s.worker().drain()]);
    await s.worker().execute(first);
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT state,total,completed,chunk_index FROM extension_jobs
     WHERE schedule_id=${large.id}::uuid`,
      [{ state: 'completed', total: 5, completed: 5, chunk_index: 5 }]
    );
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT count(*)::int AS receipts FROM extension_job_chunks c
      JOIN extension_record_receipts r ON r.retry_key=c.retry_key AND r.operation_id=c.operation_id
      WHERE c.job_id=${first.job}::uuid`,
      [{ receipts: 5 }]
    );
  });

  test('worker plans revoke pending chunks without undoing a committed group', async t => {
    const s = await fixture(t);
    const changes = Array.from({ length: 4 }, (_, i) => ({
      action: 'create',
      id: randomUUID(),
      values: { code: 'revoked-' + i },
    }));
    const plan = await s.runChange(
      s.schedule([], { batch: { size: 2, changes } })
    );
    t.true(await scheduleDue(s.db));
    await s.worker().execute(await s.claim());
    const held = await s.claim();
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, enabled: false },
    });
    disconnect(s);
    await s.worker().execute(held);
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT state,completed FROM extension_jobs WHERE schedule_id=${plan.id}::uuid`,
      [{ state: 'revoked', completed: 2 }]
    );
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT count(*)::int AS events FROM extension_record_events WHERE workspace_id=${s.workspaceId}`,
      [{ events: 2 }]
    );
  });

  test('worker plans expose an exclusive paged server calendar and enforce current rights', async t => {
    const s = await fixture(t);
    const calendar = {
      startAt: Date.parse('2024-01-30T12:15:00Z'),
      expiresAt: Date.parse('2025-01-01T00:00Z'),
      timeZone: 'UTC',
      repeat: { months: 1, day: -1 },
    };
    const preview = { action: 'job-occurrences', calendar, first: 2 };
    t.deepEqual(await s.jobCall(s.b, preview), {
      status: 'error',
      code: 'permission_denied',
    });
    t.deepEqual(await s.jobCall(s.a, preview), {
      status: 'occurrences',
      items: [
        Date.parse('2024-01-31T12:15:00Z'),
        Date.parse('2024-02-29T12:15:00Z'),
      ],
    });
    t.deepEqual(
      await s.jobCall(s.a, {
        ...preview,
        after: Date.parse('2024-02-29T12:15:00Z'),
      }),
      {
        status: 'occurrences',
        items: [
          Date.parse('2024-03-31T12:15:00Z'),
          Date.parse('2024-04-30T12:15:00Z'),
        ],
      }
    );
  });

  test('worker plans authorize a scoped create and notification against the full proposed row', async t => {
    const s = await fixture(t, false, true);
    const plan = (zone: string) =>
      s.schedule([
        { kind: 'create', values: { code: 'scoped', zone } },
        { kind: 'notify', from: 0 },
      ]);
    t.deepEqual(await s.reviewJob(plan('closed')), {
      status: 'error',
      code: 'permission_denied',
    });
    const active = await s.runChange(plan('north'));
    disconnect(s);
    await interruptAfterCommit(s);
    const [outcome] = await outputs(s, active.id);
    t.is(outcome.state, 'completed');
    t.is(outcome.effects, 1);
    t.deepEqual(
      await s.db.$queryRaw`SELECT fields->>'zone' AS zone FROM extension_records
      WHERE workspace_id=${s.workspaceId}`,
      [{ zone: 'north' }]
    );
  });

  test('worker plans process committed events offline once, stop recursive events and ignore claimed origins', async t => {
    const s = await fixture(t);
    const source = randomUUID();
    const planned = s.schedule(
      [
        { kind: 'updateEvent', values: { phase: 'b' } },
        { kind: 'notify', from: 0 },
      ],
      { trigger: { actions: ['create', 'update'], fields: ['phase', 'code'] } }
    );
    const plan = await s.runChange(planned);
    t.is(plan.kind, 'event');
    const transaction = {
      retryKey: createRetryKey(),
      origin: plan.id,
      operations: [
        {
          type: 'entry',
          version: 1,
          id: source,
          values: { code: 'source', phase: 'a' },
        },
      ],
    };
    const preview = await s.transaction(s.a, { action: 'plan', transaction });
    if (preview.status !== 'review') throw new Error('Review refused');
    t.is(
      (
        await s.transaction(
          s.a,
          { action: 'commit', transaction },
          preview.review
        )
      ).status,
      'committed'
    );
    disconnect(s);
    const claim = await interruptAfterCommit(s);
    t.is(claim.schedule, plan.id);
    const outcomes = await outputs(s, plan.id);
    t.is(outcomes.length, 1);
    t.is(outcomes[0]?.effects, 1);
    t.is(outcomes[0]?.events, 1);
    t.is(outcomes[0]?.state, 'completed');
    t.deepEqual(
      await s.db.$queryRaw`SELECT action,triggered FROM extension_record_events
       WHERE workspace_id=${s.workspaceId} ORDER BY position`,
      [
        { action: 'create', triggered: false },
        { action: 'update', triggered: true },
      ]
    );
  });

  test('worker plans evaluate nested predicates and typed event mappings and exclude hidden changes', async t => {
    const s = await fixture(t);
    const condition = {
      all: [
        { from: 'event', field: 'estimate', test: 'gte', value: 3 },
        {
          any: [
            { from: 'event', field: 'phase', test: 'eq', value: 'a' },
            { not: { from: 'event', field: 'estimate', test: 'lt', value: 9 } },
          ],
        },
      ],
    };
    const plan = await s.runChange(
      s.schedule(
        [
          {
            kind: 'create',
            values: { code: 'copied' },
            map: [
              { from: 'event', field: 'estimate', into: 'estimate' },
              { from: 'event', field: 'code', into: 'private' },
            ],
          },
        ],
        {
          condition,
          trigger: {
            actions: ['create', 'update'],
            fields: ['code', 'estimate', 'phase'],
          },
        }
      )
    );
    for (const [code, estimate] of [
      ['one', 1],
      ['two', 3],
      ['three', 4],
    ]) {
      const id = randomUUID();
      const saved = await s.run(
        s.a,
        s.save(id, { code, estimate, phase: code === 'three' ? 'b' : 'a' })
      );
      if (saved.status !== 'ok') throw new Error('Source creation failed');
      t.is(
        (
          await s.run(
            s.a,
            s.save(id, { private: 'excluded' }, saved.record.version)
          )
        ).status,
        'ok'
      );
    }
    disconnect(s);
    await Promise.all([s.worker().drain(), s.worker().drain()]);
    await s.worker().drain();
    const outcomes = await outputs(s, plan.id);
    t.deepEqual(outcomes.map(o => o.state).sort(), [
      'completed',
      'skipped',
      'skipped',
    ]);
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT fields->>'estimate' AS value,fields->>'private' AS source
     FROM extension_records WHERE workspace_id=${s.workspaceId} AND fields->>'code'='copied'`,
      [{ value: '3', source: 'two' }]
    );
  });

  test('worker plans replay retained events without processing the same event twice', async t => {
    const s = await fixture(t);
    for (const code of ['before-1', 'before-2'])
      t.is(
        (await s.run(s.a, s.save(randomUUID(), { code, phase: 'a' }))).status,
        'ok'
      );
    const live = await s.runChange(
      s.schedule([{ kind: 'updateEvent', values: { phase: 'b' } }], {
        trigger: { actions: ['create'], fields: ['phase'] },
      })
    );
    t.is((await s.worker().drain()).attempted, 0);
    t.deepEqual(
      await s.reviewJob({
        kind: 'replay',
        id: live.id,
        revision: live.revision,
        after: randomUUID(),
      }),
      { status: 'error', code: 'stale' }
    );
    const rewind = await s.runChange({
      kind: 'replay',
      id: live.id,
      revision: live.revision,
      after: null,
    });
    t.is((await s.worker().drain()).attempted, 2);
    t.deepEqual(
      (await s.runs(live.id)).items.map(item => item.state),
      ['completed', 'completed']
    );
    await s.runChange({
      kind: 'replay',
      id: live.id,
      revision: rewind.revision,
      after: null,
    });
    t.is((await s.worker().drain()).attempted, 0);
    t.is((await s.runs(live.id)).items.length, 2);
  });

  test('worker plans admit a delayed event once and recheck policy before dispatch', async t => {
    const s = await fixture(t);
    const live = await s.runChange(
      s.schedule(
        [
          { kind: 'updateEvent', values: { phase: 'b' } },
          { kind: 'notify', from: 0 },
        ],
        {
          trigger: { actions: ['create'], fields: ['phase'], delayMinutes: 20 },
        }
      )
    );
    t.is(
      (await s.run(s.a, s.save(randomUUID(), { code: 'pause', phase: 'a' })))
        .status,
      'ok'
    );
    for (let i = 0; i < 2; i++) t.is((await s.worker().drain()).attempted, 0);
    const [row] = await s.db.$queryRaw<
      { delay: number }[]
    >`SELECT EXTRACT(epoch FROM (j.due_at-e.occurred_at))::int AS delay
      FROM extension_jobs j JOIN extension_record_events e ON j.source_event=e.event_id WHERE j.schedule_id=${live.id}::uuid`;
    t.is(row?.delay, 1200);
    await s.enroll(s.enrollment.policyVersion, {
      policy: { ...s.policy, enabled: false },
    });
    disconnect(s);
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=clock_timestamp()
      WHERE schedule_id=${live.id}::uuid`;
    await s.worker().drain();
    const outcomes = await outputs(s, live.id);
    t.deepEqual(
      outcomes.map(item => item.state),
      ['revoked']
    );
    t.is(outcomes[0]?.effects, 0);
  });

  test('worker plans preserve one committed effect after an acknowledgement is lost with no clients open', async t => {
    const s = await fixture(t);
    const plan = await s.runChange(
      s.schedule([
        { kind: 'create', values: { code: 'acknowledgement' } },
        { kind: 'notify', from: 0 },
      ])
    );
    disconnect(s);
    const delivery = await interruptAfterCommit(s);
    t.is(delivery.schedule, plan.id);
    t.deepEqual(await outputs(s, plan.id), [
      {
        state: 'completed',
        effects: 1,
        events: 1,
        outbox: 1,
        receipts: 1,
        audit: 1,
        completed: 1,
      },
    ]);
    t.is(await claimJob(s.db), undefined);
  });

  test('worker plans roll back every event when the last write loses a race after review', async t => {
    const s = await fixture(t);
    const plan = await s.runChange(
      s.schedule([
        { kind: 'create', values: { code: 'rolled-back' } },
        { kind: 'create', values: { code: 'claimed' } },
        { kind: 'notify', from: 0 },
      ])
    );
    t.true(await scheduleDue(s.db));
    const delivery = await s.claim();
    t.is(delivery.schedule, plan.id);
    const competitor = randomUUID();
    t.is(
      (await s.run(s.other, s.save(competitor, { code: 'claimed' }))).status,
      'ok'
    );
    disconnect(s);
    await s.worker().execute(delivery);
    await s.worker().execute(delivery);
    t.deepEqual(await outputs(s, plan.id), [
      {
        state: 'failed',
        effects: 0,
        events: 0,
        outbox: 0,
        receipts: 0,
        audit: 0,
        completed: 0,
      },
    ]);
    // Failed jobs have no operation_id. Check the workspace directly too,
    // so orphan events cannot escape the per-operation assertions above.
    t.deepEqual(
      await s.db.$queryRaw`SELECT record_id FROM extension_record_events
        WHERE workspace_id=${s.workspaceId}`,
      [{ record_id: competitor }]
    );
    t.deepEqual(
      await s.db.$queryRaw`SELECT fields->>'code' AS code FROM extension_records
        WHERE workspace_id=${s.workspaceId}`,
      [{ code: 'claimed' }]
    );
  });
}
