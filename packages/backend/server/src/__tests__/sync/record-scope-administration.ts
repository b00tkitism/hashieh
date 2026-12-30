import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  RealtimeRequestName,
  RealtimeRequestOutputOf,
} from '@affine/realtime';
import { createRetryKey } from '@affine/realtime/record-commit';
import {
  recordQuotaReport,
  standardQuota,
} from '@affine/realtime/record-quota';
import {
  policyRequest,
  recordIdentity,
  type RecordReview,
} from '@affine/realtime/records';
import ava, { type ExecutionContext } from 'ava';
import Sinon from 'sinon';

import { RecordRights } from '../../core/extensions/permissions';
import { scheduleDue } from '../../core/extensions/record-job-queue';
import { ceiling } from '../../core/extensions/record-quota';
import { ParsedEnrollments } from '../../core/extensions/record-scope-cache';
import { WorkspaceMemberStatus, WorkspaceRole } from '../../models';
import type { jobFixture, recordFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof recordFixture>>;
type Client = Fixture['a'];
type Send = <Op extends RealtimeRequestName>(
  client: Client,
  op: Op,
  input: unknown
) => Promise<{ data: RealtimeRequestOutputOf<Op> } | { error: unknown }>;
const denied = { status: 'error', code: 'permission_denied' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const limit = { status: 'error', code: 'limit' } as const;
const version = { status: 'error', code: 'version' } as const;
const choiceIssue = {
  status: 'invalid',
  issues: [{ field: 'phase', code: 'choice' }],
} as const;
const owner = { role: 'owner', native: 'admin' };
const choice = (id: string, label = id) => ({ id, label });
const phase = { type: 'entry', field: 'phase' };
const options = [choice('a', 'Start'), choice('blue', 'Blue')];

async function addUser(s: Pick<Fixture, 'models' | 'db' | 'workspaceId'>) {
  const { id } = await s.db.user.create({
    data: {
      name: 'Synthetic member',
      email: randomUUID() + '@example.invalid',
    },
  });
  await s.models.workspaceUser.set(
    s.workspaceId,
    id,
    WorkspaceRole.Collaborator,
    { status: WorkspaceMemberStatus.Accepted }
  );
  return id;
}

export function registerScopeAdminCases(
  records: typeof recordFixture,
  request: Send,
  jobs: typeof jobFixture
) {
  async function setup(t: ExecutionContext, tree = false, secondary = false) {
    const s = await records(t, false, false, tree);
    const grant = {
      id: 'northLead',
      accountId: s.member.user.id,
      actions: ['membership', 'roles', 'rules', 'choices'],
      roles: ['reader', 'author'],
      expiresAt: Date.now() + 900000,
      descendants: true,
    };
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f =>
          f.key === 'phase'
            ? { ...f, options: ['a'], runtimeChoices: true, required: true }
            : { ...f, unique: false }
        ),
        { key: 'zone', kind: 'text', required: !tree },
      ],
      scope: {
        field: 'zone',
        ...(tree && { inherit: true }),
        counters: [{ key: 'number' }, { key: 'batch' }],
      },
    });
    if (secondary)
      Object.assign(s.privateSchema, {
        read: 'viewer',
        write: 'editor',
        scope: { field: 'site', counters: [{ key: 'sample' }] },
        fields: [
          { key: 'site', kind: 'text', required: true },
          {
            key: 'state',
            kind: 'choice',
            runtimeChoices: true,
            options: ['ready'],
            required: true,
          },
        ],
      });
    const definitions = secondary ? [s.schema, s.privateSchema] : [s.schema];
    const member = { role: 'author', accountId: s.member.user.id };
    const bindings = [owner, member];
    const north = {
      key: 'north',
      bindings,
      delegates: [grant],
      choices: [{ ...phase, options }],
      counterReaders: [{ type: 'entry', counter: 'number', roles: ['author'] }],
    };
    const child = { key: 'child', parent: 'north', bindings };
    const south = {
      key: 'south',
      bindings,
      choices: [{ ...phase, options: [choice('a'), choice('amber')] }],
    };
    const policy = {
      ...s.policy,
      roles: s.policy.roles.map(r =>
        r.key === 'author'
          ? { ...r, actions: ['view', 'create', 'change', 'export'] }
          : r
      ),
      bindings: [...s.policy.bindings, { native: 'editor', role: 'reader' }],
      scopes: [north, child, south],
    };
    const enroll = (expected: string | null, config: object = policy) =>
      s.enroll(expected, { policy: config, definitions });
    const prepare = async () => {
      t.is((await s.run(s.a, s.prepare)).status, 'ready');
      if (secondary)
        t.is(
          (
            await s.run(
              s.a,
              { action: 'prepare', schema: s.privateSchema },
              { type: 'private' }
            )
          ).status,
          'ready'
        );
    };
    const update = (expected: string, change: object, scope = 'north') => ({
      action: 'scope-update',
      scope,
      expected,
      change,
    });
    const page = async (client = s.b, scope = 'north', args: object = {}) => {
      const result = await s.check(client, {
        action: 'scope-members',
        scope,
        ...args,
      });
      if (result.status !== 'scope-members')
        throw new Error('Membership page refused ' + JSON.stringify(result));
      return result.page;
    };
    const review = async (task: object, client = s.b) => {
      const result = await s.check(client, task);
      if (result.status !== 'scope-review')
        throw new Error('Scope review refused ' + JSON.stringify(result));
      return result;
    };
    const apply = async (task: object, review: RecordReview, client = s.b) => {
      const answer = await request(client, 'workspace.records.apply', {
        request: {
          ...s.scope,
          ...(client === s.b && { accountId: s.member.user.id }),
          task,
        },
        review,
      });
      if (!('data' in answer)) throw new Error('Gateway rejected scope apply');
      return answer.data.result;
    };
    const commit = async (task: object, client = s.b) => {
      const { review: ticket } = await review(task, client);
      const result = await apply(task, ticket, client);
      if (result.status !== 'scope-saved')
        throw new Error('Scope apply refused ' + JSON.stringify(result));
      return result.receipt.policyVersion;
    };
    const write = async (values: object, client = s.a) => {
      const result = await s.run(
        client,
        s.save(randomUUID(), { phase: 'a', code: 'example', ...values })
      );
      if (result.status !== 'ok')
        throw new Error('Creation refused ' + JSON.stringify(result));
      return result.record;
    };
    const view = async (task: object, review?: unknown) => {
      const common = {
        ...s.scope,
        type: 'entry',
        version: 1,
        authority: await s.lease(s.a),
        task,
      };
      const response = review
        ? await request(s.a, 'workspace.records.views.apply', {
            ...common,
            review,
          })
        : await request(s.a, 'workspace.records.views', common);
      if (!('data' in response)) throw new Error('Gateway rejected view input');
      return response.data.result;
    };
    return {
      ...s,
      definitions,
      grant,
      memberBinding: member,
      north,
      child,
      south,
      policy,
      enroll,
      prepare,
      update,
      page,
      review,
      apply,
      commit,
      write,
      view,
    };
  }

  ava.serial(
    'record capacity Z16 a 65th option fails before changing any approved choices',
    async t => {
      const s = await setup(t);
      const grant = await s.enroll(null);
      await s.prepare();
      const items = [
        ...options,
        ...Array.from({ length: 62 }, (_, i) => choice('label' + i)),
      ];
      const change = { kind: 'choices', ...phase, options: items };
      const then = performance.now();
      const accepted = await s.commit(
        s.update(grant.policyVersion, change),
        s.a
      );
      const tooMany = s.update(accepted, {
        ...change,
        options: [...items, choice('excess')],
      });
      t.false(policyRequest.safeParse({ ...s.scope, task: tooMany }).success);
      t.true('error' in (await s.access(s.a, tooMany)));
      const visible = await s.check(s.b, {
        action: 'choice-values',
        scope: 'north',
        ...phase,
      });
      if (visible.status !== 'choice-values')
        throw new Error('Missing choice set');
      t.deepEqual(visible.page.options, items);
      t.is(visible.page.policyVersion, accepted);
      t.log(
        'Z16.choices',
        JSON.stringify({
          choices: items.length,
          boundaryMs: performance.now() - then,
        })
      );
    }
  );

  ava.serial(
    'scope administration Y01 named membership, inherited authority, grant audit and protected peers',
    async t => {
      const s = await setup(t);
      const accountId = await addUser(s);
      const initial = await s.enroll(null);
      const current = initial.policyVersion;
      const add = {
        kind: 'add',
        accountId,
        role: 'reader',
        expiresAt: s.grant.expiresAt - 1,
      };
      const task = s.update(current, add);
      t.deepEqual(await s.check(s.b, { action: 'inspect' }), denied);
      t.deepEqual(await s.check(s.b, s.approve(current)), denied);
      t.deepEqual(
        await s.check(s.b, { action: 'scope-members', scope: 'south' }),
        denied
      );
      t.deepEqual(await s.check(s.b, s.update(current, add, 'south')), denied);
      t.deepEqual(
        await s.check(s.b, task, { packageVersion: '2.0.0' }),
        denied
      );
      t.deepEqual(
        await s.check(s.b, task, { packageDigest: 'sha256:' + '5'.repeat(64) }),
        denied
      );
      for (const edit of [
        { ...add, role: 'owner' },
        { ...add, accountId: s.owner.user.id },
        { ...add, accountId: randomUUID() },
        { ...add, accountId: s.member.user.id },
        { ...add, expiresAt: s.grant.expiresAt + 1 },
        { kind: 'remove', accountId: s.member.user.id, role: 'author' },
        {
          kind: 'assign',
          accountId: s.member.user.id,
          role: 'reader',
          previous: 'author',
          expiresAt: add.expiresAt,
        },
      ])
        t.deepEqual(await s.check(s.b, s.update(current, edit)), denied);
      const visible = await s.page();
      t.deepEqual(visible.items, []);
      t.deepEqual(visible.roles, ['reader', 'author']);
      t.false('delegates' in visible);
      t.false('counterReaders' in visible);
      t.deepEqual((await s.page(s.b, 'child')).items, []);
      const { preview, review } = await s.review(task);
      t.deepEqual(preview, {
        scope: 'north',
        policyVersion: current,
        grant: 'northLead',
        previous: { bindings: [] },
      });
      t.deepEqual(
        await s.apply(s.update(current, { ...add, role: 'author' }), review),
        stale
      );
      const after = await s.commit(task);
      t.deepEqual((await s.page()).items, [
        { role: 'reader', accountId, expiresAt: add.expiresAt },
      ]);
      const nested = await s.commit(s.update(after, add, 'child'));
      t.deepEqual((await s.page(s.b, 'child')).items, (await s.page()).items);
      const audit = await s.db.$queryRaw<
        {
          account_id: string;
          scope_key: string;
          scope_grant: string;
          scope_operation: string;
          previous: string;
        }[]
      >`
      SELECT account_id,scope_key,scope_grant,scope_operation,previous FROM extension_access_audit WHERE revision=${nested}::uuid`;
      t.deepEqual(audit, [
        {
          account_id: s.member.user.id,
          scope_key: 'child',
          scope_grant: 'northLead',
          scope_operation: 'add',
          previous: after,
        },
      ]);
      const inspected = await s.check(s.a, { action: 'inspect' });
      if (inspected.status !== 'policy' || !inspected.current)
        throw new Error('Missing policy');
      t.deepEqual(inspected.current.policy.scopes?.[2], s.south);
      const assignment = s.update(nested, {
        ...add,
        kind: 'assign',
        previous: 'reader',
        role: 'author',
      });
      const { review: pending } = await s.review(assignment);
      const revoked = await s.enroll(nested, {
        ...s.policy,
        scopes: inspected.current.policy.scopes?.map(scope => {
          const { delegates: _, ...rest } = scope;
          return rest;
        }),
      });
      t.deepEqual(await s.apply(assignment, pending), denied);
      t.deepEqual(
        await s.check(s.b, { action: 'scope-members', scope: 'child' }),
        denied
      );
      t.is((await s.page(s.a)).policyVersion, revoked.policyVersion);
    }
  );

  ava.serial(
    'scope administration Y01 separate grants never expose approval guards or hidden predicates',
    async t => {
      const s = await setup(t);
      const accountId = await addUser(s);
      const expiresAt = s.grant.expiresAt - 100;
      const binding = { accountId, role: 'reader', expiresAt };
      const add = { kind: 'add', ...binding };
      const assign = {
        kind: 'assign',
        ...binding,
        role: 'author',
        previous: 'reader',
      };
      Object.assign(s.schema, {
        relationships: [
          {
            key: 'owns',
            from: 'record',
            fromType: 'entry',
            to: 'record',
            toType: 'entry',
            cardinality: 'many-to-many',
          },
        ],
      });
      const protectedRules = [
        { kind: 'approval', fields: ['code'], required: 1 },
        { kind: 'approval', fields: ['zone'], required: 1 },
        { kind: 'approval', fields: [], relationships: ['owns'], required: 1 },
        {
          kind: 'require',
          field: 'private',
          when: [{ field: 'private', op: 'present' }],
        },
      ];
      const make = (actions: string[], member = false, extra: object = {}) => ({
        ...s.policy,
        scopes: [
          {
            ...s.north,
            bindings: [...s.north.bindings, ...(member ? [binding] : [])],
            delegates: [
              {
                ...s.grant,
                actions,
                ...(!actions.includes('membership') &&
                  !actions.includes('roles') && { roles: undefined }),
                ...extra,
              },
            ],
            policies: [{ type: 'entry', rules: protectedRules }],
          },
          s.child,
          s.south,
        ],
      });
      const initial = await s.enroll(
        null,
        make(['membership'], false, { descendants: undefined })
      );
      const start = initial.policyVersion;
      t.deepEqual(
        await s.check(s.b, { action: 'scope-members', scope: 'child' }),
        denied
      );
      t.deepEqual(
        await s.check(s.b, s.update(start, { ...add, role: 'author' })),
        denied
      );
      const added = await s.commit(s.update(start, add));
      t.deepEqual(await s.check(s.b, s.update(added, assign)), denied);
      const roleOnly = await s.enroll(added, make(['roles'], true));
      const assigned = await s.commit(s.update(roleOnly.policyVersion, assign));
      t.is((await s.page()).items[0].role, 'author');
      t.deepEqual(
        await s.check(
          s.b,
          s.update(assigned, { kind: 'remove', accountId, role: 'author' })
        ),
        denied
      );
      const ruleOnly = await s.enroll(assigned, make(['rules'], true));
      const old = ruleOnly.policyVersion;
      const page = await s.page();
      t.deepEqual(page.items, []);
      t.false('policies' in page);
      for (const change of [
        assign,
        { kind: 'choices', ...phase, options },
        ...protectedRules.map(rule => ({
          kind: 'rules',
          type: 'entry',
          rules: [rule],
        })),
      ])
        t.deepEqual(await s.check(s.b, s.update(old, change)), denied);
      const policy = {
        kind: 'rules',
        type: 'entry',
        rules: [{ kind: 'require', field: 'estimate' }],
      };
      const edited = await s.commit(s.update(old, policy));
      t.deepEqual((await s.page()).policies, [
        { type: 'entry', rules: policy.rules },
      ]);
      t.deepEqual((await s.page(s.a)).policies, [
        { type: 'entry', rules: [...protectedRules, ...policy.rules] },
      ]);
      await s.enroll(
        edited,
        make(['roles'], true, { expiresAt: Date.now() - 1 })
      );
      t.deepEqual(
        await s.check(s.b, { action: 'scope-members', scope: 'north' }),
        denied
      );
    }
  );

  ava.serial(
    'scope administration Y01 Y10 unchanged narrow edits cannot revoke an unrelated schedule',
    async t => {
      const s = await jobs(t, false, true);
      const accountId = await addUser(s);
      const expiresAt = Date.now() + 120000;
      const member = { accountId, role: 'author', expiresAt };
      const grant = {
        id: 'lead',
        accountId: s.member.user.id,
        actions: ['roles', 'rules'],
        roles: ['author'],
        expiresAt,
      };
      const policy = {
        ...s.policy,
        scopes: [
          {
            key: 'north',
            bindings: [member, ...s.policy.bindings],
            delegates: [grant],
          },
          { key: 'south', bindings: s.policy.bindings },
        ],
      };
      const approved = await s.enroll(s.enrollment.policyVersion, { policy });
      const scheduled = await s.runChange(
        s.schedule([
          { kind: 'create', values: { zone: 'south', code: 'unrelated' } },
        ])
      );
      t.true(await scheduleDue(s.db));
      const claim = await s.claim();
      t.is(claim.schedule, scheduled.id);
      const check = (change: object) =>
        s.check(s.b, {
          action: 'scope-update',
          scope: 'north',
          expected: approved.policyVersion,
          change,
        });
      t.deepEqual(
        await check({ kind: 'rules', type: 'entry', rules: null }),
        version
      );
      t.deepEqual(
        await check({ kind: 'assign', previous: 'author', ...member }),
        version
      );
      const permitted = await check({
        kind: 'assign',
        previous: 'author',
        ...member,
        expiresAt: expiresAt - 1000,
      });
      t.is(permitted.status, 'scope-review');
      const current = await s.check(s.a, { action: 'inspect' });
      if (current.status !== 'policy') throw new Error('Missing policy');
      t.is(current.current?.policyVersion, approved.policyVersion);
      await s.worker().execute(claim);
      t.is((await s.runs(scheduled.id)).items[0].state, 'completed');
    }
  );

  ava.serial(
    'scope administration Y01 Y06 concurrent edits are revision checked, paged and replay safe',
    async t => {
      const s = await setup(t);
      const initial = await s.enroll(null);
      const expected = initial.policyVersion;
      const first = await s.page(s.a, 'north', { first: 1 });
      t.is(first.items.length, 1);
      t.truthy(first.next);
      t.is((await s.page(s.a, 'north', { after: first.next })).items.length, 1);
      const add = { kind: 'add', role: 'reader', accountId: 'userA' };
      const left = s.update(expected, add);
      const right = s.update(expected, { ...add, accountId: 'userB' }, 'south');
      const one = await s.review(left, s.a),
        two = await s.review(right, s.other);
      const result = await Promise.all([
        s.apply(left, one.review, s.a),
        s.apply(right, two.review, s.other),
      ]);
      t.is(result.filter(r => r.status === 'scope-saved').length, 1);
      t.is(
        result.filter(r => r.status === 'error' && r.code === 'stale').length,
        1
      );
      t.deepEqual(await s.apply(left, one.review, s.a), stale);
      t.deepEqual(
        await s.check(s.a, {
          action: 'scope-members',
          scope: 'north',
          after: first.next,
        }),
        stale
      );
      t.deepEqual(
        await s.check(s.a, {
          action: 'scope-members',
          scope: 'south',
          after: first.next,
        }),
        stale
      );
      const retry = result[0].status === 'scope-saved' ? right : left;
      await s.commit(
        { ...retry, expected: (await s.page(s.a)).policyVersion },
        s.a
      );
      t.true((await s.page(s.a)).items.some(b => b.accountId === 'userA'));
      t.true(
        (await s.page(s.a, 'south')).items.some(b => b.accountId === 'userB')
      );
    }
  );

  ava.serial(
    'scope administration Y02 published IDs stay reserved even before a type is prepared',
    async t => {
      const s = await setup(t);
      const north = {
        ...s.north,
        choices: [
          {
            ...phase,
            options: [choice('a'), { ...choice('blue'), retired: true }],
          },
        ],
      };
      const initial = await s.enroll(null, { ...s.policy, scopes: [north] });
      const replacement = {
        ...s.schema,
        fields: s.schema.fields.map(f =>
          f.key === 'phase'
            ? { ...f, runtimeChoices: undefined, options: ['a', 'blue'] }
            : f
        ),
      };
      const proposal = s.approve(initial.policyVersion, {
        policy: { ...s.policy, scopes: [{ ...north, choices: undefined }] },
        definitions: [replacement],
      });
      t.true(policyRequest.safeParse({ ...s.scope, task: proposal }).success);
      t.deepEqual(await s.check(s.a, proposal), version);
      await s.prepare();
      t.deepEqual(
        await s.run(
          s.a,
          s.save(randomUUID(), { zone: 'north', phase: 'blue', code: 'denied' })
        ),
        choiceIssue
      );
    }
  );

  ava.serial(
    'scope administration Y02 runtime sets keep saved views, historical values and retired tombstones',
    async t => {
      const s = await setup(t);
      const initial = await s.enroll(null);
      await s.prepare();
      const discover = (scope: string, client = s.b) =>
        s.check(client, { action: 'choice-values', scope, ...phase });
      const a = await discover('north'),
        b = await discover('south');
      if (a.status !== 'choice-values' || b.status !== 'choice-values')
        throw new Error('Missing option sets');
      t.deepEqual(a.page.options, options);
      t.deepEqual(
        await s.check(
          s.b,
          s.update(initial.policyVersion, {
            kind: 'choices',
            ...phase,
            options,
          })
        ),
        version
      );
      t.deepEqual(
        b.page.options.map(o => o.id),
        ['a', 'amber']
      );
      t.is(a.page.policyVersion, initial.policyVersion);
      t.deepEqual(await discover('unknown'), denied);
      t.deepEqual(
        await s.check(s.b, {
          action: 'choice-values',
          scope: 'north',
          type: 'entry',
          field: 'private',
        }),
        denied
      );
      const before = await s.write({ zone: 'north', phase: 'blue' });
      t.deepEqual(
        await s.run(
          s.a,
          s.save(randomUUID(), {
            zone: 'south',
            phase: 'blue',
            code: 'only-north',
          })
        ),
        choiceIssue
      );
      t.deepEqual(
        await s.run(s.a, s.save(before.id, { zone: 'south' }, before.version)),
        choiceIssue
      );
      const filter = { field: 'phase', op: 'eq', value: 'blue' };
      const view = {
        id: randomUUID(),
        visibility: 'shared',
        expected: null,
        definition: {
          name: 'Old entries',
          visibility: 'shared',
          layout: 'table',
          columns: ['phase'],
          query: { filters: [filter] },
          default: false,
        },
      };
      const plan = await s.view({ action: 'plan', change: view });
      if (plan.status !== 'review')
        throw new Error('View refused ' + JSON.stringify(plan));
      t.is(
        (await s.view({ action: 'commit', change: view }, plan.review)).status,
        'saved'
      );
      const changed = [
        choice('green', 'Next'),
        choice('blue', 'Renamed'),
        choice('a', 'Start'),
      ];
      const rename = s.update(initial.policyVersion, {
        kind: 'choices',
        ...phase,
        options: changed,
      });
      const registered = await s.commit(rename);
      t.deepEqual(await s.check(s.b, rename), stale);
      const values = await discover('north');
      if (values.status !== 'choice-values')
        throw new Error('Missing renamed choices');
      t.deepEqual(values.page.options, changed);
      t.is(values.page.policyVersion, registered);
      t.deepEqual((await discover('south')).status, 'choice-values');
      const retired = changed.map(o =>
        o.id === 'blue' ? { ...o, retired: true } : o
      );
      const rules = [
        {
          kind: 'transition',
          field: 'phase',
          initial: [{ to: 'a' }, { to: 'green' }],
          edges: [
            { from: 'blue', to: 'green' },
            { from: 'a', to: 'green' },
          ],
        },
      ];
      const retire = { kind: 'choices', ...phase, options: retired, rules };
      const invalid = s.update(registered, {
        ...retire,
        rules: [{ ...rules[0], initial: [{ to: 'blue' }] }],
      });
      t.deepEqual(await s.check(s.a, invalid), version);
      const after = await s.commit(s.update(registered, retire), s.a);
      const page = await s.view({ action: 'open', id: view.id, page: {} });
      if (page.status !== 'opened')
        throw new Error('Historical filter no longer resolves');
      t.deepEqual(
        page.page.items.map(row => row.id),
        [before.id]
      );
      const old = await s.run(s.b, { action: 'get', id: before.id });
      if (old.status !== 'ok') throw new Error('Retired row unreadable');
      t.is(old.record.values.phase, 'blue');
      const next = await s.run(
        s.b,
        s.save(before.id, { estimate: 3 }, before.version)
      );
      if (next.status !== 'ok') throw new Error('Non-choice field blocked');
      const invalidValues = { phase: 'blue', zone: 'north', code: 'retired' };
      t.deepEqual(
        await s.run(s.a, s.save(randomUUID(), invalidValues)),
        choiceIssue
      );
      t.deepEqual(
        await s.transaction(s.a, {
          action: 'plan',
          transaction: {
            retryKey: createRetryKey(),
            operations: [
              {
                id: randomUUID(),
                type: 'entry',
                version: 1,
                values: invalidValues,
              },
            ],
          },
        }),
        {
          status: 'rejected',
          code: 'invalid',
          index: 0,
          issues: choiceIssue.issues,
        }
      );
      const moved = await s.run(
        s.b,
        s.save(before.id, { phase: 'green' }, next.record.version)
      );
      t.is(moved.status, 'ok');
      t.deepEqual(
        await s.check(s.a, s.update(after, { ...retire, options: changed })),
        version
      );
      const reset = { ...s.policy, scopes: [s.south] };
      const removed = await s.enroll(after, reset);
      t.deepEqual(
        await s.check(
          s.a,
          s.approve(removed.policyVersion, {
            policy: s.policy,
            definitions: s.definitions,
          })
        ),
        version
      );
      const restored = {
        ...s.policy,
        scopes: [{ ...s.north, choices: [{ ...phase, options: retired }] }],
      };
      await s.enroll(removed.policyVersion, restored);
      t.is((await discover('north')).status, 'choice-values');
    }
  );

  ava.serial(
    'scope administration Y02 inherited children cannot enter a scope that rejects their option IDs',
    async t => {
      const s = await setup(t, true);
      await s.enroll(null);
      await s.prepare();
      const root = await s.write({ zone: 'north', rank: 1 });
      const child = await s.write({ up: root.id, rank: 1, phase: 'blue' });
      t.deepEqual(
        await s.run(s.a, s.save(root.id, { zone: 'south' }, root.version)),
        denied
      );
      const update = await s.run(
        s.a,
        s.save(child.id, { phase: 'a' }, child.version)
      );
      t.is(update.status, 'ok');
      t.is(
        (await s.run(s.a, s.save(root.id, { zone: 'south' }, root.version)))
          .status,
        'ok'
      );
      const next = await s.run(
        s.a,
        s.save(
          child.id,
          { phase: 'blue' },
          update.status === 'ok' ? update.record.version : child.version
        )
      );
      t.deepEqual(next, choiceIssue);
    }
  );

  ava.serial(
    'scope administration Y08 per-number visibility checks issuing scope, projection, export and revocation',
    async t => {
      const s = await setup(t);
      // Allow full data export to verify that projection omits allocations.
      s.schema.fields = s.schema.fields.filter(f => f.key !== 'private');
      const config = {
        ...s.policy,
        scopes: [
          s.north,
          s.child,
          { ...s.south, counterReaders: s.north.counterReaders },
        ],
      };
      const start = await s.enroll(null, config);
      await s.prepare();
      const initial = await s.write({ zone: 'north' });
      t.deepEqual(initial.counters, { number: 1, batch: 1 });
      const get = async () => {
        const reply = await s.run(s.b, { action: 'get', id: initial.id });
        if (reply.status !== 'ok')
          throw new Error('Missing member read ' + JSON.stringify(reply));
        return reply.record;
      };
      t.deepEqual((await get()).counters, { number: 1 });
      const query = async (action = 'query') => {
        const result = await s.query(s.b, {}, action);
        if (result.status !== 'page')
          throw new Error('Missing page ' + JSON.stringify(result));
        return result.items[0];
      };
      t.deepEqual((await query()).counters, { number: 1 });
      t.false('counters' in (await query('export')));
      const transferred = await s.run(
        s.a,
        s.save(initial.id, { zone: 'south' }, initial.version)
      );
      if (transferred.status !== 'ok') throw new Error('Move refused');
      t.false('counters' in (await get()));
      t.false('counters' in (await query()));
      t.is(
        (
          await s.run(
            s.a,
            s.save(initial.id, { zone: 'north' }, transferred.record.version)
          )
        ).status,
        'ok'
      );
      t.deepEqual((await get()).counters, { number: 1 });
      const lease = await s.lease(s.b);
      const revoked = await s.enroll(start.policyVersion, {
        ...config,
        scopes: config.scopes.map(item => ({
          ...item,
          counterReaders: undefined,
        })),
      });
      t.not(revoked.policyVersion, start.policyVersion);
      t.is(
        (await s.use(s.b, lease, { action: 'get', id: initial.id })).status,
        'error'
      );
      t.false('counters' in (await get()));
      t.false('counters' in (await query()));
      t.false('counters' in (await query('export')));
    }
  );

  ava.serial(
    'scope administration Y01 Y02 Y08 rejects incompatible grants, schema flags, counters and option rules',
    async t => {
      const s = await setup(t);
      const valid = (north: object, schema: object = s.schema) =>
        policyRequest.safeParse({
          ...s.scope,
          task: s.approve(null, {
            definitions: [schema],
            policy: { ...s.policy, scopes: [north] },
          }),
        }).success;
      t.true(valid(s.north));
      for (const bad of [
        { parent: 'unknown' },
        { parent: 'north' },
        { delegates: [s.grant, s.grant] },
        { delegates: [{ ...s.grant, roles: ['owner'] }] },
        { delegates: [{ ...s.grant, actions: ['rules'] }] },
        { delegates: [{ ...s.grant, actions: ['roles'], roles: undefined }] },
        { delegates: [{ ...s.grant, delegate: true }] },
        {
          counterReaders: [
            { type: 'entry', counter: 'unissued', roles: ['author'] },
          ],
        },
        {
          counterReaders: [
            { type: 'entry', counter: 'number', roles: ['unknown'] },
          ],
        },
        { choices: [{ ...phase, field: 'code', options }] },
        ...[
          [...options, choice('blue')],
          [choice('blue')],
          [choice('a', '\n')],
          [{ ...choice('a'), retired: true }],
        ].map(items => ({ choices: [{ ...phase, options: items }] })),
        {
          policies: [
            {
              type: 'entry',
              rules: [
                { kind: 'allow', field: 'phase', values: ['notPublished'] },
              ],
            },
          ],
        },
        {
          policies: [
            {
              type: 'entry',
              rules: [
                { kind: 'allow', field: 'phase', values: ['blue'] },
                {
                  kind: 'transition',
                  field: 'phase',
                  initial: [{ to: 'a' }],
                  edges: [],
                },
              ],
            },
          ],
        },
        {
          choices: [
            {
              ...phase,
              options: [choice('a'), { ...choice('blue'), retired: true }],
            },
          ],
          policies: [
            {
              type: 'entry',
              rules: [
                {
                  kind: 'transition',
                  field: 'phase',
                  initial: [{ to: 'a' }],
                  edges: [],
                },
              ],
            },
          ],
        },
        {
          policies: [
            {
              type: 'entry',
              rules: [
                {
                  kind: 'transition',
                  field: 'phase',
                  initial: [{ to: 'unpublished' }],
                  edges: [],
                },
              ],
            },
          ],
        },
      ])
        t.false(valid({ ...s.north, ...bad }));
      t.false(valid(s.north, { ...s.schema, scope: undefined }));
      t.false(
        valid(s.north, {
          ...s.schema,
          fields: s.schema.fields.map(f => ({ ...f, runtimeChoices: true })),
        })
      );
    }
  );

  ava.serial(
    'scope administration Y01 pending writes expire before application even on an unchanged policy',
    async t => {
      const s = await setup(t);
      const accountId = await addUser(s);
      // Expire only this grant, within both the review ticket and socket TTL.
      s.grant.expiresAt = Date.now() + 3000;
      const initial = await s.enroll(null);
      const patch = s.update(initial.policyVersion, {
        kind: 'add',
        accountId,
        role: 'reader',
        expiresAt: s.grant.expiresAt,
      });
      const reviewed = await s.review(patch);
      const clock = Sinon.stub(Date, 'now').returns(s.grant.expiresAt + 1);
      try {
        t.deepEqual(await s.apply(patch, reviewed.review), denied);
        t.deepEqual(
          await s.check(s.b, { action: 'scope-members', scope: 'north' }),
          denied
        );
      } finally {
        clock.restore();
      }
      t.is((await s.page(s.a)).policyVersion, initial.policyVersion);
    }
  );

  ava.serial(
    'scope administration Y06 cached parsing never retains expired rights, corrupt rows or changed definitions',
    async t => {
      const s = await setup(t);
      const now = Date.now();
      const cache = new ParsedEnrollments();
      const row = {
        enrollmentId: randomUUID(),
        policyVersion: randomUUID(),
        approvedBy: s.owner.user.id,
        approvedAt: now,
        packageDigest: s.scope.packageDigest,
        packageVersion: s.scope.packageVersion,
        definitions: s.definitions,
        policy: {
          ...s.policy,
          scopes: [
            {
              key: 'north',
              bindings: [
                { ...s.memberBinding, expiresAt: now + 1000 },
                ...Array.from({ length: 400 }, (_, i) => ({
                  role: 'reader',
                  accountId: 'synthetic-reader-' + i,
                })),
              ],
            },
          ],
        },
      };
      const read = (input: unknown, workspace = s.workspaceId) =>
        cache.read(workspace, s.scope.extensionId, input);
      const first = read(row);
      if (!first) throw new Error('Invalid synthetic policy');
      t.true(Object.isFrozen(first.policy.scopes?.[0].bindings));
      t.true(first === read(structuredClone(row)));
      t.false(first === read(row, randomUUID()));
      const identity = recordIdentity.parse({
        ...s.scope,
        accountId: s.member.user.id,
      });
      const grants = (at: number) =>
        new RecordRights(
          identity,
          { role: 'editor', guest: false, generation: 1n },
          first,
          first.definitions[0],
          at
        );
      t.true(grants(now).inScope('north', 'phase'));
      t.false(grants(now + 1000).inScope('north', 'phase'));
      t.false(
        first === read({ ...row, definitions: [{ ...s.schema, version: 2 }] })
      );
      t.false(first === read({ ...row, enrollmentId: randomUUID() }));
      const deniedRow = read({
        ...row,
        policy: { ...row.policy, enabled: false },
      });
      t.false(deniedRow?.policy.enabled);
      t.is(read({ ...row, definitions: [] }), undefined);
      t.is(read(null), null);
      t.false(first === read(row));
    }
  );

  ava.serial(
    'scope administration Y02 Y10 presentation changes preserve decisions, retirement invalidates affected votes',
    async t => {
      const s = await setup(t);
      const initial = await s.enroll(null);
      await s.prepare();
      const one = await s.write({ zone: 'north' }),
        two = await s.write({ zone: 'north' });
      const approval = async (
        client: Client,
        change: object,
        proof?: { revision: string; review: RecordReview }
      ) => {
        const session = {
          ...s.scope,
          ...(client === s.b && { accountId: s.member.user.id }),
          type: 'entry',
          version: 1,
          authority: await s.lease(client),
        };
        const reply = proof
          ? await request(client, 'workspace.records.approval.apply', {
              ...session,
              task: {
                action: 'approval-apply',
                change,
                revision: proof.revision,
              },
              review: proof.review,
            })
          : await request(client, 'workspace.records.approval', {
              ...session,
              task: { action: 'approval-plan', change },
            });
        if (!('data' in reply)) throw new Error('Invalid request');
        return reply.data.result;
      };
      const decide = async (client: Client, change: object) => {
        const preview = await approval(client, change);
        if (preview.status !== 'review')
          throw new Error('Proposal unavailable ' + JSON.stringify(preview));
        const saved = await approval(client, change, {
          review: preview.review,
          revision: preview.request.revision,
        });
        if (saved.status !== 'saved')
          throw new Error('Proposal denied ' + JSON.stringify(saved));
        return saved.request;
      };
      const submit = async (row: typeof one) => {
        const created = await decide(s.b, {
          kind: 'submit',
          id: randomUUID(),
          draft: {
            required: 1,
            reviewers: [s.owner.user.id],
            expiresAt: Date.now() + 900000,
            updates: [
              { id: row.id, version: row.version, values: { phase: 'blue' } },
            ],
          },
        });
        t.is(created.state, 'pending');
        return { id: created.id, kind: 'approve', revision: created.revision };
      };
      const first = await submit(one),
        second = await submit(two);
      const rename = {
        kind: 'choices',
        ...phase,
        options: [choice('blue', 'Renamed'), choice('a', 'Start')],
      };
      const renamed = await s.commit(
        s.update(initial.policyVersion, rename),
        s.a
      );
      t.is((await decide(s.a, first)).state, 'applied');
      const before = await approval(s.a, second);
      if (before.status !== 'review')
        throw new Error('Expected pending review');
      await s.commit(
        s.update(renamed, {
          ...rename,
          options: [{ ...rename.options[0], retired: true }, rename.options[1]],
        }),
        s.a
      );
      t.is(
        (
          await approval(s.a, second, {
            revision: before.request.revision,
            review: before.review,
          })
        ).status,
        'error'
      );
      t.is((await approval(s.a, second)).status, 'error');
      const after = await s.run(s.a, { action: 'get', id: two.id });
      if (after.status !== 'ok') throw new Error('Row unavailable');
      t.is(after.record.values.phase, 'a');
      t.is(after.record.version, two.version);
    }
  );

  ava.serial(
    'scope administration Y06 enforces the three standard limits independently',
    async t => {
      const s = await setup(t);
      const limits = {
        scopes: standardQuota.scopes,
        bindingsPerScope: standardQuota.bindingsPerScope,
        scopeBindings: standardQuota.scopeBindings,
      };
      t.deepEqual(limits, {
        scopes: 64,
        bindingsPerScope: 128,
        scopeBindings: 256,
      });
      const make = (counts: number[]) =>
        counts.map((n, i) => ({
          key: 'site' + i,
          bindings: Array.from({ length: n }, (_, j) => ({
            accountId: 'member' + j,
            role: 'reader',
          })),
        }));
      for (const counts of [
        Array.from({ length: 65 }, () => 1),
        [129],
        [100, 100, 57],
      ]) {
        const proposed = s.approve(null, {
          definitions: s.definitions,
          policy: { ...s.policy, limits, scopes: make(counts) },
        });
        t.deepEqual(await s.check(s.a, proposed), limit);
      }
      const current = await s.enroll(null, {
        ...s.policy,
        limits,
        scopes: make([128, 128]),
      });
      const add = { kind: 'add', accountId: 'newMember', role: 'reader' };
      t.deepEqual(
        await s.check(s.a, s.update(current.policyVersion, add, 'site1')),
        limit
      );
      t.is((await s.page(s.a, 'site0')).items.length, 50);
      const until = Date.now() + 60000;
      const policy = {
        ...s.policy,
        scopes: [
          {
            key: 'north',
            bindings: [
              owner,
              { accountId: 'temporary', role: 'reader', expiresAt: until },
            ],
          },
        ],
        limits: { bindingsPerScope: 1 },
      };
      const raised = await s.enroll(current.policyVersion, {
        ...policy,
        limits: { bindingsPerScope: 2 },
      });
      const lowered = await s.enroll(raised.policyVersion, policy);
      const change = {
        kind: 'assign',
        accountId: 'temporary',
        previous: 'reader',
        role: 'reader',
      };
      t.deepEqual(
        await s.check(s.a, s.update(lowered.policyVersion, change)),
        limit
      );
      const cleanup = s.update(lowered.policyVersion, {
        ...change,
        expiresAt: until - 1,
      });
      t.not(await s.commit(cleanup, s.a), lowered.policyVersion);
    }
  );

  // Optional release check. Supply the previous revision's bundled public
  // validators in the private QA temp directory, outside either checkout.
  if (process.env.QA_RECORD_SCOPE_LEGACY === '1') {
    ava.serial(
      'scope administration compatibility with the pinned pre-followup wire contract',
      async t => {
        const file = pathToFileURL(join(tmpdir(), 'scopes-legacy-records.mjs'));
        const legacy = (await import(
          file.href
        )) as typeof import('@affine/realtime/records');
        const s = await records(t);
        Object.assign(s.schema, {
          scope: { field: 'zone', counters: [{ key: 'number' }] },
          fields: [
            ...s.schema.fields.map(f => ({ ...f, unique: false })),
            { key: 'zone', kind: 'text', required: true },
          ],
        });
        const area = { key: 'north', bindings: s.policy.bindings };
        const policy = { ...s.policy, scopes: [area] };
        const payload = legacy.policyRequest.parse({
          ...s.scope,
          task: s.approve(null, { policy, definitions: [s.schema] }),
        });
        const check = await request(s.a, 'workspace.records.access', payload);
        if (!('data' in check)) throw new Error('Legacy policy input denied');
        const approval = legacy.policyReply.parse(check.data).result;
        if (approval.status !== 'review')
          throw new Error('Missing earlier review');
        const approved = await request(
          s.a,
          'workspace.records.apply',
          legacy.policyApply.parse({
            request: payload,
            review: approval.review,
          })
        );
        if (!('data' in approved))
          throw new Error('Legacy policy apply denied');
        const published = legacy.policyReply.parse(approved.data).result;
        if (published.status !== 'policy' || !published.current)
          throw new Error('Missing earlier policy');
        const read = async (task: object) => {
          const hello = legacy.policyRequest.parse({
            ...s.scope,
            task: s.connect,
          });
          const connect = await request(s.a, 'workspace.records.access', hello);
          if (!('data' in connect)) throw new Error('Legacy connection denied');
          const result = legacy.policyReply.parse(connect.data).result;
          if (result.status !== 'connected') throw new Error('Missing lease');
          const input = legacy.recordRequest.parse({
            ...s.scope,
            type: 'entry',
            version: 1,
            authority: result.authority,
            task,
          });
          const answer = await request(s.a, 'workspace.records', input);
          if (!('data' in answer)) throw new Error('Legacy operation denied');
          return legacy.recordReply.parse(answer.data).result;
        };
        t.is((await read(s.prepare)).status, 'ready');
        const id = randomUUID();
        t.is(
          (
            await read(
              s.save(id, { zone: 'north', code: 'baseline', phase: 'a' })
            )
          ).status,
          'ok'
        );
        const next = await s.enroll(published.current.policyVersion, {
          policy: {
            ...policy,
            scopes: [
              {
                ...area,
                counterReaders: [
                  { type: 'entry', counter: 'number', roles: ['author'] },
                ],
              },
            ],
          },
          definitions: [s.schema],
        });
        const prior = await read({ action: 'get', id });
        if (prior.status !== 'ok') throw new Error('Legacy row read denied');
        t.is(prior.record.values.code, 'baseline');
        // Old clients fail closed on unfamiliar administrator state. They
        // must not reconstruct a replacement that drops unfamiliar controls.
        const inspect = await request(s.a, 'workspace.records.access', {
          ...s.scope,
          task: { action: 'inspect' },
        });
        if (!('data' in inspect)) throw new Error('No current metadata');
        t.false(legacy.policyReply.safeParse(inspect.data).success);
        for (const task of [
          { action: 'scope-members', scope: 'north' },
          { action: 'choice-values', scope: 'north', ...phase },
          {
            action: 'scope-update',
            scope: 'north',
            expected: next.policyVersion,
            change: { kind: 'remove', accountId: 'user', role: 'reader' },
          },
        ]) {
          t.true(policyRequest.safeParse({ ...s.scope, task }).success);
          t.false(legacy.policyRequest.safeParse({ ...s.scope, task }).success);
        }
      }
    );
  }

  if (process.env.QA_RECORD_SCOPE_CAPACITY !== '1') return;
  ava.serial(
    'scope administration Y06 scale and inherited rights at the configured ceilings',
    async t => {
      const s = await setup(t, true, true);
      const { scopes, bindingsPerScope, scopeBindings } = ceiling;
      t.deepEqual(
        { scopes, bindingsPerScope, scopeBindings },
        { scopes: 512, bindingsPerScope: 1024, scopeBindings: 4096 }
      );
      const roster = Array.from({ length: scopes }, (_, i) => ({
        key: i ? 'area' + i : 'north',
        bindings: [
          owner,
          s.memberBinding,
          ...Array.from(
            { length: i === 0 ? 1022 : i === 1 ? 9 : 4 },
            (_, j) => ({
              accountId: 'synthetic-' + i + '-' + j,
              role: 'reader',
            })
          ),
        ],
        ...(!i && { delegates: [s.grant], choices: s.north.choices }),
        ...(i === 1 && {
          parent: 'north',
          choices: [
            {
              type: 'private',
              field: 'state',
              options: [choice('ready'), choice('finished')],
            },
          ],
        }),
      }));
      const allocation = {
        ...s.policy,
        scopes: roster,
        limits: { scopes, bindingsPerScope, scopeBindings },
      };
      const start = process.memoryUsage();
      const before = performance.now();
      const initial = await s.enroll(null, allocation);
      const reviewedMs = performance.now() - before;
      await s.prepare();
      const root = await s.write({ zone: 'north', rank: 1, phase: 'blue' });
      const leaf = await s.write({ up: root.id, rank: 1 });
      const sample = randomUUID();
      const second = await s.run(
        s.a,
        s.save(sample, { site: 'area1', state: 'finished' }),
        { type: 'private' }
      );
      t.is(second.status, 'ok');
      t.is(
        (await s.run(s.b, { action: 'get', id: sample }, { type: 'private' }))
          .status,
        'ok'
      );
      const latency: number[] = [];
      for (let i = 0; i < 20; i++) {
        const when = performance.now();
        const value = await s.run(s.b, { action: 'get', id: leaf.id });
        latency.push(performance.now() - when);
        t.is(value.status, 'ok');
      }
      latency.sort((a, b) => a - b);
      const visible = await s.page(s.b, 'area1');
      t.is(visible.items.length, 9);
      const initialPage = await s.page(s.a, 'north', { first: 100 });
      t.is(initialPage.items.length, 100);
      const next = await s.page(s.a, 'north', {
        after: initialPage.next,
        first: 100,
      });
      t.is(next.items.length, 100);
      t.not(next.items[0].accountId, initialPage.items[0].accountId);
      const usage = async (client = s.a) => {
        const result = await s.query(client, { capacity: true }, 'quotas');
        if (result.status !== 'quotas') throw new Error('Missing quota report');
        return recordQuotaReport.parse(result.report);
      };
      const prior = await usage();
      t.is(prior.usage?.scopes, 512);
      t.is(prior.usage?.bindingsPerScope, 1024);
      t.is(prior.usage?.scopeBindings, 4095);
      t.is((await usage(s.b)).usage, undefined);
      const add = (expected: string, id: string) =>
        s.update(
          expected,
          { kind: 'add', accountId: id, role: 'reader' },
          'area1'
        );
      const left = add(initial.policyVersion, 'first'),
        right = add(initial.policyVersion, 'second');
      const one = await s.review(left, s.a),
        two = await s.review(right, s.other);
      const race = performance.now();
      const result = await Promise.all([
        s.apply(left, one.review, s.a),
        s.apply(right, two.review, s.other),
      ]);
      const raceMs = performance.now() - race;
      t.is(result.filter(r => r.status === 'scope-saved').length, 1);
      t.is(
        result.filter(r => r.status === 'error' && r.code === 'stale').length,
        1
      );
      const full = (await s.page(s.a)).policyVersion;
      t.deepEqual(await s.check(s.a, add(full, 'overflow')), limit);
      t.is((await usage()).usage?.scopeBindings, 4096);
      const current = await s.check(s.a, { action: 'inspect' });
      if (current.status !== 'policy' || !current.current)
        throw new Error('No current allocation');
      const reduced = {
        ...current.current.policy,
        limits: { scopes: 2, scopeBindings: 4, bindingsPerScope: 2 },
      };
      const lowered = await s.enroll(full, reduced);
      const after = lowered.policyVersion;
      const reducedReport = await usage();
      t.is(reducedReport.limits.scopeBindings, 4);
      t.is(reducedReport.usage?.scopeBindings, 4096);
      t.is((await s.run(s.b, { action: 'get', id: leaf.id })).status, 'ok');
      t.deepEqual(await s.check(s.a, add(after, 'still-over')), limit);
      const rapidLease = await s.lease(s.b);
      const remove = s.update(after, { kind: 'remove', ...s.memberBinding });
      const when = performance.now();
      const cleaned = await s.commit(remove, s.a);
      const updateMs = performance.now() - when;
      t.not(cleaned, after);
      t.is(
        (await s.use(s.b, rapidLease, { action: 'get', id: leaf.id })).status,
        'error'
      );
      t.deepEqual(await s.run(s.b, { action: 'get', id: leaf.id }), denied);
      t.is(
        (await s.run(s.b, { action: 'get', id: sample }, { type: 'private' }))
          .status,
        'ok'
      );
      t.is((await usage()).usage?.scopeBindings, 4095);
      const end = process.memoryUsage();
      const fixed = (n: number) => Math.round(n * 10) / 10;
      t.log(
        'Y06 measured',
        JSON.stringify({
          scopes,
          bindingsPerScope,
          scopeBindings,
          policyBytes: Buffer.byteLength(JSON.stringify(allocation)),
          authorizationReviewAndSaveMs: fixed(reviewedMs),
          simultaneousApplyMs: fixed(raceMs),
          reviewedCleanupMs: fixed(updateMs),
          inheritedReads: latency.length,
          readP50Ms: fixed(latency[9]),
          readP95Ms: fixed(latency[18]),
          rssBeforeMiB: fixed(start.rss / 1048576),
          rssAfterMiB: fixed(end.rss / 1048576),
          heapBeforeMiB: fixed(start.heapUsed / 1048576),
          heapAfterMiB: fixed(end.heapUsed / 1048576),
        })
      );
    }
  );
}
