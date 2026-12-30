import { randomUUID } from 'node:crypto';

import { jobTrigger } from '@affine/realtime/record-jobs';
import ava from 'ava';

import { lineage } from '../../core/extensions/record-job-lineage';
import { type Claim, claimJob } from '../../core/extensions/record-job-queue';
import type { jobFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof jobFixture>>;
type Ref = { id: string; revision: string };
const ref = ({ id, revision }: Ref) => ({ id, revision });
const test = ava.serial;
const stale = { status: 'error', code: 'stale' } as const;
const invalid = { status: 'error', code: 'invalid' } as const;
const act = (values: object) => ({ kind: 'updateEvent', values });

function linked(
  s: Fixture,
  steps: object[],
  field: string,
  child?: Ref,
  extra: object = {}
) {
  return s.schedule(steps, {
    trigger: {
      actions: ['update'],
      fields: [field],
      chainOnly: true,
      ...(child ? { downstream: [ref(child)] } : {}),
      ...extra,
    },
  });
}
function root(s: Fixture, child: Ref, steps: object[] = [act({ phase: 'b' })]) {
  return s.schedule(steps, {
    trigger: {
      actions: ['create'],
      fields: ['phase'],
      downstream: [ref(child)],
    },
  });
}
async function chain(s: Fixture) {
  const leaf = await s.runChange(
    linked(
      s,
      [act({ private: 'complete' }), { kind: 'notify', from: 0 }],
      'estimate'
    )
  );
  const middle = await s.runChange(
    linked(s, [act({ estimate: 7 })], 'phase', leaf)
  );
  const command = root(s, middle);
  const review = await s.reviewJob(command);
  if (
    review.status !== 'review' ||
    !review.downstream?.[0].requires.includes('notify')
  )
    throw new Error('Review omitted a transitive effect');
  const first = await s.runChange(command);
  return { first, middle, leaf };
}
async function insert(s: Fixture, code = 'source') {
  const id = randomUUID();
  const result = await s.run(s.a, s.save(id, { code, phase: 'a' }));
  if (result.status !== 'ok') throw new Error('Cannot create source');
  return id;
}
async function interrupt(s: Fixture) {
  const first = s.worker();
  const execute = first.execute.bind(first);
  const interruption = new Error('Worker interrupted after commit');
  let delivery: Claim | undefined;
  first.execute = async claim => {
    await execute(claim);
    delivery = claim;
    throw interruption;
  };
  try {
    await first.drain();
  } catch (e) {
    if (e !== interruption) throw e;
  }
  if (!delivery) throw new Error('No leased execution');
  return delivery;
}

export function registerChainCases(jobs: typeof jobFixture) {
  if (
    process.env.QA_SPLIT_JOB_RECOVERY === '1' &&
    process.env.QA_RECORD_CHAIN_RECOVERY === '1'
  )
    test('split worker recovery Y04 three-step chain crosses an actual process death after the first commit', async t => {
      t.timeout(180000);
      const { assertPostcommitRestart } = await import('./job-recovery');
      t.false(globalThis.env.isWorker);
      const s = await jobs(t);
      const { first, middle, leaf } = await chain(s);
      const id = await insert(s);
      for (const client of [s.a, s.b, s.c, s.other]) {
        client.disconnect();
        t.false(client.connected);
      }
      const read = () => s.db.$queryRaw<
        {
          schedule_id: string;
          state: string;
          effects: number;
          events: number;
          receipts: number;
        }[]
      >`
        SELECT j.schedule_id,j.state,
          (SELECT count(*)::int FROM extension_job_effects WHERE job_id=j.id) AS effects,
          (SELECT count(*)::int FROM extension_record_events WHERE operation_id=j.operation_id AND triggered) AS events,
          (SELECT count(*)::int FROM extension_record_receipts WHERE operation_id=j.operation_id AND retry_key=j.id) AS receipts
        FROM extension_jobs j JOIN extension_schedules s ON s.id=j.schedule_id
        WHERE s.workspace_id=${s.workspaceId} ORDER BY jsonb_array_length(j.chain->'path')`;
      const done = { state: 'completed', effects: 0, events: 1, receipts: 1 };
      const root = { schedule_id: first.id, ...done };
      await assertPostcommitRestart(t, first.id, 'verify-event', async () => {
        t.deepEqual(await read(), [
          root,
          {
            schedule_id: middle.id,
            state: 'waiting',
            effects: 0,
            events: 0,
            receipts: 0,
          },
        ]);
      });
      t.deepEqual(await read(), [
        root,
        { schedule_id: middle.id, ...done },
        { schedule_id: leaf.id, ...done, effects: 1 },
      ]);
      const [stored] = await s.db.$queryRaw<
        { fields: object }[]
      >`SELECT fields FROM extension_records
        WHERE workspace_id=${s.workspaceId} AND record_id=${id}::uuid`;
      t.deepEqual(stored.fields, {
        code: 'source',
        phase: 'b',
        estimate: 7,
        private: 'complete',
      });
    });

  test('record chains Y04 three authorized steps survive closed clients, duplicate claims and a worker restart', async t => {
    const s = await jobs(t);
    const { first, middle, leaf } = await chain(s);
    // This ordinary unlinked trigger can never consume a trigger write.
    const ordinary = await s.runChange(
      s.schedule([act({ estimate: 99 })], {
        trigger: { actions: ['update'], fields: ['phase'] },
      })
    );
    const id = await insert(s);
    for (const socket of [s.a, s.b, s.c, s.other]) socket.disconnect();
    const committed = await interrupt(s);
    t.is(committed.schedule, first.id);
    await s.worker().execute(committed);
    const lost = await s.claim();
    t.is(lost.schedule, middle.id);
    await s.db
      .$executeRaw`UPDATE extension_jobs SET available_at=clock_timestamp()-interval '1 second'
      WHERE id=${lost.job}::uuid`;
    const recovered = await s.claim();
    t.is(recovered.job, lost.job);
    t.not(recovered.lease, lost.lease);
    await Promise.all([
      s.worker().execute(lost),
      s.worker().execute(recovered),
    ]);
    await Promise.all([s.worker().drain(), s.worker().drain()]);
    t.is(await claimJob(s.db), undefined);
    const rows = await s.db.$queryRaw<
      {
        id: string;
        schedule_id: string;
        source_event: string;
        state: string;
        chain: unknown;
        effects: number;
        events: number;
      }[]
    >`SELECT j.id,j.schedule_id,j.source_event,j.state,j.chain,
      (SELECT count(*)::int FROM extension_job_effects WHERE job_id=j.id) AS effects,
      (SELECT count(*)::int FROM extension_record_events WHERE operation_id=j.operation_id AND triggered) AS events
      FROM extension_jobs j JOIN extension_schedules s ON s.id=j.schedule_id
      WHERE s.workspace_id=${s.workspaceId} ORDER BY jsonb_array_length(j.chain->'path')`;
    t.deepEqual(
      rows.map(r => r.schedule_id),
      [first.id, middle.id, leaf.id]
    );
    t.false(rows.some(r => r.schedule_id === ordinary.id));
    t.true(rows.every(r => r.state === 'completed' && r.events === 1));
    t.deepEqual(
      rows.map(r => r.effects),
      [0, 0, 1]
    );
    const labels = rows.map(r => lineage.parse(r.chain));
    t.is(new Set(labels.map(x => x.execution)).size, 1);
    t.true(labels.every(x => x.rootEvent === rows[0].source_event));
    t.deepEqual(
      labels.map(x => x.parentEvent),
      [undefined, rows[0].source_event, rows[1].source_event]
    );
    t.deepEqual(
      labels.map(x => x.parentRun),
      [undefined, rows[0].id, rows[1].id]
    );
    t.deepEqual(
      labels.map(x => x.ruleRevision),
      [first.revision, middle.revision, leaf.revision]
    );
    t.deepEqual(labels[2].path, [first.id, middle.id, leaf.id]);
    const [stored] = await s.db.$queryRaw<
      { fields: object }[]
    >`SELECT fields FROM extension_records
      WHERE workspace_id=${s.workspaceId} AND record_id=${id}::uuid`;
    t.deepEqual(stored.fields, {
      code: 'source',
      phase: 'b',
      estimate: 7,
      private: 'complete',
    });
  });

  test('record chains Y04 cancellation fences a leased child without stopping independent runs or replaying committed events', async t => {
    const s = await jobs(t);
    const { first, middle, leaf } = await chain(s);
    await insert(s);
    await interrupt(s);
    const held = await s.claim();
    const [run] = (await s.runs(first.id)).items;
    t.is(run.state, 'completed');
    t.is(run.chain?.depth, 1);
    t.deepEqual(Object.keys(run.chain ?? {}).sort(), ['depth', 'execution']);
    const cancelled = await s.runChange({
      kind: 'cancelChain',
      ...ref(first),
      job: run.id,
    });
    await s.worker().execute(held);
    t.is((await s.runs(middle.id)).items[0].state, 'cancelled');
    t.is((await s.runs(first.id)).items[0].chain?.stop, 'cancelled');
    t.is((await s.runs(leaf.id)).items.length, 0);
    await insert(s, 'independent');
    await s.worker().drain();
    const replay = await s.runChange({
      kind: 'replay',
      ...ref(cancelled),
      after: null,
    });
    await s.worker().drain();
    t.is((await s.runs(first.id)).items.length, 2);
    t.is((await s.runs(middle.id)).items.length, 2);
    const finish = (await s.runs(leaf.id)).items;
    t.is(finish.length, 1);
    t.is(finish[0].state, 'completed');
    t.is(finish[0].chain?.depth, 3);
    t.not(finish[0].chain?.execution, run.chain?.execution);
    t.not(replay.revision, cancelled.revision);
    t.deepEqual(
      await s.reviewJob({ kind: 'replay', ...ref(leaf), after: null }),
      invalid
    );
  });

  test('record chains Y04 a revoked right is never inherited from an earlier step', async t => {
    const s = await jobs(t);
    const { middle } = await chain(s);
    await insert(s);
    await interrupt(s);
    const leased = await s.claim();
    t.is(leased.schedule, middle.id);
    await s.enroll(s.enrollment.policyVersion, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', field: 'estimate', roles: [] }],
      },
    });
    await s.worker().execute(leased);
    await s.worker().drain();
    const [summary] = await s.db.$queryRaw<
      { state: string; count: number }[]
    >`SELECT state,
      (SELECT count(*)::int FROM extension_record_events WHERE workspace_id=${s.workspaceId}) AS count
      FROM extension_jobs WHERE id=${leased.job}::uuid`;
    t.is(summary.count, 2);
    t.is(summary.state, 'revoked');
  });

  test('record chains Y04 approvals reject foreign, stale, unlinked, duplicate and self-referencing destinations', async t => {
    const s = await jobs(t);
    const other = await jobs(t);
    const child = await s.runChange(linked(s, [act({ estimate: 4 })], 'phase'));
    const external = await other.runChange(
      linked(other, [act({ estimate: 4 })], 'phase')
    );
    t.deepEqual(await s.reviewJob(root(s, external)), stale);
    t.deepEqual(
      await s.reviewJob(root(s, { ...child, revision: randomUUID() })),
      stale
    );
    const ordinary = await s.runChange(
      s.schedule([act({ estimate: 2 })], {
        trigger: { actions: ['update'], fields: ['phase'] },
      })
    );
    t.deepEqual(await s.reviewJob(root(s, ordinary)), stale);
    const self = { id: randomUUID(), revision: randomUUID() };
    t.deepEqual(await s.reviewJob({ ...root(s, self), id: self.id }), invalid);
    for (const edges of [
      [ref(child), ref(child)],
      Array.from({ length: 5 }, () => ({
        id: randomUUID(),
        revision: randomUUID(),
      })),
    ])
      t.false(
        jobTrigger.safeParse({
          actions: ['create'],
          fields: ['phase'],
          downstream: edges,
        }).success
      );
    const command = root(s, child);
    const plan = await s.reviewJob(command);
    if (plan.status !== 'review') throw new Error('Expected review');
    await s.runChange({ kind: 'pause', ...ref(child) });
    t.deepEqual(await s.applyJob(command, plan.review), stale);
  });

  test('record chains Y04 runtime loop detection stops a restored cyclic rule once', async t => {
    const s = await jobs(t);
    const child = await s.runChange(linked(s, [act({ estimate: 4 })], 'phase'));
    await s.runChange(root(s, child));
    // Public creation requires a live prior revision, so a cycle cannot
    // normally be approved. Simulate an inconsistent restored rule graph.
    const refs = [ref(child)];
    const summaries = [{ ...ref(child), steps: ['updateEvent'], requires: [] }];
    await s.db.$executeRaw`UPDATE extension_schedules SET definition=
      jsonb_set(jsonb_set(definition,'{draft,trigger,downstream}',${JSON.stringify(refs)}::jsonb),
        '{downstream}',${JSON.stringify(summaries)}::jsonb) WHERE id=${child.id}::uuid`;
    await insert(s);
    t.is((await s.worker().drain()).attempted, 2);
    t.is((await s.worker().drain()).attempted, 0);
    t.is((await s.runs(child.id)).items[0].chain?.stop, 'loop');
  });

  test('record chains Y04 four levels and the shared deadline bound a chain', async t => {
    const s = await jobs(t);
    const last = await s.runChange(
      linked(s, [act({ private: 'must not run' })], 'estimate')
    );
    const fourth = await s.runChange(
      linked(s, [act({ estimate: 2 })], 'phase', last)
    );
    const third = await s.runChange(
      linked(s, [act({ phase: 'a' })], 'estimate', fourth)
    );
    const second = await s.runChange(
      linked(s, [act({ estimate: 1 })], 'phase', third)
    );
    const first = await s.runChange(root(s, second));
    await insert(s);
    t.is((await s.worker().drain()).attempted, 4);
    t.is((await s.runs(last.id)).items.length, 0);
    t.is((await s.runs(fourth.id)).items[0].chain?.stop, 'depth');
    await s.runChange({ kind: 'cancel', ...ref(first) });
    const later = await s.runChange(
      linked(s, [act({ estimate: 5 })], 'phase', undefined, {
        delayMinutes: 20,
      })
    );
    const delayed = await s.runChange(root(s, later, [act({ phase: 'b' })]));
    await insert(s, 'delayed');
    await s.worker().drain();
    const [result] = (await s.runs(delayed.id)).items;
    t.is(result.state, 'completed');
    t.is(result.chain?.stop, 'deadline');
    t.is((await s.runs(later.id)).items.length, 0);
  });

  for (const reason of ['fanout', 'actions'] as const)
    test(
      'record chains Y04 transactional ' +
        reason +
        ' limits include all records written in one operation',
      async t => {
        const s = await jobs(t);
        const anchor = await insert(s, 'reference');
        const lookups =
          reason === 'actions'
            ? Array.from({ length: 5 }, () => ({
                kind: 'lookup',
                fields: ['code'],
                id: anchor,
              }))
            : [];
        const child = await s.runChange(
          linked(s, [...lookups, act({ estimate: 2 })], 'phase', undefined, {
            actions: ['create'],
          })
        );
        const first = await s.runChange(
          root(
            s,
            child,
            Array.from({ length: 5 }, (_, i) => ({
              kind: 'create',
              values: { code: 'copy-' + i, phase: 'b' },
            }))
          )
        );
        await insert(s);
        await s.worker().drain();
        const branch = (await s.runs(first.id)).items[0];
        t.is(branch.chain?.stop, reason);
        t.is(
          (await s.runs(child.id)).items.length,
          reason === 'actions' ? 1 : 4
        );
      }
    );
}
