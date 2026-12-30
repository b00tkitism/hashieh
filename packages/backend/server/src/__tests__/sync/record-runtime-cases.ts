import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import { policyRequest } from '@affine/realtime/records';
import ava, { type ExecutionContext } from 'ava';

import type {
  approvalFixture,
  jobFixture,
  recordFixture,
} from './gateway.spec';

const denied = { status: 'error', code: 'permission_denied' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const invalid = (
  field: string,
  code: 'required' | 'choice' | 'condition' | 'transition' | 'approval'
) => ({ status: 'invalid', issues: [{ field, code }] }) as const;
export function registerRuntimeCases(
  records: typeof recordFixture,
  approvals: typeof approvalFixture,
  jobs: typeof jobFixture
) {
  async function setup(t: ExecutionContext, tree = false) {
    const s = await records(t, false, false, tree);
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f => ({
          ...f,
          unique: false,
          ...(f.key === 'phase' && { required: true }),
        })),
        { key: 'zone', kind: 'text', required: !tree },
        { key: 'low', kind: 'number' },
        { key: 'high', kind: 'number' },
      ],
      scope: { field: 'zone', ...(tree && { inherit: true }) },
    });
    const make = (rules: object[] = [], south: object[] = []) => ({
      ...s.policy,
      scopes: [
        ['north', rules],
        ['south', south],
      ].map(([key, items]) => ({
        key,
        bindings: s.policy.bindings,
        ...(items.length
          ? { policies: [{ type: 'entry', rules: items }] }
          : {}),
      })),
    });
    const grant = (expected: string | null, policy: object) =>
      s.enroll(expected, { policy, definitions: [s.schema] });
    const enrolled = await grant(null, make());
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const write = async (values: object) => {
      const result = await s.run(
        s.a,
        s.save(randomUUID(), { phase: 'a', code: 'seed', ...values })
      );
      if (result.status !== 'ok')
        throw new Error('Unable to write row ' + JSON.stringify(result));
      return result.record;
    };
    return { ...s, grant, make, enrolled, write };
  }

  ava.serial(
    'runtime policies X05 entry roles and change roles can be distinct on a moved subtree',
    async t => {
      const s = await setup(t, true);
      const trunk = await s.write({ zone: 'north', rank: 1 });
      await s.write({ up: trunk.id, rank: 1 });
      const membership = { native: 'admin', role: 'creator' };
      const grant = s.make(
        [],
        [
          {
            kind: 'transition',
            field: 'phase',
            initial: [{ to: 'a', roles: ['creator'] }],
            edges: [],
          },
        ]
      );
      const permissions = {
        ...grant,
        roles: [
          ...grant.roles.map(r => ({
            ...r,
            actions: r.actions.filter(a => a !== 'create'),
          })),
          { key: 'creator', actions: ['view', 'create'] },
        ],
        bindings: [...grant.bindings, membership],
      };
      const noCreator = await s.grant(s.enrolled.policyVersion, permissions);
      const move = s.save(trunk.id, { zone: 'south' }, trunk.version);
      t.deepEqual(await s.run(s.a, move), invalid('phase', 'transition'));
      await s.grant(noCreator.policyVersion, {
        ...permissions,
        scopes: permissions.scopes.map(item => ({
          ...item,
          bindings: permissions.bindings,
        })),
      });
      t.is((await s.run(s.a, move)).status, 'ok');
    }
  );

  ava.serial(
    'runtime policies X05 X06 direct edits, transactions, and jobs enforce the same revised transition and approval',
    async t => {
      const s = await jobs(t, 'conditional', true);
      const id = randomUUID();
      const current = await s.run(
        s.a,
        s.save(id, { code: 'shared', zone: 'north', phase: 'a' })
      );
      if (current.status !== 'ok') throw new Error('Missing fixture');
      const revision = current.record.version;
      const publish = (expected: string, allowed: boolean) =>
        s.enroll(expected, {
          policy: {
            ...s.policy,
            scopes: [
              {
                key: 'north',
                bindings: s.policy.bindings,
                policies: [
                  {
                    type: 'entry',
                    rules: [
                      {
                        kind: 'transition',
                        field: 'phase',
                        initial: [{ to: 'a' }],
                        edges: allowed
                          ? [{ from: 'a', to: 'b', roles: ['owner'] }]
                          : [],
                      },
                      { kind: 'approval', fields: ['code'], required: 1 },
                    ],
                  },
                ],
              },
            ],
          },
        });
      const edit = { phase: 'b', estimate: 7 };
      const guarded = { code: 'protected' };
      const schedule = (values: object) =>
        s.schedule([{ kind: 'update', id, version: revision, values }]);
      const direct = (values: object) =>
        s.run(s.a, s.save(id, values, revision));
      const batch = (values: object) =>
        s.transaction(s.a, {
          action: 'plan',
          transaction: {
            retryKey: createRetryKey(),
            operations: [
              { type: 'entry', id, version: 1, expected: revision, values },
            ],
          },
        });
      const pending = await s.runChange(schedule(edit));
      const policy = await publish(s.enrollment.policyVersion, false);
      await s.worker().drain();
      const blocked = await s.run(s.a, { action: 'get', id });
      if (blocked.status !== 'ok') throw new Error('Expected item');
      t.is(blocked.record.version, revision);
      const prior = await s.runs(pending.id);
      t.false(prior.items.some(item => item.state === 'completed'));
      for (const [values, why] of [
        [edit, invalid('phase', 'transition')],
        [guarded, invalid('code', 'approval')],
      ] as const) {
        t.deepEqual(await direct(values), why);
        t.deepEqual(await batch(values), {
          status: 'rejected',
          index: 0,
          code: 'invalid',
          issues: [...why.issues],
        });
        t.deepEqual(await s.reviewJob(schedule(values)), {
          status: 'error',
          code: 'invalid',
        });
      }
      await publish(policy.policyVersion, true);
      t.is((await batch(edit)).status, 'review');
      t.deepEqual(await s.reviewJob(schedule(guarded)), {
        status: 'error',
        code: 'invalid',
      });
      const permitted = await s.runChange(schedule(edit));
      await s.worker().drain();
      t.is((await s.runs(permitted.id)).items[0].state, 'completed');
      const saved = await s.run(s.a, { action: 'get', id });
      if (saved.status !== 'ok') throw new Error('Missing result');
      t.is(saved.record.values.phase, 'b');
      t.is(saved.record.values.code, 'shared');
    }
  );

  ava.serial(
    'runtime policies X04 reviewed revisions validate open drafts, preserve audit and restore prior rules',
    async t => {
      const s = await setup(t);
      const { a, b } = s;
      const north = await s.write({ zone: 'north' });
      const south = await s.write({ zone: 'south' });
      const draft = { phase: 'b' };
      const held = await s.lease(b);
      const original = s.enrolled.policyVersion;
      const changed = await s.grant(
        original,
        s.make([
          {
            kind: 'require',
            field: 'low',
            when: [{ field: 'phase', op: 'eq', value: 'b' }],
          },
          { kind: 'allow', field: 'code', values: ['seed', 'other'] },
          {
            kind: 'check',
            test: { field: 'high', op: 'gte', other: 'low' },
            when: [{ field: 'low', op: 'present' }],
          },
        ])
      );
      t.deepEqual(
        await s.use(b, held, s.save(north.id, draft, north.version)),
        denied
      );
      t.is(
        (await s.run(b, s.save(south.id, draft, south.version))).status,
        'ok'
      );
      t.deepEqual(
        await s.run(b, s.save(north.id, draft, north.version)),
        invalid('low', 'required')
      );
      t.deepEqual(
        await s.run(b, {
          action: 'get',
          id: north.id,
          writable: {
            operation: 'change',
            fields: ['phase'],
            proposal: { values: draft, expected: north.version },
          },
        }),
        invalid('low', 'required')
      );
      t.deepEqual(
        await s.run(b, s.save(north.id, { code: 'else' }, north.version)),
        invalid('code', 'choice')
      );
      t.deepEqual(
        await s.run(b, s.save(north.id, { low: 2, high: 1 }, north.version)),
        invalid('high', 'condition')
      );
      t.deepEqual(
        await s.run(b, s.save(north.id, { code: null }, north.version)),
        invalid('code', 'required')
      );
      t.deepEqual(
        await s.check(
          a,
          s.approve(original, { policy: s.make(), definitions: [s.schema] })
        ),
        stale
      );
      const lookup = (revision: string) => ({
        action: 'policy-revision',
        revision,
      });
      t.deepEqual(await s.check(b, lookup(original)), denied);
      const seen = await s.check(a, lookup(changed.policyVersion));
      if (seen.status !== 'revision') throw new Error('Missing audit');
      t.is(seen.previous, original);
      t.is(seen.current?.approvedBy, s.owner.user.id);
      const prior = await s.check(a, lookup(original));
      if (prior.status !== 'revision' || !prior.current)
        throw new Error('Missing snapshot');
      t.deepEqual(prior.current.policy, s.enrolled.policy);
      const restored = await s.grant(
        changed.policyVersion,
        prior.current.policy
      );
      t.not(restored.policyVersion, original);
      t.is(
        (await s.run(b, s.save(north.id, draft, north.version))).status,
        'ok'
      );
    }
  );

  ava.serial(
    'runtime policies X04 reject malformed, undeclared, incompatible and over-budget rules before review',
    async t => {
      const s = await setup(t);
      const valid = (rules: object[]) =>
        policyRequest.safeParse({
          ...s.scope,
          task: s.approve(s.enrolled.policyVersion, {
            policy: s.make(rules),
            definitions: [s.schema],
          }),
        }).success;
      t.true(valid([{ kind: 'allow', field: 'low', values: [1, 2] }]));
      const move = {
        kind: 'transition',
        field: 'phase',
        initial: [{ to: 'a' }],
        edges: [{ from: 'a', to: 'b' }],
      };
      for (const rule of [
        { kind: 'require', field: 'none' },
        { kind: 'allow', field: 'phase', values: ['z'] },
        { kind: 'check', test: { field: 'high', op: 'lt', other: 'phase' } },
        {
          kind: 'check',
          test: { field: 'low', op: 'lt', value: 'not number' },
        },
        { ...move, retired: ['a'] },
        { ...move, edges: [{ from: 'b', to: 'a', roles: ['reader'] }] },
        { ...move, field: 'code' },
        {
          ...move,
          edges: [
            {
              from: 'a',
              to: 'b',
              when: Array.from({ length: 9 }, () => ({
                field: 'low',
                op: 'present',
              })),
            },
          ],
        },
        { kind: 'approval', fields: ['missing'], required: 1 },
        {
          kind: 'approval',
          fields: ['estimate'],
          reviewers: ['author'],
          required: 1,
        },
        {
          kind: 'approval',
          fields: ['estimate'],
          required: 1,
          callback: 'client',
        },
      ])
        t.false(valid([rule]));
      t.false(
        valid(
          Array.from({ length: 25 }, () => ({ kind: 'require', field: 'low' }))
        )
      );
      t.false(valid([move, move]));
    }
  );

  ava.serial(
    'runtime policies X04 inaccessible data cannot become a validation oracle',
    async t => {
      const s = await setup(t);
      const rows = [
        await s.write({ zone: 'north', private: 'masked' }),
        await s.write({ zone: 'north' }),
      ];
      await s.grant(
        s.enrolled.policyVersion,
        s.make([
          {
            kind: 'require',
            field: 'high',
            when: [{ field: 'private', op: 'present' }],
          },
        ])
      );
      for (const row of rows)
        t.deepEqual(
          await s.run(s.b, s.save(row.id, { low: 0 }, row.version)),
          denied
        );
      t.deepEqual(
        await s.run(s.a, s.save(rows[0].id, { low: 0 }, rows[0].version)),
        invalid('high', 'required')
      );
    }
  );

  ava.serial(
    'runtime policies X05 stable states use current roles, prerequisites and retirement in direct and atomic writes',
    async t => {
      const s = await setup(t);
      const transition = {
        kind: 'transition',
        field: 'phase',
        initial: [{ to: 'a' }],
        edges: [
          {
            from: 'a',
            to: 'b',
            roles: ['owner'],
            when: [{ field: 'low', op: 'gte', value: 1 }],
          },
        ],
      };
      const first = await s.grant(
        s.enrolled.policyVersion,
        s.make([transition])
      );
      const row = await s.write({ zone: 'north' });
      const edit = { phase: 'b', low: 1 };
      t.deepEqual(
        await s.run(
          s.a,
          s.save(randomUUID(), { zone: 'north', phase: 'b', code: 'no' })
        ),
        invalid('phase', 'transition')
      );
      t.deepEqual(
        await s.run(s.a, s.save(row.id, { phase: 'b' }, row.version)),
        invalid('phase', 'transition')
      );
      t.deepEqual(
        await s.run(s.b, s.save(row.id, edit, row.version)),
        invalid('phase', 'transition')
      );
      const transaction = {
        retryKey: createRetryKey(),
        operations: [
          {
            type: 'entry',
            version: 1,
            id: row.id,
            expected: row.version,
            values: edit,
          },
        ],
      };
      t.deepEqual(await s.transaction(s.b, { action: 'plan', transaction }), {
        status: 'rejected',
        index: 0,
        code: 'invalid',
        issues: [{ field: 'phase', code: 'transition' }],
      });
      const second = await s.grant(
        first.policyVersion,
        s.make([
          { ...transition, edges: [{ from: 'a', to: 'b', roles: ['author'] }] },
        ])
      );
      const changed = await s.run(s.b, s.save(row.id, edit, row.version));
      if (changed.status !== 'ok')
        throw new Error('Revised edge did not apply');
      const retire = {
        ...transition,
        retired: ['b'],
        edges: [{ from: 'b', to: 'a' }],
      };
      await s.grant(second.policyVersion, s.make([retire]));
      const older = await s.run(
        s.b,
        s.save(row.id, { low: 2 }, changed.record.version)
      );
      if (older.status !== 'ok')
        throw new Error('Retirement prevented maintaining an existing value');
      const released = await s.run(
        s.b,
        s.save(row.id, { phase: 'a' }, older.record.version)
      );
      if (released.status !== 'ok') throw new Error('Missing exit edge');
      t.deepEqual(
        await s.run(s.b, s.save(row.id, edit, released.record.version)),
        invalid('phase', 'transition')
      );
    }
  );

  ava.serial(
    'runtime policies X04 X05 validate descendants on inherited moves before changing access',
    async t => {
      const s = await setup(t, true);
      const root = await s.write({ zone: 'north', rank: 1, low: 3 });
      const child = await s.write({ up: root.id, rank: 1 });
      await s.grant(
        s.enrolled.policyVersion,
        s.make([], [{ kind: 'require', field: 'low' }])
      );
      t.deepEqual(
        await s.run(s.a, s.save(root.id, { zone: 'south' }, root.version)),
        denied
      );
      t.is(
        (await s.run(s.a, s.save(child.id, { low: 2 }, child.version))).status,
        'ok'
      );
      t.is(
        (await s.run(s.a, s.save(root.id, { zone: 'south' }, root.version)))
          .status,
        'ok'
      );
    }
  );

  ava.serial(
    'runtime policies X06 moving an ancestor cancels displayed tickets and frees the approval quota immediately',
    async t => {
      const s = await approvals(t, false, 'tree');
      const { a, b, db, workspaceId: w } = s;
      const created = await s.run(
        a,
        s.save(randomUUID(), { up: s.row.id, rank: 1, code: 'part' })
      );
      if (created.status !== 'ok') throw new Error('Missing contained row');
      const row = created.record;
      const submit = {
        ...s.submit,
        draft: {
          ...s.submit.draft,
          updates: [
            { id: row.id, version: row.version, values: { estimate: 19 } },
          ],
        },
      };
      const proposed = await s.act(a, submit);
      const next = { ...submit, id: randomUUID() };
      const held = await s.preview(a, next);
      const vote = s.decision(proposed.revision);
      const waiting = await s.preview(b, vote);
      await db.$executeRaw`
      WITH inserted AS (
        INSERT INTO extension_record_approvals
          (workspace_id,extension_id,type_id,request_id,requester_id,enrollment_id,
           policy_version,permission_generation,schema_version,revision,revision_number,status,expires_at)
        SELECT workspace_id,extension_id,type_id,gen_random_uuid(),requester_id,enrollment_id,
           policy_version,permission_generation,schema_version,gen_random_uuid(),1,status,expires_at
        FROM extension_record_approvals CROSS JOIN generate_series(1,63)
        WHERE workspace_id=${w} AND request_id=${submit.id}::uuid
        RETURNING workspace_id,extension_id,type_id,request_id,revision
      )
      INSERT INTO extension_record_proposals(workspace_id,extension_id,type_id,request_id,revision,draft,placement)
      SELECT i.workspace_id,i.extension_id,i.type_id,i.request_id,i.revision,p.draft,p.placement FROM inserted i
        CROSS JOIN extension_record_proposals p
        WHERE p.workspace_id=${w} AND p.request_id=${submit.id}::uuid`;
      const request = { action: 'approval-plan', change: next };
      t.deepEqual(await s.ask(a, request), { status: 'error', code: 'limit' });
      const move = await s.run(
        a,
        s.save(s.row.id, { zone: 'south' }, s.row.version)
      );
      if (move.status !== 'ok') throw new Error('Move denied');
      t.deepEqual(await s.apply(a, next, held), stale);
      t.deepEqual(await s.apply(b, vote, waiting), denied);
      t.deepEqual(await s.ask(b, { action: 'approval-pending', first: 1 }), {
        status: 'pending',
        items: [],
      });
      t.is((await s.ask(a, request)).status, 'review');
      // A protected existing value must not enter the guarded scope as a
      // side effect of a move, even with no direct field change.
      t.deepEqual(
        await s.run(
          a,
          s.save(s.row.id, { zone: 'north' }, move.record.version)
        ),
        invalid('estimate', 'approval')
      );
      t.is(
        (
          await s.run(
            a,
            s.save(
              s.row.id,
              { zone: 'north', estimate: null },
              move.record.version
            )
          )
        ).status,
        'ok'
      );
      t.deepEqual(
        await s.ask(b, { action: 'approval-get', id: submit.id }),
        denied
      );
      t.is((await s.ask(a, request)).status, 'review');
    }
  );

  ava.serial(
    'runtime policies X06 a pending creation cannot reclaim a retired UUID',
    async t => {
      const s = await approvals(t, false, true);
      const id = randomUUID();
      const held = await s.act(s.a, {
        ...s.submit,
        draft: {
          ...s.submit.draft,
          updates: [
            {
              id,
              version: null,
              values: { code: 'p', zone: 'north', estimate: 7 },
            },
          ],
        },
      });
      const result = await s.run(s.a, s.save(id, { code: 'p', zone: 'north' }));
      if (result.status !== 'ok')
        throw new Error('Expected unguarded insertion');
      const review = await s.remove(s.a, id, result.record.version);
      if (review.status !== 'review') throw new Error('Missing removal review');
      t.is(
        (await s.remove(s.a, id, result.record.version, review.review)).status,
        'removed'
      );
      t.deepEqual(await s.ask(s.b, { action: 'approval-pending', first: 1 }), {
        status: 'pending',
        items: [],
      });
      t.deepEqual(
        await s.ask(s.b, {
          action: 'approval-plan',
          change: s.decision(held.revision),
        }),
        stale
      );
    }
  );

  ava.serial(
    'runtime policies X06 mandatory decisions bind concurrent final votes to one guarded revision',
    async t => {
      const s = await approvals(t, false, true);
      const { a, b, d, row, submit } = s;
      const mutation = submit.draft.updates[0];
      t.deepEqual(
        await s.run(a, s.save(row.id, mutation.values, row.version)),
        invalid('estimate', 'approval')
      );
      const transaction = {
        retryKey: createRetryKey(),
        operations: [
          {
            type: 'entry',
            version: 1,
            id: row.id,
            expected: row.version,
            values: mutation.values,
          },
        ],
      };
      t.deepEqual(await s.transaction(a, { action: 'plan', transaction }), {
        status: 'rejected',
        index: 0,
        code: 'invalid',
        issues: [{ field: 'estimate', code: 'approval' }],
      });
      t.deepEqual(
        await s.ask(a, {
          action: 'approval-plan',
          change: { ...submit, draft: { ...submit.draft, required: 1 } },
        }),
        { status: 'error', code: 'invalid' }
      );
      const proposed = await s.act(a, submit);
      const vote = s.decision(proposed.revision);
      const one = await s.preview(b, vote),
        two = await s.preview(d, vote);
      const results = await Promise.all([
        s.apply(b, vote, one),
        s.apply(d, vote, two),
      ]);
      t.deepEqual(
        results
          .map(x => (x.status === 'saved' ? x.request.state : x.status))
          .sort(),
        ['applied', 'pending']
      );
      t.deepEqual(await s.apply(b, vote, one), stale);
      const final = await s.run(a, { action: 'get', id: row.id });
      if (final.status !== 'ok') throw new Error('No approved row');
      t.is(final.record.values.estimate, 11);
      t.deepEqual(
        await s.run(a, s.save(row.id, { estimate: 12 }, final.record.version)),
        invalid('estimate', 'approval')
      );
      const events = await s.changes(a, { id: row.id });
      if (events.status !== 'page') throw new Error('Missing history');
      t.is(events.events.length, 2);
    }
  );

  ava.serial(
    'runtime policies X06 guarded creation requires the exact proposed identity and the configured quorum',
    async t => {
      const s = await approvals(t, false, true);
      const id = randomUUID();
      const values = { code: 'new', zone: 'north', estimate: 7 };
      t.deepEqual(
        await s.run(s.a, s.save(id, values)),
        invalid('estimate', 'approval')
      );
      t.is(
        (
          await s.run(
            s.a,
            s.save(randomUUID(), { ...values, zone: 'south', code: 'free' })
          )
        ).status,
        'ok'
      );
      const draft = await s.act(s.a, {
        ...s.submit,
        draft: { ...s.submit.draft, updates: [{ id, version: null, values }] },
      });
      const vote = s.decision(draft.revision);
      t.is((await s.act(s.b, vote)).state, 'pending');
      t.is((await s.act(s.d, vote)).state, 'applied');
      const stored = await s.run(s.a, { action: 'get', id });
      if (stored.status !== 'ok') throw new Error('No approved creation');
      t.deepEqual(stored.record.values, values);
      t.deepEqual(
        await s.run(s.a, s.save(randomUUID(), { ...values, code: 'another' })),
        invalid('estimate', 'approval')
      );
    }
  );

  ava.serial(
    'runtime policies X06 policy replacement invalidates pending votes and stale approval tickets',
    async t => {
      const s = await approvals(t, false, true);
      const draft = await s.act(s.a, s.submit);
      const vote = s.decision(draft.revision);
      t.is((await s.act(s.b, vote)).state, 'pending');
      const pending = await s.preview(s.d, vote);
      await s.enroll(s.enrollment.policyVersion, {
        policy: s.enrollment.policy,
      });
      t.deepEqual(await s.apply(s.d, vote, pending), denied);
      t.deepEqual(
        await s.run(s.a, s.save(s.row.id, { estimate: 11 }, s.row.version)),
        invalid('estimate', 'approval')
      );
    }
  );
}
