import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import ava from 'ava';

import { claimDelivery } from '../../core/extensions/record-delivery-queue';
import { expandDeliveries } from '../../core/extensions/record-fanout';
import { scheduleDue } from '../../core/extensions/record-job-queue';
import type {
  approvalFixture,
  deliveryFixture,
  jobFixture,
} from './gateway.spec';

const denied = { status: 'error', code: 'permission_denied' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const type = 'entry';

export function registerAuthorizationCases(
  approvals: typeof approvalFixture,
  jobs: typeof jobFixture,
  delivery: typeof deliveryFixture
) {
  ava.serial(
    'Y10 an unrelated edit preserves a pending quorum, while the old interactive ticket expires',
    async t => {
      const s = await approvals(t, false, true);
      const stored = await s.act(s.a, s.submit);
      const vote = s.decision(stored.revision);
      await s.act(s.b, vote);
      const old = await s.preview(s.d, vote);
      let next = s.enrollment;
      for (let i = 0; i < 18; i++) {
        const policy = {
          ...next.policy,
          scopes: next.policy.scopes?.map(area =>
            area.key === 'south'
              ? {
                  ...area,
                  bindings: [
                    { native: 'admin', role: 'owner' },
                    {
                      accountId: s.reviewers[0],
                      role: 'author',
                      expiresAt: Date.now() + 10000 + i,
                    },
                  ],
                }
              : area
          ),
        };
        next = await s.enroll(next.policyVersion, { policy });
      }
      t.deepEqual(await s.apply(s.d, vote, old), stale);
      const live = await s.get(s.d);
      t.is(live.revision, stored.revision);
      t.is(live.decisions.length, 1);
      t.is((await s.act(s.d, vote)).state, 'applied');
      const changed = await s.run(s.a, { action: 'get', id: s.row.id });
      if (changed.status !== 'ok') throw new Error('Missing reviewed write');
      t.is(changed.record.values.estimate, 11);
    }
  );

  ava.serial(
    'Y10 row restrictions preserve sibling votes but protect the original record and unknown locations',
    async t => {
      for (const where of ['sibling', 'same', 'unknown'] as const) {
        const s = await approvals(t, false, true);
        const other = await s.run(
          s.a,
          s.save(randomUUID(), { zone: 'south', code: 'other' })
        );
        if (other.status !== 'ok') throw new Error('Missing sibling row');
        const stored = await s.act(s.a, s.submit);
        const vote = s.decision(stored.revision);
        t.is((await s.act(s.b, vote)).state, 'pending');
        const record =
          where === 'sibling'
            ? other.record.id
            : where === 'same'
              ? s.row.id
              : randomUUID();
        const policy = s.enrollment.policy;
        await s.enroll(s.enrollment.policyVersion, {
          policy: {
            ...policy,
            restrictions: [
              ...policy.restrictions,
              { type, record, roles: ['owner'] },
            ],
          },
        });
        if (where === 'sibling') {
          t.is((await s.get(s.d)).decisions.length, 1);
          t.is((await s.act(s.d, vote)).state, 'applied');
        } else {
          t.deepEqual(
            await s.ask(s.d, { action: 'approval-plan', change: vote }),
            denied
          );
          const current = await s.run(s.a, { action: 'get', id: s.row.id });
          if (current.status !== 'ok') throw new Error('Missing original row');
          t.is(current.record.version, s.row.version);
        }
      }
    }
  );

  ava.serial(
    'Y10 a required grant or guard cannot be removed and re-added to revive old votes',
    async t => {
      for (const mode of ['role', 'guard'] as const) {
        const s = await approvals(t, false, true);
        const stored = await s.act(s.a, s.submit);
        const vote = s.decision(stored.revision);
        t.is((await s.act(s.b, vote)).state, 'pending');
        const old = await s.preview(s.d, vote);
        const policy = s.enrollment.policy;
        const changed = await s.enroll(s.enrollment.policyVersion, {
          policy: {
            ...policy,
            scopes: policy.scopes?.map(area =>
              area.key !== 'north'
                ? area
                : mode === 'guard'
                  ? {
                      ...area,
                      policies: [
                        {
                          type,
                          rules: [
                            {
                              kind: 'approval',
                              fields: ['estimate'],
                              required: 1,
                            },
                          ],
                        },
                      ],
                    }
                  : {
                      ...area,
                      bindings: area.bindings.filter(b => b.role !== 'author'),
                    }
            ),
          },
        });
        await s.enroll(changed.policyVersion, { policy });
        t.deepEqual(await s.apply(s.d, vote, old), denied);
        t.deepEqual(
          await s.ask(s.d, { action: 'approval-plan', change: vote }),
          denied
        );
        const current = await s.run(s.a, { action: 'get', id: s.row.id });
        if (current.status !== 'ok') throw new Error('Missing original row');
        t.is(current.record.version, s.row.version);
      }
    }
  );

  ava.serial(
    'Y10 only the schedule in the edited scope loses authority, including work already claimed',
    async t => {
      const s = await jobs(t, false, true);
      const area = (key: string, enabled = true) => ({
        key,
        bindings: enabled ? s.policy.bindings : [],
      });
      const make = (south: boolean) => ({
        ...s.policy,
        scopes: [area('north'), area('south', south)],
      });
      const approved = await s.enroll(s.enrollment.policyVersion, {
        policy: make(true),
      });
      const schedule = async (zone: string) => {
        const entry = await s.runChange(
          s.schedule([{ kind: 'create', values: { zone, code: zone } }])
        );
        t.true(await scheduleDue(s.db));
        const claim = await s.claim();
        t.is(claim.schedule, entry.id);
        return claim;
      };
      const accepted = await schedule('north'),
        removed = await schedule('south');
      const edited = await s.enroll(approved.policyVersion, {
        policy: make(false),
      });
      await s.enroll(edited.policyVersion, { policy: make(true) });
      await Promise.all([
        s.worker().execute(accepted),
        s.worker().execute(removed),
      ]);
      t.is((await s.runs(accepted.schedule)).items[0].state, 'completed');
      t.false(
        (await s.runs(removed.schedule)).items.some(
          item => item.state === 'completed'
        )
      );
      const page = await s.query(s.a);
      if (page.status !== 'page') throw new Error('No schedule results');
      t.is(page.total, 1);
      t.is(page.items[0].values.zone, 'north');
    }
  );

  ava.serial(
    'Y10 scoped schedules track lookups, references and batch destinations independently of the write scope',
    async t => {
      const s = await jobs(t, true, true);
      const make = (scope: string) => ({
        ...s.policy,
        scopes: ['north', 'south', 'remote'].map(key => ({
          key,
          bindings: s.policy.bindings,
          ...(key === scope
            ? {
                policies: [
                  { type, rules: [{ kind: 'require', field: 'code' }] },
                ],
              }
            : {}),
        })),
      });
      const start = await s.enroll(s.enrollment.policyVersion, {
        policy: make(''),
      });
      const ref = await s.run(
        s.a,
        s.save(randomUUID(), { zone: 'south', code: 'lookup', phase: 'a' })
      );
      if (ref.status !== 'ok') throw new Error('No lookup row');
      const create = (code: string) => ({ zone: 'north', phase: 'a', code });
      const lookup = await s.runChange(
        s.schedule([
          { kind: 'lookup', id: ref.record.id, fields: ['code'] },
          { kind: 'create', values: create('fromlookup') },
        ])
      );
      const target = await s.runChange(
        s.schedule([
          {
            kind: 'create',
            values: { ...create('reference'), related: ref.record.id },
          },
        ])
      );
      const batch = await s.runChange(
        s.schedule([], {
          batch: {
            size: 2,
            changes: [
              { action: 'create', id: randomUUID(), values: create('batch1') },
              { action: 'create', id: randomUUID(), values: create('batch2') },
            ],
          },
        })
      );
      const other = await s.enroll(start.policyVersion, {
        policy: make('remote'),
      });
      await s.enroll(other.policyVersion, { policy: make('south') });
      await s.worker().drain();
      for (const item of [lookup, target])
        t.false(
          (await s.runs(item.id)).items.some(r => r.state === 'completed')
        );
      t.is((await s.runs(batch.id)).items[0].state, 'completed');
      const page = await s.query(s.a);
      if (page.status !== 'page') throw new Error('Missing results');
      t.is(page.total, 3);
    }
  );

  ava.serial(
    'Y10 a moved lookup invalidates its prompt, active schedule and pending claim after policy replacement',
    async t => {
      const s = await jobs(t, false, true);
      const policy = (enable = true) => ({
        ...s.policy,
        scopes: [
          { key: 'north', bindings: s.policy.bindings },
          { key: 'south', bindings: enable ? s.policy.bindings : [] },
        ],
      });
      const current = await s.enroll(s.enrollment.policyVersion, {
        policy: policy(),
      });
      const base = await s.run(
        s.a,
        s.save(randomUUID(), { zone: 'north', code: 'root' })
      );
      if (base.status !== 'ok') throw new Error('Missing source');
      const lookup = () =>
        s.schedule([
          { kind: 'lookup', id: base.record.id, fields: ['code'] },
          { kind: 'create', values: { zone: 'north', code: randomUUID() } },
        ]);
      const reviewed = lookup();
      const planned = await s.reviewJob(reviewed);
      if (planned.status !== 'review') throw new Error('No job review');
      const schedule = await s.runChange(lookup());
      t.true(await scheduleDue(s.db));
      const claim = await s.claim();
      t.is(claim.schedule, schedule.id);
      const changed = await s.run(
        s.a,
        s.save(base.record.id, { zone: 'south' }, base.record.version)
      );
      if (changed.status !== 'ok') throw new Error('Missing move');
      t.deepEqual(await s.applyJob(reviewed, planned.review), stale);
      const revoked = await s.enroll(current.policyVersion, {
        policy: policy(false),
      });
      await s.enroll(revoked.policyVersion, { policy: policy() });
      // A round trip cannot rebind the job to its old consent.
      t.is(
        (
          await s.run(
            s.a,
            s.save(base.record.id, { zone: 'north' }, changed.record.version)
          )
        ).status,
        'ok'
      );
      await s.worker().execute(claim);
      t.false(
        (await s.runs(schedule.id)).items.some(r => r.state === 'completed')
      );
      const page = await s.query(s.a);
      if (page.status !== 'page') throw new Error('No results');
      t.is(page.total, 1);
    }
  );

  ava.serial(
    'Y10 subscription-only follows carry independently and cannot silently move scopes',
    async t => {
      const s = await delivery(t, true);
      const policy = (all = true) => ({
        ...s.policy,
        scopes: [
          { key: 'north', bindings: s.policy.bindings },
          { key: 'south', bindings: s.policy.bindings },
          { key: 'other', bindings: all ? s.policy.bindings : [] },
        ],
      });
      const current = await s.enroll(s.enrollment.policyVersion, {
        policy: policy(),
      });
      const row = await s.writeRecord({ zone: 'north' });
      const follow = () =>
        s.follow({ selectors: [{ kind: 'subscription', records: [row.id] }] });
      const active = await s.saveRoute(follow(), s.b);
      await s.enroll(current.policyVersion, { policy: policy(false) });
      const changed = await s.run(
        s.a,
        s.save(row.id, { estimate: 3 }, row.version)
      );
      if (changed.status !== 'ok') throw new Error('Missing update');
      await s.worker().drain();
      const received = await s.inbox(s.b);
      t.is(received.items.length, 1);
      const another = follow();
      const preview = await s.reviewRoute(another, s.b);
      if (preview.status !== 'review')
        throw new Error('No subscription review');
      t.is(
        (
          await s.run(
            s.a,
            s.save(row.id, { zone: 'south' }, changed.record.version)
          )
        ).status,
        'ok'
      );
      t.deepEqual(await s.publish(another, preview.review, s.b), stale);
      await s.worker().drain();
      t.is((await s.inbox(s.b)).items.length, 0);
      const routes = await s.requestRoute(s.b, {
        action: 'routes',
        kind: 'follow',
      });
      if (routes.status !== 'routes') throw new Error('Missing follows');
      t.is(routes.items.find(r => r.id === active.id)?.state, 'inactive');
    }
  );

  ava.serial(
    'Y10 signed intake and a claimed outbound delivery respect the reviewed scope through policy changes',
    async t => {
      const s = await delivery(t, true);
      const make = (key: string) => ({
        ...s.policy,
        scopes: ['north', 'south'].map(area => ({
          key: area,
          bindings: s.policy.bindings,
          ...(area === key
            ? {
                policies: [
                  { type, rules: [{ kind: 'require', field: 'code' }] },
                ],
              }
            : {}),
        })),
      });
      const current = await s.enroll(s.enrollment.policyVersion, {
        policy: make(''),
      });
      const receive = ['zone', 'code', 'estimate'];
      await s.write([
        { ...s.profile, receive: { ...s.profile.receive, fields: receive } },
      ]);
      const consent = { ...s.link, receive, recordScope: 'north' };
      const approved = await s.act(consent);
      t.is(approved.recordScope, 'north');
      const input = (zone: string, sequence: number) =>
        s.post(approved.revision, {
          eventId: createRetryKey(),
          sequence,
          values: { code: randomUUID(), zone },
        });
      t.is((await input('south', 1)).status, 403);
      t.is((await s.state()).next, 1);
      t.is((await input('north', 1)).status, 200);
      const route = s.outgoing();
      const planned = await s.reviewRoute(route);
      if (planned.status !== 'review') throw new Error('No delivery plan');
      t.is(planned.destination?.recordScope, 'north');
      await s.saveRoute(route);
      const north = await s.writeRecord({ zone: 'north' });
      await expandDeliveries(s.db, 'changes');
      const claim = await claimDelivery(s.db);
      if (!claim) throw new Error('Missing outbound delivery');
      t.is(claim.record_id, north.id);
      const other = await s.enroll(current.policyVersion, {
        policy: make('south'),
      });
      t.is((await s.state()).state, 'active');
      await s.worker().execute(claim);
      t.is(s.transport.callCount, 1);
      await s.writeRecord({ zone: 'south' });
      await s.worker().drain();
      t.is(s.transport.callCount, 1);
      t.is((await input('north', 2)).status, 200);
      await s.enroll(other.policyVersion, { policy: make('north') });
      t.is((await s.state()).state, 'renewal_required');
      t.is((await input('north', 3)).status, 403);
      await s.writeRecord({ zone: 'north' });
      await s.worker().drain();
      t.is(s.transport.callCount, 1);
    }
  );

  ava.serial(
    'Y10 a scoped connection cannot change its boundary during renewal or claim unknown scopes',
    async t => {
      const s = await delivery(t, true);
      const consent = { ...s.link, receive: [], recordScope: 'north' };
      for (const recordScope of ['closed', 'missing']) {
        t.deepEqual(
          await s.request({
            action: 'connection-plan',
            step: { ...consent, recordScope },
          }),
          denied
        );
      }
      const result = await s.act(consent);
      const step = {
        ...consent,
        revision: result.revision,
        action: 'renew',
        recordScope: undefined,
      };
      t.deepEqual(await s.request({ action: 'connection-plan', step }), denied);
      t.is((await s.state()).recordScope, 'north');
      t.is((await s.act({ ...step, recordScope: 'north' })).state, 'active');
    }
  );
}
