import { randomUUID } from 'node:crypto';

import type {
  RealtimeRequestName,
  RealtimeRequestOutputOf,
} from '@affine/realtime';
import { createRetryKey } from '@affine/realtime/record-commit';
import type {
  RecordExpression,
  RecordQuery,
} from '@affine/realtime/record-query';
import ava from 'ava';

import type { jobFixture, recordFixture } from './gateway.spec';
import { registerQuotaCases } from './record-quota-cases';

type RecordGatewayFixture = typeof recordFixture;
type Fixture = Awaited<ReturnType<RecordGatewayFixture>>;

const denied = { status: 'error', code: 'permission_denied' } as const;

async function write(
  s: Fixture,
  values: object,
  id: string = randomUUID(),
  version?: string
) {
  const saved = await s.run(s.a, s.save(id, values, version));
  if (saved.status !== 'ok') throw new Error('Expected a saved record');
  return saved.record;
}

async function memberPage(s: Fixture, spec: RecordQuery) {
  const page = await s.query(s.b, spec);
  if (page.status !== 'page') throw new Error('Expected a visible page');
  return page;
}

async function rpc<K extends RealtimeRequestName>(
  s: Fixture,
  op: K,
  input: object,
  client = s.a,
  schema: { type: string; version: number } = s.schema
) {
  const ready = await s.check(client, { action: 'connect', schema });
  if (ready.status !== 'connected') throw new Error('Review connection failed');
  const authority = ready.authority;
  const res: { data?: RealtimeRequestOutputOf<K> } = await client
    .timeout(5000)
    .emitWithAck('realtime:request', {
      op,
      input: {
        ...s.scope,
        type: schema.type,
        version: schema.version,
        authority,
        ...(client === s.b ? { accountId: s.member.user.id } : {}),
        ...input,
      },
      clientVersion: '0.27.5',
    });
  if (!res.data) throw new Error('Rejected ' + op);
  return res.data;
}

/** Reuse the real two-account gateway fixture. Keep the expected rows
 * independent of the SQL evaluator, cursor format and internal revisions. */
