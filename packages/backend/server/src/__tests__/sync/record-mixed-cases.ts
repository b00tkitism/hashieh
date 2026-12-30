import { randomUUID } from 'node:crypto';

import { createRetryKey, transaction } from '@affine/realtime/record-commit';
import { type RecordData, recordIdentity } from '@affine/realtime/records';
import ava, { type ExecutionContext } from 'ava';

import { RecordRights } from '../../core/extensions/permissions';
import {
  deletedRights,
  rightsForDeleted,
} from '../../core/extensions/record-remove';
import { ScopeDirectory } from '../../core/extensions/record-scopes';
import type { recordFixture } from './gateway.spec';

const schema = { type: 'entry', version: 1 };
const edit = (row: RecordData, values: object) => ({
  ...schema,
  id: row.id,
  expected: row.version,
  values,
});
const remove = (row: RecordData) => ({
  ...schema,
  id: row.id,
  expected: row.version,
  remove: true,
});
const endpoint = (id: string, expected: string | null) => ({
  type: 'entry',
  id,
  expected,
});
const ref = (row: RecordData) => endpoint(row.id, row.version);
const denied = { status: 'error', code: 'permission_denied' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const link = (
  from: ReturnType<typeof endpoint>,
  to: ReturnType<typeof endpoint>
) => ({ ...schema, key: 'owns', from, to, action: 'link' });

export function registerMixedCases(fixture: typeof recordFixture) {
  async function setup(t: ExecutionContext, scoped = false) {
    const s = await fixture(t, false, false, true, true);
    if (scoped)
      Object.assign(s.schema, {
        fields: [
          ...s.schema.fields.map(f => ({ ...f, unique: false })),
          { key: 'zone', kind: 'text' },
        ],
        scope: { field: 'zone', inherit: true, counters: [{ key: 'serial' }] },
      });
    const policy = {
      ...s.policy,
      ...(scoped
        ? {
            scopes: ['one', 'two'].map(key => ({
              key,
              bindings: s.policy.bindings,
            })),
          }
        : {}),
    };
    const enroll = await s.enroll(null, { policy, definitions: [s.schema] });
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const draft = (code: string, up?: string, zone = 'one') => ({
      ...schema,
      id: randomUUID(),
      values: { code, rank: 1, ...(up ? { up } : scoped ? { zone } : {}) },
    });
    const write = async (code: string, up?: string, zone?: string) => {
      const row = draft(code, up, zone);
      const result = await s.run(s.a, s.save(row.id, row.values));
      if (result.status !== 'ok')
        throw new Error('Missing fixture row ' + result.status);
      return result.record;
    };
    const get = (id: string) => s.run(s.a, { action: 'get', id });
    const preview = (plan: object, client = s.a) =>
      s.transaction(client, { action: 'plan', transaction: plan });
    const review = async (plan: object, client = s.a) => {
      const approved = await preview(plan, client);
      if (approved.status !== 'review')
        throw new Error('Missing mixed review ' + JSON.stringify(approved));
      return approved;
    };
    const apply = (plan: object, token: unknown, client = s.a) =>
      s.transaction(client, { action: 'commit', transaction: plan }, token);
    const commit = async (plan: object) => {
      const saved = await apply(plan, (await review(plan)).review);
      if (saved.status !== 'committed')
        throw new Error('Missing mixed receipt ' + JSON.stringify(saved));
      return saved;
    };
    const snapshot = async () => {
      const w = s.workspaceId;
      return s.db.$queryRaw`SELECT
       (SELECT count(*)::int FROM extension_records WHERE workspace_id=${w}) AS rows,
       (SELECT count(*)::int FROM extension_record_removed WHERE workspace_id=${w}) AS removed,
       (SELECT count(*)::int FROM extension_record_audit WHERE workspace_id=${w}) AS audit,
       (SELECT count(*)::int FROM extension_record_events WHERE workspace_id=${w}) AS events,
       (SELECT count(*)::int FROM extension_record_edges WHERE workspace_id=${w}) AS edges,
       (SELECT count(*)::int FROM extension_change_outbox o JOIN extension_record_events e ON e.event_id=o.event_id WHERE e.workspace_id=${w}) AS pending`;
    };
    return {
      ...s,
      policy,
      enrolled: enroll,
      write,
      draft,
      get,
      preview,
      review,
      apply,
      commit,
      snapshot,
    };
  }
  ava.serial(
    'mixed transactions Z03 resume after rollback and recover one origin without duplicate events',
    async t => {
      const s = await setup(t);
      const old = await s.write('before');
      const draft = s.draft('created');
      const hidden = randomUUID();
      const made = { ...draft, values: { ...draft.values, private: hidden } };
      const origin = randomUUID();
      const plan = {
        origin,
        retryKey: createRetryKey(),
        operations: [made, edit(old, { rank: 3 })],
      };
      const approved = await s.review(plan);
      const race = await s.run(
        s.other,
        s.save(old.id, { rank: 2 }, old.version)
      );
      if (race.status !== 'ok') throw new Error('Missing competing write');
      const start = await s.changes(s.a, { tail: true });
      if (start.status !== 'page') throw new Error('Missing history cursor');
      const before = await s.snapshot();
      const failed = await s.apply(plan, approved.review);
      t.deepEqual(failed, { status: 'rejected', index: 1, code: 'stale' });
      const receipt = (retryKey: string) =>
        s.transaction(s.other, { action: 'receipt', retryKey });
      t.deepEqual(await receipt(plan.retryKey), failed);
      t.deepEqual(await s.preview(plan, s.other), failed);
      t.deepEqual(await s.snapshot(), before);
      const idle = await s.changes(s.other, { after: start.cursor });
      if (idle.status !== 'page') throw new Error('Resume failed');
      t.deepEqual(idle.events, []);
      t.is(idle.cursor, start.cursor);

      // A corrected submission needs a fresh key. Recover via a second socket
      // using only that key and the pre-failure history cursor.
      const corrected = {
        origin,
        retryKey: createRetryKey(),
        operations: [made, edit(race.record, { rank: 3 })],
      };
      const saved = await s.commit(corrected);
      t.deepEqual(await receipt(corrected.retryKey), saved);
      t.deepEqual(await s.preview(corrected, s.other), saved);
      const first = await s.changes(s.other, { after: start.cursor, first: 1 });
      if (first.status !== 'page') throw new Error('No first page');
      t.is(first.events.length, 1);
      t.true(first.more);
      const next = await s.changes(s.other, { after: first.cursor });
      if (next.status !== 'page') throw new Error('No second page');
      t.false(next.more);
      const events = [...first.events, ...next.events];
      t.deepEqual(
        events.map(e => e.id),
        [made.id, old.id]
      );
      t.deepEqual(
        events.map(e => e.action),
        ['create', 'update']
      );
      t.is(new Set(events.map(e => e.eventId)).size, 2);
      for (const [index, event] of events.entries()) {
        t.is(event.actor, s.owner.user.id);
        t.is(event.origin, origin);
        t.is(event.operationId, saved.operationId);
        t.is(event.after?.version, saved.items[index].version);
      }
      const replay = await s.changes(s.a, { after: start.cursor });
      if (replay.status !== 'page') throw new Error('Replay failed');
      t.deepEqual(replay.events, events);
      t.is(replay.cursor, next.cursor);
      t.deepEqual(await s.changes(s.b, { after: start.cursor }), {
        status: 'gap',
      });
      const member = await s.changes(s.b);
      if (member.status !== 'page') throw new Error('Member history failed');
      t.true(member.events.some(e => e.id === made.id));
      t.is(first.events[0].after?.values.private, hidden);
      t.false(JSON.stringify(member).includes(hidden));
    }
  );
  ava.serial(
    'mixed transactions X19 allow a replacement at both limits and validate the final unique index',
    async t => {
      const s = await setup(t);
      const old = await s.write('staged');
      const [footprint] = await s.db.$queryRaw<
        { bytes: number }[]
      >`SELECT size_bytes::int AS bytes FROM extension_record_types WHERE workspace_id=${s.workspaceId} AND type_id='entry'`;
      const initial = await s.enroll(s.enrolled.policyVersion, {
        policy: { ...s.policy, limits: { rows: 1, rowBytes: footprint.bytes } },
        definitions: [s.schema],
      });
      const replacement = s.draft('staged');
      const plan = {
        retryKey: createRetryKey(),
        operations: [remove(old), replacement],
      };
      const before = await s.snapshot();
      await s.review(plan);
      await s.review({
        ...plan,
        retryKey: createRetryKey(),
        operations: [replacement, remove(old)],
      });
      const large = {
        ...replacement,
        values: { ...replacement.values, code: 'longer replacement' },
      };
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [remove(old), large],
        }),
        { status: 'rejected', index: 1, code: 'limit' }
      );
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [remove({ ...old, version: randomUUID() }), replacement],
        }),
        { status: 'rejected', index: 0, code: 'stale' }
      );
      t.deepEqual(await s.snapshot(), before);
      const result = await s.commit(plan);
      t.deepEqual(await s.preview(plan), result);
      t.is((await s.get(old.id)).status, 'error');
      t.is((await s.get(replacement.id)).status, 'ok');
      const [{ rows, bytes, owner }] = await s.db.$queryRaw<
        { rows: number; bytes: number; owner: string }[]
      >`SELECT (SELECT count(*)::int FROM extension_records WHERE workspace_id=${s.workspaceId}) AS rows,
      size_bytes::int AS bytes,(SELECT record_id FROM extension_record_unique WHERE workspace_id=${s.workspaceId}) AS owner
      FROM extension_record_types WHERE workspace_id=${s.workspaceId} AND type_id='entry'`;
      t.deepEqual(
        { rows, bytes, owner },
        { rows: 1, bytes: footprint.bytes, owner: replacement.id }
      );
      await s.enroll(initial.policyVersion, {
        policy: s.policy,
        definitions: [s.schema],
      });
      t.deepEqual(await s.run(s.a, s.save(randomUUID(), replacement.values)), {
        status: 'invalid',
        issues: [{ field: 'code', code: 'duplicate' }],
      });
    }
  );
  ava.serial(
    'mixed transactions X19 swaps release old unique values without allowing a duplicate or excess rows',
    async t => {
      const s = await setup(t);
      const a = await s.write('a'),
        b = await s.write('b');
      await s.enroll(s.enrolled.policyVersion, {
        policy: { ...s.policy, limits: { rows: 2 } },
        definitions: [s.schema],
      });
      const before = await s.snapshot();
      const swap = {
        retryKey: createRetryKey(),
        operations: [edit(a, { code: 'b' }), edit(b, { code: 'a' })],
      };
      await s.review(swap);
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [edit(a, { code: 'c' }), edit(b, { code: 'c' })],
        }),
        {
          status: 'rejected',
          index: 1,
          code: 'invalid',
          issues: [{ field: 'code', code: 'duplicate' }],
        }
      );
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [edit(a, { code: 'b' }), edit(b, { code: 'b' })],
        }),
        {
          status: 'rejected',
          index: 0,
          code: 'invalid',
          issues: [{ field: 'code', code: 'duplicate' }],
        }
      );
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [edit(a, { code: 'b' }), edit(b, { rank: 2 })],
        }),
        {
          status: 'rejected',
          index: 0,
          code: 'invalid',
          issues: [{ field: 'code', code: 'duplicate' }],
        }
      );
      t.deepEqual(
        await s.preview({
          retryKey: createRetryKey(),
          operations: [remove(a), s.draft('a'), s.draft('c')],
        }),
        { status: 'rejected', index: 2, code: 'limit' }
      );
      t.deepEqual(await s.snapshot(), before);
      await s.commit(swap);
      const readA = await s.get(a.id),
        readB = await s.get(b.id);
      t.is(readA.status === 'ok' && readA.record.values.code, 'b');
      t.is(readB.status === 'ok' && readB.record.values.code, 'a');
    }
  );
  ava.serial(
    'mixed transactions X19 resolve a deleted parent only to check a requested child',
    async t => {
      const s = await setup(t, true);
      const parent = await s.write('parent');
      const child = await s.write('child', parent.id);
      const nested = await s.write('leaf', child.id);
      const plan = {
        retryKey: createRetryKey(),
        operations: [remove(nested), remove(child), remove(parent)],
      };
      const result = await s.commit(plan);
      t.is(result.items.length, 3);
      const id = recordIdentity.parse(s.scope);
      async function check(current: typeof s.enrolled, allowed: boolean) {
        await s.db.$transaction(async tx => {
          const scopes = await ScopeDirectory.load(tx, id, current);
          const rights = new RecordRights(
            id,
            { role: 'admin', generation: 1n, guest: false, scopes },
            current,
            current.definitions[0]
          );
          const found = await deletedRights(tx, rights, [nested.id]);
          t.deepEqual([...found.keys()], [nested.id]);
          t.is(found.get(nested.id)?.can('delete', nested.id), allowed);
          const target = await rightsForDeleted(tx, rights, nested.id);
          t.is(target?.can('view', nested.id), allowed);
          t.false(scopes.has('entry', nested.id));
          t.false(scopes.has('entry', parent.id));
        });
      }
      await check(s.enrolled, true);
      const limited = await s.enroll(s.enrolled.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [{ key: 'two', bindings: s.policy.bindings }],
        },
        definitions: [s.schema],
      });
      await check(limited, false);
    }
  );
  ava.serial(
    'mixed transactions X19 enforce the same scoped relationship rights as direct edits',
    async t => {
      const s = await setup(t, true);
      const a = await s.write('a'),
        b = await s.write('b'),
        c = await s.write('c');
      const seed = await s.commit({
        retryKey: createRetryKey(),
        operations: [edit(a, { rank: 2 })],
        relationships: [link(ref(a), ref(b))],
      });
      const edge = seed.relationships?.[0];
      if (!edge) throw new Error('Missing relationship');
      const from = { ...a, version: seed.items[0].version };
      const limited = { native: 'admin', role: 'limited' };
      await s.enroll(s.enrolled.policyVersion, {
        definitions: [s.schema],
        policy: {
          ...s.policy,
          roles: [
            ...s.policy.roles,
            { key: 'limited', actions: ['view', 'share', 'change'] },
          ],
          bindings: [...s.policy.bindings, limited],
          scopes: [
            { key: 'one', bindings: [limited] },
            { key: 'two', bindings: s.policy.bindings },
          ],
        },
      });
      const before = await s.snapshot();
      const record = (id: string) => ({ kind: 'record', type: 'entry', id });
      for (const [direct, relationship] of [
        [
          {
            operation: 'link',
            value: { key: 'owns', from: record(b.id), to: record(c.id) },
          },
          link(ref(b), ref(c)),
        ],
        [
          {
            operation: 'unlink',
            value: {
              key: 'owns',
              id: edge.id,
              from: record(from.id),
              to: record(b.id),
            },
          },
          { ...link(ref(from), ref(b)), action: 'unlink', id: edge.id },
        ],
      ] as const) {
        t.deepEqual(await s.edgePlan(direct), denied);
        t.deepEqual(
          await s.preview({
            retryKey: createRetryKey(),
            operations: [edit(c, { rank: 5 })],
            relationships: [relationship],
          }),
          denied
        );
      }
      t.deepEqual(await s.snapshot(), before);
      await s.commit({
        retryKey: createRetryKey(),
        operations: [edit(c, { rank: 5 })],
      });
    }
  );
  ava.serial(
    'mixed transactions X19 a reviewed move, update, create, link, unlink and deletion share one receipt and outbox',
    async t => {
      const s = await setup(t, true);
      const old = await s.write('old');
      const node = await s.write('node', old.id);
      const survivor = await s.write('survivor', node.id);
      const target = await s.write('target', undefined, 'two');
      const seed = {
        retryKey: createRetryKey(),
        operations: [edit(old, { rank: 2 })],
        relationships: [link(ref(old), ref(node))],
      };
      const initial = await s.commit(seed);
      const edge = initial.relationships?.[0];
      if (!edge) throw new Error('Missing first edge');
      const previous = { ...old, version: initial.items[0].version };
      const made = s.draft('created', target.id);
      const plan = {
        retryKey: createRetryKey(),
        origin: randomUUID(),
        operations: [
          remove(previous),
          edit(node, { up: target.id, rank: 4 }),
          made,
          edit(target, { code: 'after' }),
        ],
        relationships: [
          link(endpoint(made.id, null), ref(node)),
          { ...link(ref(previous), ref(node)), action: 'unlink', id: edge.id },
        ],
      };
      const before = await s.snapshot();
      const first = await s.review(plan);
      t.deepEqual(first.before, [
        { zone: 'one', code: 'old', rank: 2 },
        { up: old.id, rank: 1 },
        null,
        { code: 'target' },
      ]);
      t.deepEqual(await s.snapshot(), before);
      t.deepEqual(
        await s.apply(
          { ...plan, relationships: [plan.relationships[0]] },
          first.review
        ),
        stale
      );
      const applied = await s.commit(plan);
      t.is(applied.items[0].removed, true);
      t.is(applied.items[0].version, previous.version);
      t.deepEqual(
        applied.relationships?.map(edge => edge.action),
        ['link', 'unlink']
      );
      t.is(applied.relationships?.[1].id, edge.id);
      t.deepEqual(await s.preview(plan), applied);
      t.deepEqual(
        await s.transaction(s.other, {
          action: 'receipt',
          retryKey: plan.retryKey,
        }),
        applied
      );
      const [state] = await s.db.$queryRaw<
        { events: number; pending: number; audit: number }[]
      >`SELECT
    count(*)::int AS events, count(o.event_id)::int AS pending,count(a.event_id)::int AS audit
    FROM extension_record_events e LEFT JOIN extension_change_outbox o ON o.event_id=e.event_id
    LEFT JOIN extension_record_audit a ON a.event_id=e.event_id
    WHERE e.operation_id=${applied.operationId}::uuid AND e.origin_id=${plan.origin}::uuid`;
      t.deepEqual(state, { events: 4, pending: 4, audit: 4 });
      const moved = await s.get(node.id);
      const leaf = await s.get(survivor.id);
      if (moved.status !== 'ok' || leaf.status !== 'ok')
        throw new Error('Lost subtree');
      t.is(moved.record.values.up, target.id);
      t.is(leaf.record.counters, undefined);
      await s.enroll(s.enrolled.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [{ key: 'two', bindings: s.policy.bindings }],
        },
        definitions: [s.schema],
      });
      t.deepEqual(
        await s.transaction(s.a, {
          action: 'receipt',
          retryKey: plan.retryKey,
        }),
        denied
      );
    }
  );
  ava.serial(
    'mixed transactions X19 child creation must remain permitted after a later ancestor move',
    async t => {
      const s = await setup(t, true);
      const parent = await s.write('parent'),
        target = await s.write('destination', undefined, 'two');
      const creator = { native: 'admin', role: 'entryCreator' };
      const move = edit(parent, { up: target.id, zone: null });
      const child = s.draft('born', parent.id);
      const policy = {
        ...s.policy,
        roles: [
          ...s.policy.roles.map(role => ({
            ...role,
            actions: role.actions.filter(action => action !== 'create'),
          })),
          { key: 'entryCreator', actions: ['view', 'create'] },
        ],
        bindings: [...s.policy.bindings, creator],
        scopes: [
          { key: 'one', bindings: [...s.policy.bindings, creator] },
          { key: 'two', bindings: s.policy.bindings },
        ],
      };
      const limited = await s.enroll(s.enrolled.policyVersion, {
        policy,
        definitions: [s.schema],
      });
      const before = await s.snapshot();
      for (const operations of [
        [child, move],
        [move, child],
      ])
        t.deepEqual(
          await s.preview({ retryKey: createRetryKey(), operations }),
          denied
        );
      t.deepEqual(await s.snapshot(), before);
      await s.enroll(limited.policyVersion, {
        policy: {
          ...policy,
          scopes: policy.scopes.map(item => ({
            ...item,
            bindings: policy.bindings,
          })),
        },
        definitions: [s.schema],
      });
      const plan = { retryKey: createRetryKey(), operations: [child, move] };
      const saved = await s.commit(plan);
      t.deepEqual(await s.preview(plan), saved);
    }
  );

  ava.serial(
    'mixed transactions X19 stale late removal rolls back every record, edge, audit, event and pending outbox item',
    async t => {
      const s = await setup(t);
      const retiring = await s.write('retire'),
        a = await s.write('first'),
        b = await s.write('second');
      const made = s.draft('uncommitted');
      const plan = {
        retryKey: createRetryKey(),
        operations: [made, edit(a, { code: 'modified' }), remove(retiring)],
        relationships: [link(ref(a), ref(b))],
      };
      const review = await s.review(plan);
      t.is(
        (
          await s.run(
            s.other,
            s.save(retiring.id, { rank: 9 }, retiring.version)
          )
        ).status,
        'ok'
      );
      const before = await s.snapshot();
      const error = await s.apply(plan, review.review);
      t.deepEqual(error, { status: 'rejected', index: 2, code: 'stale' });
      t.deepEqual(await s.preview(plan), error);
      t.deepEqual(await s.snapshot(), before);
      t.deepEqual(await s.get(made.id), { status: 'error', code: 'not_found' });
      const row = await s.get(a.id);
      t.is(row.status === 'ok' && row.record.version, a.version);
      t.is(
        (
          await s.commit({
            ...plan,
            retryKey: createRetryKey(),
            operations: [made, edit(a, { code: 'modified' })],
          })
        ).relationships?.length,
        1
      );
    }
  );
  ava.serial(
    'mixed transactions X19 stale relationship endpoints, cycles, orphan and cross-store targets cannot commit',
    async t => {
      const s = await setup(t);
      const a = await s.write('a'),
        b = await s.write('b');
      const created = s.draft('held', a.id);
      const plan = {
        retryKey: createRetryKey(),
        operations: [created],
        relationships: [link(ref(a), ref(b))],
      };
      const review = await s.review(plan);
      t.is(
        (await s.run(s.other, s.save(b.id, { rank: 3 }, b.version))).status,
        'ok'
      );
      const before = await s.snapshot();
      t.deepEqual(await s.apply(plan, review.review), {
        status: 'rejected',
        index: 1,
        code: 'stale',
      });
      const check = (operations: object[]) =>
        s.preview({ retryKey: createRetryKey(), operations });
      t.like(await check([created, edit(a, { up: created.id })]), {
        status: 'rejected',
        code: 'invalid',
      });
      t.like(await check([created, remove(a)]), {
        status: 'rejected',
        code: 'conflict',
      });
      t.deepEqual(
        await s.preview({
          ...plan,
          retryKey: createRetryKey(),
          relationships: [{ ...plan.relationships[0], key: 'mentions' }],
        }),
        { status: 'error', code: 'invalid' }
      );
      // Z08 a second extension is a different enrollment, even at this
      // workspace and with the same type name. A plan cannot opt it in.
      const extensionId = 'org.example.other';
      t.false(
        transaction.safeParse({
          ...plan,
          operations: [created, { ...edit(a, { rank: 1 }), extensionId }],
        }).success
      );
      t.false(
        transaction.safeParse({ ...plan, participants: [extensionId] }).success
      );
      for (const endpoint of [
        { ...ref(a), extensionId },
        { kind: 'note', docId: 'x' },
        { kind: 'block', docId: 'x', blockId: 'a' },
        { ...ref(a), workspaceId: 'other' },
      ]) {
        t.false(
          transaction.safeParse({
            ...plan,
            relationships: [{ ...plan.relationships[0], from: endpoint }],
          }).success
        );
      }
      t.deepEqual(await s.snapshot(), before);
    }
  );
  ava.serial(
    'mixed transactions X19 subtree placement, guards and scoped rights are rechecked with the whole plan',
    async t => {
      const s = await setup(t, true);
      const root = await s.write('root'),
        dest = await s.write('dest', undefined, 'two');
      const a = await s.write('a', root.id),
        b = await s.write('b');
      const plan = {
        retryKey: createRetryKey(),
        operations: [edit(a, { up: dest.id }), remove(b)],
      };
      const review = await s.review(plan);
      await s.write('new descendent', a.id);
      t.deepEqual(await s.apply(plan, review.review), stale);
      t.deepEqual(await s.preview(plan, s.b), denied);
      await s.enroll(s.enrolled.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [
            {
              key: 'one',
              bindings: s.policy.bindings,
              policies: [
                {
                  type: 'entry',
                  rules: [
                    { kind: 'approval', fields: ['estimate'], required: 1 },
                  ],
                },
              ],
            },
            { key: 'two', bindings: s.policy.bindings },
          ],
        },
        definitions: [s.schema],
      });
      const before = await s.snapshot();
      const rejected = await s.preview({
        ...plan,
        operations: [s.draft('new'), edit(a, { estimate: 3 }), remove(b)],
      });
      t.like(rejected, {
        status: 'rejected',
        index: 1,
        issues: [{ code: 'approval' }],
      });
      t.deepEqual(await s.snapshot(), before);
    }
  );
}
