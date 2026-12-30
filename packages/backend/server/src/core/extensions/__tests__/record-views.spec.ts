import { randomUUID } from 'node:crypto';

import {
  viewApply,
  type ViewChange,
  type ViewDefinition,
  viewReply,
  type ViewRequest,
  viewRequest,
} from '@affine/realtime/record-views';
import {
  type Enrollment,
  type RecordIdentity,
  type RecordPolicy,
  type RecordReview,
  type RecordType,
} from '@affine/realtime/records';
import test from 'ava';

import { ExtensionAuthority, type Transaction } from '../authority';
import { forbidden, RecordRights, stale } from '../permissions';
import { mayUseView, WorkspaceRecordViews } from '../record-views';

const identity: RecordIdentity = {
  protocol: 1,
  workspaceId: 'room',
  accountId: 'member',
  extensionId: 'org.example.records',
  packageVersion: '1.0.0',
  packageDigest: 'sha256:' + '1'.repeat(64),
};
const schema: RecordType = {
  type: 'item',
  version: 1,
  fields: [
    { key: 'name', kind: 'text', required: true },
    { key: 'cost', kind: 'number' },
    { key: 'secret', kind: 'boolean', read: 'admin', write: 'admin' },
    { key: 'parent', kind: 'reference', targetType: 'item' },
  ],
};

const def: ViewDefinition = {
  name: 'Board',
  columns: ['name'],
  query: {},
  layout: 'list',
  visibility: 'shared',
  default: true,
};

function setup() {
  const policy: RecordPolicy = {
    enabled: true,
    roles: [
      {
        key: 'members',
        actions: ['view', 'create', 'change', 'delete', 'share'],
      },
    ],
    bindings: [{ role: 'members', native: 'editor' }],
    restrictions: [],
  };
  const enrollment: Enrollment = {
    packageVersion: identity.packageVersion,
    packageDigest: identity.packageDigest,
    policy,
    definitions: [schema],
    approvedAt: 1,
    approvedBy: 'owner',
    enrollmentId: randomUUID(),
    policyVersion: randomUUID(),
  };
  const scope = {
    ...identity,
    type: schema.type,
    version: schema.version,
    authority: {
      enrollmentId: enrollment.enrollmentId,
      policyVersion: enrollment.policyVersion,
      leaseId: randomUUID(),
    },
  };
  const right = () =>
    new RecordRights(
      identity,
      { role: 'editor', generation: 1n, guest: false },
      enrollment,
      schema
    );
  const stored = {
    id: randomUUID(),
    version: randomUUID(),
    owner: identity.accountId,
    selected: true,
    shared: true,
    schemaVersion: 1,
    definition: def,
  };
  const state = { rows: [stored], writes: 0, version: 1, queries: 0 };
  const tx = {
    async $queryRaw(parts: TemplateStringsArray | { sql: string }) {
      const sql = 'sql' in parts ? parts.sql : parts.join('');
      if (sql.includes('FROM extension_record_types'))
        return [
          {
            definition: { ...schema, version: state.version },
            total: 1,
            stamp: 'verified',
          },
        ];
      if (sql.includes('FROM extension_record_views')) return state.rows;
      if (sql.includes('AS stamp')) return [{ total: 1, stamp: 'verified' }];
      if (sql.includes('SELECT record_id')) {
        state.queries++;
        return [
          {
            record_id: randomUUID(),
            revision: randomUUID(),
            sequence: null,
            fields: { name: 'First', cost: 5, secret: true },
            created_by: 'author',
            updated_by: 'author',
            created_at: new Date(1),
            updated_at: new Date(2),
          },
        ];
      }
      throw new Error('Unexpected query');
    },
    async $executeRaw() {
      state.writes++;
      return 1;
    },
  };
  const authority = new ExtensionAuthority({} as never, {} as never);
  authority.run = async (_actor, _request, _connection, work) =>
    work(tx as unknown as Transaction, right());
  const api = new WorkspaceRecordViews(authority);
  const request = async (task: ViewRequest['task']) => {
    const reply = await api.run(
      identity.accountId,
      viewRequest.parse({ ...scope, task }),
      'live'
    );
    return viewReply.parse(reply).result;
  };
  const plan = (change: ViewChange) => request({ action: 'plan', change });
  const apply = async (
    change: ViewChange,
    review: RecordReview,
    connection = 'live'
  ) => {
    const task = { action: 'commit', change };
    const reply = await api.run(
      identity.accountId,
      viewApply.parse({ ...scope, task, review }),
      connection
    );
    return viewReply.parse(reply).result;
  };
  const update: ViewChange = {
    id: stored.id,
    expected: stored.version,
    visibility: 'shared',
    definition: { ...def, name: 'Revised' },
  };
  return {
    api,
    scope,
    request,
    right,
    policy,
    stored,
    state,
    plan,
    apply,
    update,
    authority,
  };
}