export function registerRecordQueryCases(
  fixture: RecordGatewayFixture,
  jobs?: typeof jobFixture
) {
  registerQuotaCases(fixture, jobs);
  const test = ava.serial;

  test('record queries X14 compare flat pages with the readable subset and preserve the cursor across hidden writes', async t => {
    const s = await fixture(t);
    const hidden = randomUUID();
    const masked = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [
          { type: 'entry', record: hidden, roles: ['owner'] },
          {
            type: 'entry',
            record: masked,
            field: 'estimate',
            roles: ['owner'],
          },
        ],
      },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const secret = await write(s, { code: 'hidden', estimate: 5 }, hidden);
    await write(s, { code: 'restricted', estimate: 2 }, masked);
    const visible = [];
    for (const [i, amount] of [1, 0, 3, 1, 9, null, 2].entries()) {
      const { id } = await write(s, {
        code: 'shown-' + i,
        ...(amount !== null && { estimate: amount }),
      });
      if (amount !== null && amount >= 1 && amount < 8)
        visible.push({ id, amount });
    }
    const expected = visible
      .sort((a, b) => a.amount - b.amount || a.id.localeCompare(b.id))
      .map(row => row.id);
    const spec: RecordQuery = {
      filters: [
        { field: 'estimate', op: 'gte', value: 1 },
        { field: 'estimate', op: 'lt', value: 8 },
      ],
      sort: { by: 'estimate', dir: 'asc' },
      first: 1,
    };
    const start = await memberPage(s, spec);
    t.is(start.total, expected.length);
    await write(s, { estimate: 0 }, hidden, secret.version);
    const ids = start.items.map(row => row.id);
    let after = start.next;
    for (let i = 1; i < expected.length; i++) {
      t.truthy(after);
      const page = await memberPage(s, { ...spec, after });
      t.is(page.snapshot, start.snapshot);
      t.is(page.total, expected.length);
      ids.push(...page.items.map(row => row.id));
      after = page.next;
    }
    t.is(after, undefined);
    t.deepEqual(ids, expected);
    t.deepEqual(
      await s.query(s.b, { filters: [{ field: 'private', op: 'empty' }] }),
      denied
    );
  });

  test('record queries X15 a hidden intermediate reference never contributes a visible match or a disclosed parent', async t => {
    const s = await fixture(t, false, false, true);
    const middle = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', record: middle, roles: ['owner'] }],
      },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const root = await write(s, { code: 'root', rank: 0 });
    await write(s, { code: 'between', rank: 1, up: root.id }, middle);
    const leaf = await write(s, { code: 'leaf', rank: 2, up: middle });
    const children = (id: string) => ({
      filters: [{ field: 'up', op: 'eq', value: id }],
    });
    const owner = await s.query(s.a, children(middle));
    if (owner.status !== 'page') throw new Error('Owner query unavailable');
    t.deepEqual(
      owner.items.map(row => row.id),
      [leaf.id]
    );
    for (const id of [root.id, middle, randomUUID()]) {
      const found = await s.query(s.b, children(id));
      if (found.status !== 'page') throw new Error('Member query unavailable');
      t.is(found.total, 0);
      t.deepEqual(found.items, []);
      t.is(found.next, undefined);
    }
    const visible = await memberPage(s, {});
    t.is(visible.total, 2);
    t.deepEqual(visible.items.find(row => row.id === leaf.id)?.values, {
      code: 'leaf',
      rank: 2,
    });
  });

  test('record queries Z11 authorized parent totals match visible rows across edits, moves and removal', async t => {
    const s = await fixture(t, false, false, true);
    const hidden = randomUUID();
    const privateCost = randomUUID();
    const restrictions = [
      { type: 'entry', record: hidden, roles: ['owner'] },
      {
        type: 'entry',
        record: privateCost,
        field: 'estimate',
        roles: ['owner'],
      },
    ];
    const grant = await s.enroll(null, {
      policy: { ...s.policy, restrictions },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const left = await write(s, { code: 'left', rank: 0 });
    const right = await write(s, { code: 'right', rank: 1 });
    const child = (code: string, rank: number, estimate: number, id?: string) =>
      write(s, { code, rank, estimate, up: left.id }, id);
    const first = await child('one', 0, 4);
    const second = await child('two', 1, 5);
    await child('restricted', 2, 100, hidden);
    await child('private', 3, 300, privateCost);
    async function compare(expectedLeft: number, expectedRight: number) {
      const rows = await memberPage(s, { first: 50 });
      t.is(rows.next, undefined);
      const totals = await memberPage(s, {
        first: 1,
        groupBy: 'up',
        measure: 'estimate',
      });
      for (const [parent, expected] of [
        [left.id, expectedLeft],
        [right.id, expectedRight],
      ] as const) {
        const input = rows.items.filter(
          r => r.values.up === parent && typeof r.values.estimate === 'number'
        );
        const sum = input.reduce((n, r) => n + Number(r.values.estimate), 0);
        const group = totals.groups?.find(g => g.key === parent);
        t.is(sum, expected);
        t.is(group?.measures?.sum ?? 0, sum);
        t.is(group?.measures?.present ?? 0, input.length);
        const one = await memberPage(s, {
          first: 1,
          filters: [{ field: 'up', op: 'eq', value: parent }],
          measure: 'estimate',
        });
        t.is(one.measures?.sum, sum);
        t.is(one.measures?.average, input.length ? sum / input.length : null);
      }
    }
    await compare(9, 0);
    const [one, two] = await Promise.all([
      s.run(s.a, s.save(first.id, { estimate: 11 }, first.version)),
      s.run(s.other, s.save(second.id, { estimate: 13 }, second.version)),
    ]);
    if (one.status !== 'ok' || two.status !== 'ok')
      throw new Error('Concurrent edits failed');
    await compare(24, 0);
    const moved = await write(
      s,
      { up: right.id },
      first.id,
      one.record.version
    );
    await compare(13, 11);
    const cycle = await s.run(
      s.a,
      s.save(right.id, { up: first.id }, right.version)
    );
    t.not(cycle.status, 'ok');
    await compare(13, 11);
    const review = await s.remove(s.a, moved.id, moved.version);
    if (review.status !== 'review') throw new Error('Missing deletion review');
    t.is(
      (await s.remove(s.a, moved.id, moved.version, review.review)).status,
      'removed'
    );
    await compare(13, 0);
    await s.enroll(grant.policyVersion, {
      policy: {
        ...s.policy,
        restrictions: [
          ...restrictions,
          { type: 'entry', record: second.id, roles: ['owner'] },
        ],
      },
    });
    await compare(0, 0);
  });

  test('record queries X16 each record page includes the same authorized group totals for nulls, missing measures and zero', async t => {
    const s = await fixture(t);
    const masked = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [
          { type: 'entry', record: masked, field: 'phase', roles: ['owner'] },
        ],
      },
    });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    await write(s, { code: 'masked', phase: 'a', estimate: 200 }, masked);
    await write(s, { code: 'zero', phase: 'a', estimate: 0 });
    await write(s, { code: 'value', phase: 'a', estimate: 4 });
    await write(s, { code: 'absent', phase: 'b' });
    await write(s, { code: 'ungrouped', estimate: 8 });
    const query = { groupBy: 'phase', measure: 'estimate', first: 2 };
    const first = await memberPage(s, query);
    t.truthy(first.next);
    const second = await memberPage(s, { ...query, after: first.next });
    t.is(second.next, undefined);
    t.is(first.snapshot, second.snapshot);
    t.is(new Set([...first.items, ...second.items].map(r => r.id)).size, 4);
    for (const page of [first, second]) {
      t.is(page.total, 4);
      t.deepEqual(page.measures, {
        present: 3,
        missing: 1,
        sum: 12,
        average: 4,
      });
      t.deepEqual(page.groups, [
        {
          key: 'a',
          count: 2,
          measures: { present: 2, missing: 0, sum: 4, average: 2 },
        },
        {
          key: 'b',
          count: 1,
          measures: { present: 0, missing: 1, sum: 0, average: null },
        },
        {
          key: null,
          count: 1,
          measures: { present: 1, missing: 0, sum: 8, average: 8 },
        },
      ]);
    }
  });

  test('record queries X14 nested logic matches a reference evaluation after field filtering, including null and NOT', async t => {
    const s = await fixture(t);
    const hidden = randomUUID(),
      masked = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [
          { type: 'entry', record: hidden, roles: ['owner'] },
          {
            type: 'entry',
            record: masked,
            field: 'estimate',
            roles: ['owner'],
          },
        ],
      },
    });
    await s.run(s.a, s.prepare);
    const secret = await write(
      s,
      { code: 'blocked', phase: 'a', estimate: 9 },
      hidden
    );
    await write(s, { code: 'restricted', phase: 'a', estimate: 9 }, masked);
    const expected: string[] = [];
    for (const phase of ['a', 'b', undefined]) {
      for (const estimate of [undefined, 0, 1, 3]) {
        const record = await write(s, {
          code: String(phase) + '-' + String(estimate),
          ...(phase ? { phase } : {}),
          ...(estimate === undefined ? {} : { estimate }),
        });
        if (
          (phase === 'a' || estimate === undefined) &&
          !(estimate !== undefined && estimate < 2)
        )
          expected.push(record.id);
      }
    }
    const where: RecordExpression = {
      op: 'and',
      terms: [
        {
          op: 'or',
          terms: [
            { field: 'phase', op: 'eq', value: 'a' },
            { field: 'estimate', op: 'empty' },
          ],
        },
        { op: 'not', term: { field: 'estimate', op: 'lt', value: 2 } },
      ],
    };
    const first = await memberPage(s, { where, first: 2 });
    t.is(first.total, expected.length);
    t.truthy(first.next);
    await write(s, { estimate: 0 }, hidden, secret.version);
    const second = await memberPage(s, { where, first: 2, after: first.next });
    t.is(second.snapshot, first.snapshot);
    t.is(second.next, undefined);
    t.deepEqual(
      [...first.items, ...second.items].map(i => i.id),
      expected.sort()
    );
    t.deepEqual(
      await s.query(s.b, {
        where: { op: 'or', terms: [where, { field: 'private', op: 'empty' }] },
      }),
      denied
    );
    t.deepEqual(
      await s.query(s.b, {
        where: { op: 'not', term: where },
        after: first.next,
      }),
      { status: 'error', code: 'stale' }
    );
  });

  test('record queries X15 two-hop links, references and ancestors visit only permitted nodes in either direction', async t => {
    const s = await fixture(t, false, false, true, true);
    const current = await s.enroll();
    await s.run(s.a, s.prepare);
    const a = await write(s, { code: 'one', rank: 0 });
    const b = await write(s, { code: 'two', rank: 1, up: a.id });
    const c = await write(s, { code: 'three', rank: 2, up: b.id });
    const record = (id: string) => ({ kind: 'record', type: 'entry', id });
    const link = (from: string, to: string) => ({
      operation: 'link',
      value: { key: 'owns', from: record(from), to: record(to) },
    });
    const changes = [link(a.id, b.id), link(b.id, c.id)];
    const { result: plan } = await rpc(s, 'workspace.records.edges', {
      task: { action: 'plan', changes },
    });
    if (plan.status !== 'review') throw new Error('No link review');
    const { result: commit } = await rpc(s, 'workspace.records.edges.apply', {
      task: { action: 'commit', changes },
      review: plan.review,
    });
    t.is(commit.status, 'applied');
    const queries: [RecordExpression, string][] = [];
    for (const direction of ['forward', 'reverse'] as const) {
      const forward = direction === 'forward';
      const edge = {
        kind: 'edge',
        owner: 'entry',
        type: 'entry',
        key: 'owns',
        direction,
      } as const;
      const ref = {
        kind: 'reference',
        type: 'entry',
        field: 'up',
        direction,
      } as const;
      const source = forward ? a.id : c.id,
        target = forward ? c.id : a.id;
      queries.push(
        [
          {
            op: 'exists',
            path: edge,
            where: {
              op: 'exists',
              path: edge,
              where: { op: 'id', value: target },
            },
          },
          source,
        ],
        [
          {
            op: 'exists',
            path: ref,
            where: {
              op: 'exists',
              path: ref,
              where: { op: 'id', value: source },
            },
          },
          target,
        ],
        [
          {
            op: 'exists',
            path: {
              kind: 'hierarchy',
              direction: forward ? 'ancestors' : 'descendants',
              depth: 2,
            },
            where: { op: 'id', value: source },
          },
          target,
        ]
      );
    }
    for (const [where, id] of queries) {
      const { items } = await memberPage(s, { where });
      if (where.op === 'exists' && where.path.kind === 'hierarchy')
        t.deepEqual(
          items.map(i => i.id),
          [b.id, id].sort()
        );
      else
        t.deepEqual(
          items.map(i => i.id),
          [id]
        );
    }
    await s.enroll(current.policyVersion, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', record: b.id, roles: ['owner'] }],
      },
    });
    for (const [where] of queries) {
      const page = await memberPage(s, { where });
      t.is(page.total, 0);
      t.deepEqual(page.items, []);
      const inverse = await memberPage(s, {
        where: { op: 'not', term: where },
      });
      t.is(inverse.total, 2);
    }
    t.deepEqual(
      await s.query(s.b, {
        where: {
          op: 'exists',
          path: {
            kind: 'reference',
            field: 'up',
            direction: 'forward',
            type: 'entry',
          },
          where: { field: 'private', op: 'empty' },
        },
      }),
      denied
    );
  });

  test('record queries X16 dimension paths retain prefix counts across independent continuations', async t => {
    const s = await fixture(t, false, 'conditional');
    const hidden = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [
          { type: 'entry', record: hidden, field: 'due', roles: ['owner'] },
        ],
      },
    });
    await s.run(s.a, s.prepare);
    await write(s, { code: 'one', phase: 'a', estimate: 0, due: '2024-02-29' });
    await write(s, { code: 'two', phase: 'a', estimate: 0, due: '2024-02-01' });
    await write(s, {
      code: 'three',
      phase: 'a',
      estimate: 4,
      due: '2024-04-02',
    });
    await write(s, { code: 'four', phase: 'b', estimate: 8 });
    await write(
      s,
      { code: 'blocked', phase: 'b', estimate: 333, due: '2024-04-02' },
      hidden
    );
    const query: RecordQuery = {
      first: 1,
      groupFirst: 2,
      grouping: [
        { field: 'phase' },
        { field: 'estimate' },
        { field: 'due', bucket: 'month' },
      ],
      measure: 'estimate',
    };
    const first = await memberPage(s, query);
    t.is(first.total, 4);
    t.is(first.buckets?.total, 3);
    t.truthy(first.buckets?.next);
    const second = await memberPage(s, {
      ...query,
      groupAfter: first.buckets?.next,
    });
    t.deepEqual(first.items, second.items);
    t.is(first.next, second.next);
    t.is(second.buckets?.next, undefined);
    const rows = [
      ...(first.buckets?.items ?? []),
      ...(second.buckets?.items ?? []),
    ];
    t.deepEqual(
      rows.map(g => [g.path, g.count, g.parents, g.measures?.sum]),
      [
        [['a', 0, '2024-02-01'], 2, [3, 2], 0],
        [['a', 4, '2024-04-01'], 1, [3, 1], 4],
        [['b', 8, null], 1, [1, 1], 8],
      ]
    );
    const zoned = await memberPage(s, {
      grouping: [{ clock: 'createdAt', bucket: 'day', zone: 'Asia/Tehran' }],
    });
    t.is(
      zoned.buckets?.items.reduce((sum, g) => sum + g.count, 0),
      5
    );
    t.deepEqual(
      await s.query(s.b, {
        grouping: [{ clock: 'createdAt', bucket: 'day', zone: 'Area/Missing' }],
      }),
      { status: 'error', code: 'invalid' }
    );
    t.deepEqual(
      await s.query(s.b, {
        ...query,
        grouping: [{ field: 'phase' }],
        groupAfter: first.buckets?.next,
      }),
      { status: 'error', code: 'stale' }
    );
  });

  test('record queries X16 shared views persist nested predicates and group pages while hiding restricted literals', async t => {
    const s = await fixture(t, false, false, true);
    const hidden = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', record: hidden, roles: ['owner'] }],
      },
    });
    await s.run(s.a, s.prepare);
    const base = await write(s, {
      code: 'root',
      phase: 'a',
      estimate: 7,
      rank: 1,
    });
    await write(s, {
      code: 'branch',
      phase: 'a',
      estimate: 8,
      rank: 2,
      up: base.id,
    });
    await write(s, { code: 'private', phase: 'a', rank: 0 }, hidden);
    async function publish(where: RecordExpression) {
      const definition = {
        name: 'Items',
        visibility: 'shared',
        layout: 'table',
        columns: ['code'],
        default: false,
        query: {
          where,
          grouping: [{ field: 'phase' }, { field: 'estimate' }],
          measure: 'estimate',
        },
      };
      const change = {
        id: randomUUID(),
        visibility: 'shared',
        expected: null,
        definition,
      };
      const { result: plan } = await rpc(s, 'workspace.records.views', {
        task: { action: 'plan', change },
      });
      if (plan.status !== 'review') throw new Error('Review refused');
      const { result: stored } = await rpc(s, 'workspace.records.views.apply', {
        task: { action: 'commit', change },
        review: plan.review,
      });
      if (stored.status !== 'saved') throw new Error('View refused');
      return stored.view;
    }
    const where: RecordExpression = {
      op: 'or',
      terms: [
        { op: 'not', term: { field: 'estimate', op: 'empty' } },
        { op: 'id', value: base.id },
      ],
    };
    const view = await publish(where);
    const path = {
      kind: 'reference',
      type: 'entry',
      direction: 'forward',
      field: 'up',
    } as const;
    await publish({ op: 'exists', path, where: { op: 'id', value: hidden } });
    await publish({
      op: 'exists',
      path,
      where: { op: 'not', term: { op: 'empty', field: 'private' } },
    });
    const { result: list } = await rpc(
      s,
      'workspace.records.views',
      { task: { action: 'list' } },
      s.b
    );
    t.deepEqual(list, { status: 'list', views: [view] });
    const open = async (groupAfter?: string) => {
      const { result } = await rpc(
        s,
        'workspace.records.views',
        {
          task: {
            action: 'open',
            id: view.id,
            expected: view.version,
            page: { groupAfter, groupFirst: 1 },
          },
        },
        s.b
      );
      if (result.status !== 'opened' || !result.page.buckets)
        throw new Error('Cannot open grouped view');
      t.deepEqual(result.view.definition.query.where, where);
      return result.page.buckets;
    };
    const first = await open();
    t.truthy(first.next);
    const last = await open(first.next);
    t.deepEqual(
      [...first.items, ...last.items].map(i => i.path),
      [
        ['a', 7],
        ['a', 8],
      ]
    );
    t.is(last.next, undefined);
  });

  test('record queries X18 as-of totals survive field migration and rollback without rewriting event history', async t => {
    const s = await fixture(t);
    const hidden = randomUUID();
    let policy = await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', record: hidden, roles: ['owner'] }],
      },
    });
    await s.run(s.a, s.prepare);
    const first = await write(s, {
      code: 'start',
      estimate: 7,
      private: 'classified',
    });
    const changed = await write(s, { estimate: 11 }, first.id, first.version);
    await write(s, { code: 'removed', estimate: 13 });
    await write(s, { code: 'unavailable', estimate: 100 }, hidden);
    const history = await s.changes(s.b);
    if (history.status !== 'page') throw new Error('History missing');
    const [start, middle, end] = history.events.map(i => i.at);
    t.true(start < middle && middle < end);
    const next = {
      ...s.schema,
      version: 2,
      fields: [
        ...s.schema.fields.map(f =>
          f.key === 'estimate' ? { ...f, key: 'cost' } : f
        ),
        { key: 'note', kind: 'text' },
      ],
    };
    async function move(forward: boolean) {
      const target = forward ? next : s.schema;
      policy = await s.enroll(policy.policyVersion, {
        definitions: [target],
        policy: policy.policy,
      });
      const spec = forward
        ? {
            direction: 'upgrade',
            fromVersion: 1,
            renames: [{ from: 'estimate', to: 'cost' }],
          }
        : {
            direction: 'rollback',
            fromVersion: 2,
            renames: [{ from: 'cost', to: 'estimate' }],
          };
      let { result } = await rpc(
        s,
        'workspace.records.migration',
        { task: { action: 'migration-review', spec } },
        s.a,
        target
      );
      for (
        let i = 0;
        i < 4 && (result.status === 'preview' || result.status === 'validated');
        i++
      ) {
        const step = await rpc(
          s,
          'workspace.records.migration.apply',
          { task: { action: 'migration-step', spec }, review: result.review },
          s.a,
          target
        );
        result = step.result;
      }
      t.is(result.status, 'complete');
    }
    const at = async (upgraded: boolean) => {
      const measure = upgraded ? 'cost' : 'estimate';
      const query = {
        measure,
        where: { op: 'not', term: { op: 'empty', field: measure } },
      };
      const current = upgraded ? next : s.schema;
      const ask = async (instant: number, series: number[]) =>
        (
          await rpc(
            s,
            'workspace.records.query',
            {
              task: { action: 'as-of', spec: { at: instant, query, series } },
            },
            s.b,
            current
          )
        ).result;
      const item = await ask(start, [start]);
      if (item.status !== 'snapshot')
        throw new Error('Missing point ' + JSON.stringify(item));
      t.is(item.page.total, 1);
      t.deepEqual(item.page.items[0].values, { code: 'start', [measure]: 7 });
      t.false(JSON.stringify(item).includes('classified'));
      const response = await ask(end, [start, middle, end]);
      if (response.status !== 'snapshot')
        throw new Error('Missing series ' + JSON.stringify(response));
      t.deepEqual(
        response.series.map(r => [r.at, r.total, r.measures?.sum]),
        [
          [start, 1, 7],
          [middle, 1, 11],
          [end, 2, 24],
        ]
      );
      t.is(response.page.measures?.sum, 24);
      t.deepEqual(await ask(end, [0, end]), {
        status: 'gap',
        reason: 'expired',
      });
    };
    await at(false);
    await move(true);
    await at(true);
    await move(false);
    await at(false);
    const again = await s.changes(s.b, { id: changed.id });
    if (again.status !== 'page') throw new Error('History did not return');
    t.deepEqual(
      again.events.map(i => i.after?.values.estimate),
      [7, 11]
    );
  });

  test('record queries X18 handles deletion, new permissions and a missing retained event before returning any material', async t => {
    const s = await fixture(t);
    let permission = await s.enroll();
    await s.run(s.a, s.prepare);
    const row = await write(s, {
      code: 'a',
      estimate: 1,
      private: 'restricted',
    });
    const before = await s.changes(s.a);
    if (before.status !== 'page') throw new Error('Missing record event');
    const at = before.events[0].at;
    const updated = await write(s, { estimate: 2 }, row.id, row.version);
    const review = await s.remove(s.a, row.id, updated.version);
    if (review.status !== 'review') throw new Error('Missing review');
    await s.remove(s.a, row.id, updated.version, review.review);
    const ask = (query: object = {}) => s.query(s.b, { at, query }, 'as-of');
    const history = await ask({ measure: 'estimate' });
    if (history.status !== 'snapshot')
      throw new Error('Missing deleted history');
    t.deepEqual(history.page.items[0].values, { code: 'a', estimate: 1 });
    t.is(history.page.measures?.sum, 1);
    t.deepEqual(
      await ask({ where: { op: 'empty', field: 'private' } }),
      denied
    );
    permission = await s.enroll(permission.policyVersion, {
      policy: {
        ...s.policy,
        restrictions: [
          {
            type: 'entry',
            field: 'estimate',
            record: row.id,
            roles: ['owner'],
          },
        ],
      },
    });
    const hidden = await ask({ measure: 'estimate' });
    if (hidden.status !== 'snapshot')
      throw new Error('Missing protected result');
    t.is(hidden.page.total, 0);
    t.deepEqual(hidden.page.items, []);
    const readable = await ask();
    if (readable.status !== 'snapshot')
      throw new Error('Missing permitted row');
    t.deepEqual(readable.page.items[0].values, { code: 'a' });
    await s.db
      .$executeRaw`DELETE FROM extension_record_events WHERE workspace_id=${s.workspaceId} AND record_id=${row.id}::uuid AND action='delete'`;
    t.deepEqual(await ask(), { status: 'gap', reason: 'missing' });
    await s.enroll(permission.policyVersion, {
      policy: {
        ...s.policy,
        roles: s.policy.roles.map(r =>
          r.key === 'author' ? { ...r, actions: ['view'] } : r
        ),
      },
    });
    t.deepEqual(await ask(), denied);
  });

  test('record queries X18 moved and deleted scoped descendants lose access to prior pages and current aggregates', async t => {
    const s = await fixture(t, false, false, true);
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f => ({ ...f, unique: false })),
        { key: 'zone', kind: 'text' },
      ],
      scope: { field: 'zone', inherit: true },
    });
    const owner = { role: 'owner', native: 'admin' };
    const policy = {
      ...s.policy,
      scopes: [
        {
          key: 'north',
          bindings: [owner, { accountId: s.member.user.id, role: 'author' }],
        },
        { key: 'west', bindings: [owner] },
      ],
    };
    await s.enroll(null, { policy, definitions: [s.schema] });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const home = await write(s, {
      code: 'home',
      zone: 'north',
      rank: 0,
      estimate: 1,
    });
    const away = await write(s, {
      code: 'away',
      zone: 'west',
      rank: 0,
      estimate: 512,
    });
    const parent = await write(s, {
      code: 'parent',
      up: home.id,
      rank: 1,
      estimate: 2,
    });
    const leaf = await write(s, {
      code: 'leaf',
      up: parent.id,
      rank: 2,
      estimate: 4,
    });
    const log = await s.changes(s.b, { id: leaf.id });
    if (log.status !== 'page') throw new Error('Leaf history absent');
    const at = log.events[0].at;
    const q: RecordQuery = {
      measure: 'estimate',
      grouping: [{ field: 'rank' }],
      groupFirst: 1,
      first: 1,
    };
    const past = async () => {
      const answer = await s.query(s.b, { at, query: q }, 'as-of');
      if (answer.status !== 'snapshot')
        throw new Error('Snapshot missing ' + JSON.stringify(answer));
      return answer.page;
    };
    const first = await past();
    t.is(first.measures?.sum, 7);
    t.truthy(first.next);
    const changed = await write(s, { up: away.id }, parent.id, parent.version);
    t.deepEqual(await s.changes(s.b, { id: leaf.id }), denied);
    t.is((await memberPage(s, q)).total, 1);
    t.is((await past()).measures?.sum, 1);
    t.deepEqual(
      await s.query(s.b, { at, query: { ...q, after: first.next } }, 'as-of'),
      { status: 'error', code: 'stale' }
    );
    await write(s, { up: home.id }, parent.id, changed.version);
    t.is((await past()).measures?.sum, 7);
    const review = await s.remove(s.a, leaf.id, leaf.version);
    if (review.status !== 'review')
      throw new Error(
        'Missing scoped deletion review ' + JSON.stringify(review)
      );
    t.is(
      (await s.remove(s.a, leaf.id, leaf.version, review.review)).status,
      'removed'
    );
    t.is((await past()).measures?.sum, 3);
    const retained = await s.changes(s.b);
    if (retained.status !== 'page') throw new Error('No visible history');
    t.false(retained.events.some(event => event.id === leaf.id));
  });

  test('record queries X16 measure the bounded query at 10000 rows and reject an unsafe aggregate', async t => {
    const s = await fixture(t);
    await s.enroll();
    await s.run(s.a, s.prepare);
    const { workspaceId: w, extensionId: e, accountId: a } = s.scope;
    await s.db.$executeRaw`INSERT INTO extension_records
      (workspace_id,extension_id,type_id,record_id,revision,sequence,fields,created_by,updated_by)
      SELECT ${w},${e},'entry',gen_random_uuid(),gen_random_uuid(),i,
        jsonb_build_object('code','row-'||i,'phase',CASE WHEN i%2=0 THEN 'a' ELSE 'b' END,'estimate',i),${a},${a}
      FROM generate_series(1,10000) AS i`;
    const query: RecordQuery = {
      first: 50,
      groupFirst: 50,
      measure: 'estimate',
      where: {
        op: 'and',
        terms: [
          { field: 'estimate', op: 'gt', value: 1000 },
          {
            op: 'or',
            terms: [
              { field: 'phase', op: 'eq', value: 'a' },
              { op: 'not', term: { field: 'estimate', op: 'gt', value: 5000 } },
            ],
          },
        ],
      },
      grouping: [
        { field: 'phase' },
        { field: 'estimate' },
        { clock: 'createdAt', bucket: 'month' },
      ],
    };
    const start = performance.now();
    const page = await memberPage(s, query);
    t.log(
      'nested + 3 dimensions on 10000 rows (ms)',
      Math.round(performance.now() - start)
    );
    t.is(page.total, 6500);
    t.is(page.buckets?.total, 6500);
    t.is(page.buckets?.items.length, 50);
    t.is(page.items.length, 50);
    const next = await memberPage(s, {
      ...query,
      groupAfter: page.buckets?.next,
      after: page.next,
    });
    t.is(next.buckets?.items[0].path[1], 1102);
    t.is(next.snapshot, page.snapshot);
    await s.db
      .$executeRaw`UPDATE extension_records SET fields=jsonb_set(fields,'{estimate}','9007199254740991'::jsonb) WHERE workspace_id=${w} AND extension_id=${e} AND sequence IN (2000,2002)`;
    t.deepEqual(await s.query(s.b, query), { status: 'error', code: 'limit' });
  });

  test('record queries X15 migrate nested fields and reverse references in another type’s saved view and restore on rollback', async t => {
    const s = await fixture(t);
    const reading = (v: number) => ({
      type: 'reading',
      version: v,
      fields: [
        {
          key: v === 1 ? 'parent' : 'source',
          kind: 'reference',
          targetType: 'entry',
        },
        { key: v === 1 ? 'score' : 'points', kind: 'number' },
      ],
    });
    let policy = await s.enroll(null, { definitions: [s.schema, reading(1)] });
    await s.run(s.a, s.prepare);
    const root = await write(s, { code: 'root' });
    const { result: ready } = await rpc(
      s,
      'workspace.records',
      { task: { action: 'prepare', schema: reading(1) } },
      s.a,
      reading(1)
    );
    t.is(ready.status, 'ready');
    const saved = await rpc(
      s,
      'workspace.records',
      { task: s.save(randomUUID(), { parent: root.id, score: 1 }) },
      s.a,
      reading(1)
    );
    t.is(saved.result.status, 'ok');
    const id = randomUUID();
    const definition = (v: number) => ({
      name: 'Scores',
      columns: ['code'],
      visibility: 'shared',
      layout: 'table',
      default: false,
      query: {
        where: {
          op: 'exists',
          path: {
            kind: 'reference',
            field: v === 1 ? 'parent' : 'source',
            direction: 'reverse',
            type: 'reading',
          },
          where: { field: v === 1 ? 'score' : 'points', op: 'gt', value: 0 },
        },
      },
    });
    const change = {
      id,
      visibility: 'shared',
      expected: null,
      definition: definition(1),
    };
    const { result: review } = await rpc(s, 'workspace.records.views', {
      task: { action: 'plan', change },
    });
    if (review.status !== 'review') throw new Error('Review refused');
    const { result: view } = await rpc(s, 'workspace.records.views.apply', {
      task: { action: 'commit', change },
      review: review.review,
    });
    if (view.status !== 'saved') throw new Error('Missing view');
    let revision = view.view.version;
    for (const v of [2, 1]) {
      const target = reading(v);
      policy = await s.enroll(policy.policyVersion, {
        definitions: [s.schema, target],
      });
      const names = [
        { from: 'score', to: 'points' },
        { from: 'parent', to: 'source' },
      ];
      const spec =
        v === 2
          ? { direction: 'upgrade', fromVersion: 1, renames: names }
          : {
              direction: 'rollback',
              fromVersion: 2,
              renames: names.map(n => ({ from: n.to, to: n.from })),
            };
      let { result } = await rpc(
        s,
        'workspace.records.migration',
        { task: { action: 'migration-review', spec } },
        s.a,
        target
      );
      for (
        let i = 0;
        i < 4 && (result.status === 'preview' || result.status === 'validated');
        i++
      ) {
        const step = await rpc(
          s,
          'workspace.records.migration.apply',
          { task: { action: 'migration-step', spec }, review: result.review },
          s.a,
          target
        );
        result = step.result;
      }
      t.is(result.status, 'complete');
      const opened = await rpc(
        s,
        'workspace.records.views',
        { task: { action: 'open', id, page: {} } },
        s.b
      );
      if (opened.result.status !== 'opened')
        throw new Error(
          'View lost during migration ' + JSON.stringify(opened.result)
        );
      t.not(opened.result.view.version, revision);
      revision = opened.result.view.version;
      t.deepEqual(opened.result.view.definition, definition(v));
      t.deepEqual(
        opened.result.page.items.map(row => row.id),
        [root.id]
      );
    }
    // Introduce a new optional field without renaming anything. Its only
    // consumer is a quantifier inside another type's saved view.
    const extra = {
      ...reading(1),
      version: 3,
      fields: [...reading(1).fields, { key: 'memo', kind: 'text' }],
    };
    async function move(forward: boolean) {
      const current = forward ? extra : reading(1);
      const spec = {
        direction: forward ? 'upgrade' : 'rollback',
        fromVersion: forward ? 1 : 3,
        renames: [],
      };
      policy = await s.enroll(policy.policyVersion, {
        definitions: [s.schema, current],
      });
      let { result } = await rpc(
        s,
        'workspace.records.migration',
        { task: { action: 'migration-review', spec } },
        s.a,
        current
      );
      for (
        let i = 0;
        i < 4 && (result.status === 'preview' || result.status === 'validated');
        i++
      ) {
        const step = await rpc(
          s,
          'workspace.records.migration.apply',
          { task: { action: 'migration-step', spec }, review: result.review },
          s.a,
          current
        );
        result = step.result;
      }
      return result;
    }
    t.is((await move(true)).status, 'complete');
    const nested = definition(1);
    const dependent = {
      ...change,
      id: randomUUID(),
      definition: {
        ...nested,
        query: {
          where: {
            ...nested.query.where,
            where: { op: 'empty', field: 'memo' },
          },
        },
      },
    };
    const planned = await rpc(s, 'workspace.records.views', {
      task: { action: 'plan', change: dependent },
    });
    if (planned.result.status !== 'review') throw new Error('Review refused');
    const applied = await rpc(s, 'workspace.records.views.apply', {
      task: { action: 'commit', change: dependent },
      review: planned.result.review,
    });
    t.is(applied.result.status, 'saved');
    t.deepEqual(await move(false), { status: 'error', code: 'conflict' });
    await s.enroll(policy.policyVersion, { definitions: [s.schema, extra] });
    const retained = await rpc(
      s,
      'workspace.records.views',
      { task: { action: 'open', id: dependent.id, page: {} } },
      s.b
    );
    t.is(retained.result.status, 'opened');
  });

  test('record queries X18 an incomplete operation cannot split a historical cut when the final event is hidden', async t => {
    const s = await fixture(t);
    const hidden = randomUUID();
    await s.enroll(null, {
      policy: {
        ...s.policy,
        restrictions: [{ type: 'entry', record: hidden, roles: ['owner'] }],
      },
    });
    await s.run(s.a, s.prepare);
    const transaction = {
      retryKey: createRetryKey(),
      operations: [randomUUID(), hidden].map((id, i) => ({
        type: 'entry',
        version: 1,
        id,
        values: { code: 'value' + i },
      })),
    };
    const plan = await s.transaction(s.a, { action: 'plan', transaction });
    if (plan.status !== 'review') throw new Error('Expected review');
    const saved = await s.transaction(
      s.a,
      { action: 'commit', transaction },
      plan.review
    );
    if (saved.status !== 'committed')
      throw new Error('Expected an atomic write');
    const log = await s.changes(s.a);
    if (log.status !== 'page') throw new Error('Missing history');
    const at = log.events.find(e => e.id !== hidden)?.at;
    if (!at) throw new Error('Missing first event');
    await s.db
      .$executeRaw`UPDATE extension_record_audit SET occurred_at=${new Date(at + 1)}
      WHERE workspace_id=${s.workspaceId} AND record_id=${hidden}::uuid`;
    await s.db.$executeRaw`DELETE FROM extension_record_events
      WHERE workspace_id=${s.workspaceId} AND record_id=${hidden}::uuid`;
    const partial = await s.query(s.b, { at }, 'as-of');
    if (partial.status !== 'snapshot') throw new Error('Missing visible point');
    t.is(partial.page.total, 0);
    t.deepEqual(await s.query(s.a, { at }, 'as-of'), {
      status: 'gap',
      reason: 'missing',
    });
  });

  test('record queries X18 deletion history uses current field rights, expires explicitly and is blocked on history revocation', async t => {
    const s = await fixture(t);
    const current = await s.enroll();
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const row = await write(s, {
      code: 'first',
      estimate: 1,
      private: 'secret',
    });
    const updated = await write(s, { estimate: 3 }, row.id, row.version);
    const reviewed = await s.remove(s.a, updated.id, updated.version);
    if (reviewed.status !== 'review') throw new Error('Missing removal review');
    const result = await s.remove(
      s.a,
      updated.id,
      updated.version,
      reviewed.review
    );
    t.is(result.status, 'removed');
    const history = await s.changes(s.b, { id: row.id });
    if (history.status !== 'page')
      throw new Error('Member history unavailable');
    t.deepEqual(
      history.events.map(e => e.action),
      ['create', 'update', 'delete']
    );
    t.deepEqual(
      history.events.map(e => e.after?.values.estimate),
      [1, 3, undefined]
    );
    t.deepEqual(history.events[2].before?.values, {
      code: 'first',
      estimate: 3,
    });
    t.is(history.events[2].after, null);
    t.false(JSON.stringify(history.events).includes('secret'));
    await s.db
      .$executeRaw`UPDATE extension_record_events SET occurred_at=now()-interval '31 days'
      WHERE workspace_id=${s.workspaceId} AND record_id=${row.id}::uuid`;
    t.deepEqual(await s.changes(s.b, { id: row.id, after: history.cursor }), {
      status: 'gap',
    });
    await s.enroll(current.policyVersion, {
      policy: {
        ...s.policy,
        roles: s.policy.roles.map(role =>
          role.key === 'author' ? { ...role, actions: ['view'] } : role
        ),
      },
    });
    t.is((await memberPage(s, {})).total, 0);
    t.deepEqual(await s.changes(s.b, { id: row.id }), denied);
  });
}