test('columns, grouping, aggregate, sort, search and literal references honor effective rights', t => {
  const { right, policy } = setup();
  const id = randomUUID();
  policy.restrictions.push(
    { type: 'item', field: 'cost', roles: [] },
    { type: 'item', field: 'name', roles: [] },
    { type: 'item', record: id, roles: [] }
  );
  const base = { ...def, columns: ['parent'] };
  t.true(mayUseView(right(), base));
  t.false(mayUseView(right(), def));
  t.false(mayUseView(right(), { ...base, columns: ['secret'] }));
  const tests: ViewDefinition['query'][] = [
    { measure: 'cost' },
    { sort: { by: 'cost', dir: 'asc' } },
    { groupBy: 'secret' },
    { search: { fields: ['name'], text: 'private' } },
    { filters: [{ field: 'parent', op: 'eq', value: id }] },
  ];
  for (const query of tests) t.false(mayUseView(right(), { ...base, query }));
});

test('listing and links omit other private owners, protected fields, malformed and stale schemas', async t => {
  const { stored, state, request, policy } = setup();
  const listed = await request({ action: 'list' });
  t.assert(listed.status === 'list' && listed.views.length === 1);
  for (const row of [
    {
      ...stored,
      owner: 'other',
      shared: false,
      definition: { ...def, visibility: 'private' as const },
    },
    { ...stored, schemaVersion: 2 },
    { ...stored, definition: { ...def, columns: ['secret'] } },
    { ...stored, selected: false },
  ]) {
    state.rows = [row];
    t.deepEqual(await request({ action: 'list' }), {
      status: 'list',
      views: [],
    });
    t.deepEqual(await request({ action: 'get', id: row.id }), {
      status: 'error',
      code: 'not_found',
    });
    t.deepEqual(await request({ action: 'open', id: row.id, page: {} }), {
      status: 'error',
      code: 'not_found',
    });
  }
  state.rows = [stored];
  policy.restrictions.push({ type: 'item', field: 'name', roles: [] });
  t.deepEqual(await request({ action: 'list' }), { status: 'list', views: [] });
  t.is(state.queries, 0);
});

test('opening uses the same guarded record query, limits visible columns and binds continuations to a revision', async t => {
  const { stored, request, state } = setup();
  const open = { action: 'open' as const, id: stored.id, page: {} };
  t.deepEqual(await request({ ...open, expected: randomUUID() }), stale);
  const reply = await request({ ...open, expected: stored.version });
  if (reply.status !== 'opened') return t.fail('View not opened');
  t.deepEqual(
    reply.page.items.map(item => item.values),
    [{ name: 'First' }]
  );
  t.is(reply.page.total, 1);
  t.is(reply.page.next, undefined);
  t.is(state.queries, 1);
});

test('review is bound to the exact change and active socket, cannot be reused or committed after permission loss', async t => {
  const { plan, apply, authority, policy, update, state } = setup();
  const first = await plan(update);
  if (first.status !== 'review') return t.fail('No review');
  t.deepEqual(await apply(update, first.review, 'other'), stale);
  t.deepEqual(
    await apply({ ...update, definition: null }, first.review),
    stale
  );
  t.deepEqual(await apply(update, first.review), stale);
  const second = await plan(update);
  if (second.status !== 'review') return t.fail('No review');
  authority.onDisconnect({ connectionId: 'live' } as never);
  t.deepEqual(await apply(update, second.review), stale);
  const third = await plan(update);
  if (third.status !== 'review') return t.fail('No review');
  policy.roles[0].actions = ['view', 'change'];
  t.deepEqual(await apply(update, third.review), forbidden);
  t.is(state.writes, 0);
});

test('unique defaults and version conflicts are rechecked in the write lock', async t => {
  const { plan, apply, update, state, stored } = setup();
  const create = { ...update, id: randomUUID(), expected: null };
  t.deepEqual(await plan(create), { status: 'error', code: 'conflict' });
  const reviewed = await plan(update);
  if (reviewed.status !== 'review') return t.fail('No review');
  stored.version = randomUUID();
  t.deepEqual(await apply(update, reviewed.review), stale);
  t.is(state.writes, 0);
  state.rows = [];
  const now = await plan(create);
  if (now.status !== 'review') return t.fail('No create review');
  state.rows = [stored];
  t.deepEqual(await apply(create, now.review), {
    status: 'error',
    code: 'conflict',
  });
  t.is(state.writes, 0);
});

test('each approved create, update and removal consumes one review', async t => {
  const { plan, apply, update, state } = setup();
  const create = {
    ...update,
    id: randomUUID(),
    expected: null,
    definition: { ...def, default: false },
  };
  for (const change of [create, update, { ...update, definition: null }]) {
    const reply = await plan(change);
    if (reply.status !== 'review') return t.fail('No review');
    const result = await apply(change, reply.review);
    t.is(result.status, change.definition ? 'saved' : 'removed');
    t.deepEqual(await apply(change, reply.review), stale);
  }
  t.is(state.writes, 3);
});
test('a private patch or deletion cannot change an approved shared preference', async t => {
  const { plan, update, state } = setup();
  const personal = {
    ...update,
    visibility: 'private' as const,
    definition: { ...def, visibility: 'private' as const },
  };
  t.deepEqual(await plan(personal), { status: 'error', code: 'not_found' });
  t.deepEqual(await plan({ ...personal, definition: null }), {
    status: 'error',
    code: 'not_found',
  });
  state.rows[0].owner = 'someone-else';
  t.deepEqual(await plan(update), forbidden);
  t.is(state.writes, 0);
});
