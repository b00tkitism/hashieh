import { randomUUID } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import ava, { type ExecutionContext } from 'ava';

import type { recordFixture } from './gateway.spec';

const denied = { status: 'error', code: 'permission_denied' } as const;

export function registerScopeCases(fixture: typeof recordFixture) {
  async function setup(
    t: ExecutionContext,
    tree = false,
    files = false,
    maximum = 0
  ) {
    const s = await fixture(t, files, false, tree);
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f => ({
          ...f,
          unique: maximum > 0 && f.key === 'code',
          ...(files && f.key === 'asset' ? { required: true } : {}),
        })),
        { key: 'zone', kind: 'text', required: !tree },
        { key: 'link', kind: 'reference', targetType: 'entry' },
      ],
      scope: {
        field: 'zone',
        ...(tree && { inherit: true }),
        ...(maximum && {
          counters: [{ key: 'number', maximum }, { key: 'copy' }],
        }),
      },
    });
    const owner = { role: 'owner', native: 'admin' };
    const member = { accountId: s.member.user.id };
    const policy = {
      ...s.policy,
      bindings: [
        owner,
        { ...member, role: 'reader' },
        { ...member, role: 'author' },
      ],
      scopes: [
        { key: 'north', bindings: [owner, { ...member, role: 'author' }] },
        { key: 'south', bindings: [owner, { ...member, role: 'reader' }] },
        { key: 'west', bindings: [owner] },
      ],
    };
    const grant = (expected: string | null, config: object = policy) =>
      s.enroll(expected, { policy: config, definitions: [s.schema] });
    const enrollment = await grant(null);
    t.is((await s.run(s.a, s.prepare)).status, 'ready');
    const write = async (values: object, client = s.a) => {
      const result = await s.run(client, s.save(randomUUID(), values));
      if (result.status !== 'ok')
        throw new Error('Expected authorized create ' + JSON.stringify(result));
      return result.record;
    };
    const get = async (id: string, client = s.b) =>
      s.run(client, { action: 'get', id });
    const page = async (client = s.b) => {
      const result = await s.query(client, { measure: 'estimate' });
      if (result.status !== 'page')
        throw new Error(
          'Expected an authorized page ' + JSON.stringify(result)
        );
      return result;
    };
    return { ...s, grant, policy, enrollment, write, get, page };
  }

  ava.serial(
    'record scopes X01 concurrent direct retries are stable and allocation is independent and private',
    async t => {
      const s = await setup(t, false, false, 24);
      const run = async (
        id: string,
        zone: string,
        code: string,
        other = false
      ) => {
        const result = await s.run(
          other ? s.other : s.a,
          s.save(id, { zone, code })
        );
        if (result.status !== 'ok')
          throw new Error('Counter create failed ' + JSON.stringify(result));
        return result.record;
      };
      const first = randomUUID();
      const [left, right] = await Promise.all([
        run(first, 'north', 'once'),
        run(first, 'north', 'once', true),
      ]);
      t.deepEqual(left, right);
      t.deepEqual(left.counters, { number: 1, copy: 1 });
      t.false('sequence' in left);
      t.deepEqual(
        await s.run(s.a, s.save(first, { code: 'once', zone: 'north' })),
        { status: 'ok', record: left }
      );
      t.deepEqual(
        await s.run(s.a, s.save(first, { zone: 'north', code: 'changed' })),
        { status: 'error', code: 'conflict' }
      );
      t.deepEqual(
        await s.run(s.b, s.save(first, { zone: 'north', code: 'once' })),
        { status: 'error', code: 'conflict' }
      );
      const rows = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          run(randomUUID(), i % 2 ? 'south' : 'north', 'item-' + i, i % 3 === 0)
        )
      );
      const assigned = (name: string) =>
        rows
          .filter(r => r.values.zone === name)
          .map(r => r.counters?.number)
          .sort((a, b) => Number(a) - Number(b));
      t.deepEqual(assigned('north'), [2, 3, 4, 5, 6, 7]);
      t.deepEqual(assigned('south'), [1, 2, 3, 4, 5, 6]);
      const hidden = await s.get(first);
      if (hidden.status !== 'ok') throw new Error('Missing redacted row');
      t.false('counters' in hidden.record);
      t.true(
        (await s.page()).items.every(
          r => !('counters' in r) && !('sequence' in r)
        )
      );
      t.deepEqual(await s.get(randomUUID()), denied);
      const changed = await s.run(
        s.a,
        s.save(first, { estimate: 3 }, left.version)
      );
      if (changed.status !== 'ok') throw new Error('Missing edit');
      t.deepEqual(changed.record.counters, left.counters);
      t.deepEqual(
        await s.run(s.a, s.save(first, { zone: 'north', code: 'once' })),
        { status: 'error', code: 'conflict' }
      );
    }
  );

  ava.serial(
    'record scopes X01 preview rollback, failed writes, deletion and exhaustion never reuse or skip a number',
    async t => {
      const s = await setup(t, false, false, 2);
      const first = randomUUID();
      const item = (id: string, code: string) => ({
        id,
        type: 'entry',
        version: 1,
        values: { code, zone: 'north' },
      });
      const plan = {
        retryKey: createRetryKey(),
        operations: [item(first, 'first'), item(randomUUID(), 'duplicate')],
      };
      const heads = () =>
        s.db.$queryRaw<
          { issued: bigint }[]
        >`SELECT issued FROM extension_scope_counters WHERE workspace_id=${s.workspaceId} AND scope_key='north' ORDER BY counter_key`;
      const review = await s.transaction(s.a, {
        action: 'plan',
        transaction: plan,
      });
      if (review.status !== 'review')
        throw new Error('Missing preview ' + JSON.stringify(review));
      t.deepEqual(await heads(), []);
      await s.write({ code: 'duplicate', zone: 'south' });
      const failed = await s.transaction(
        s.a,
        { action: 'commit', transaction: plan },
        review.review
      );
      t.is(failed.status, 'rejected');
      t.deepEqual(await heads(), []);
      t.is(
        (await s.run(s.a, s.save(first, { zone: 'north', code: 'duplicate' })))
          .status,
        'invalid'
      );
      t.deepEqual(await heads(), []);
      const row = await s.write({ zone: 'north', code: 'valid' });
      t.deepEqual(row.counters, { number: 1, copy: 1 });
      const consent = await s.remove(s.a, row.id, row.version);
      if (consent.status !== 'review')
        throw new Error('Missing removal review');
      t.is(
        (await s.remove(s.a, row.id, row.version, consent.review)).status,
        'removed'
      );
      t.deepEqual(await s.run(s.a, s.save(row.id, row.values)), {
        status: 'error',
        code: 'conflict',
      });
      const next = await s.write({ zone: 'north', code: 'second' });
      t.deepEqual(next.counters, { number: 2, copy: 2 });
      t.deepEqual(
        await s.run(s.a, s.save(first, { zone: 'north', code: 'last' })),
        { status: 'error', code: 'limit' }
      );
      t.deepEqual(await heads(), [{ issued: 2n }, { issued: 2n }]);
      t.deepEqual((await s.write({ zone: 'south', code: 'last' })).counters, {
        number: 2,
        copy: 2,
      });
    }
  );

  ava.serial(
    'record scopes X01 a moved subtree suppresses original allocations until it returns, without issuing replacements',
    async t => {
      const s = await setup(t, true, false, 8);
      const n = await s.write({ code: 'n', zone: 'north', rank: 1 });
      const child = await s.write({ code: 'c', up: n.id, rank: 1 });
      t.deepEqual(child.counters, { number: 2, copy: 2 });
      const moved = await s.run(
        s.a,
        s.save(n.id, { zone: 'south' }, n.version)
      );
      if (moved.status !== 'ok') throw new Error('Move failed');
      t.false('counters' in moved.record);
      const before = await s.get(child.id, s.a);
      if (before.status !== 'ok') throw new Error('Child missing');
      t.false('counters' in before.record);
      t.deepEqual(
        (await s.write({ code: 's', zone: 'south', rank: 2 })).counters,
        { number: 1, copy: 1 }
      );
      const returned = await s.run(
        s.a,
        s.save(n.id, { zone: 'north' }, moved.record.version)
      );
      if (returned.status !== 'ok') throw new Error('Return failed');
      t.deepEqual(returned.record.counters, n.counters);
      const after = await s.get(child.id, s.a);
      if (after.status !== 'ok') throw new Error('Restored child missing');
      t.deepEqual(after.record.counters, child.counters);
    }
  );

  ava.serial(
    'record scopes X02 stage a new file without granting access to the destination or another row',
    async t => {
      const s = await setup(t, false, true);
      const id = randomUUID();
      const stage = {
        action: 'stage',
        field: 'asset',
        mime: 'text/plain',
        bytes: Buffer.from('field').toString('base64'),
        id,
      };
      const staged = await s.file(s.b, stage);
      if (staged.status !== 'staged')
        throw new Error('Expected staging for a new ID');
      const data = { asset: staged.file, code: 'upload' };
      t.deepEqual(
        await s.run(s.b, s.save(id, { ...data, zone: 'west' })),
        denied
      );
      t.deepEqual(
        await s.file(s.b, {
          action: 'read',
          field: 'asset',
          id,
          file: staged.file,
        }),
        denied
      );
      const saved = await s.run(s.b, s.save(id, { ...data, zone: 'north' }));
      t.is(saved.status, 'ok');
      t.is(
        (
          await s.file(s.b, {
            action: 'read',
            field: 'asset',
            id,
            file: staged.file,
          })
        ).status,
        'file'
      );
      const other = randomUUID();
      t.is(
        (await s.run(s.a, s.save(other, { code: 'hidden', zone: 'west' })))
          .status,
        'invalid'
      );
      const upload = await s.file(s.a, { ...stage, id: other });
      if (upload.status !== 'staged')
        throw new Error('Missing staged attachment');
      t.is(
        (
          await s.run(
            s.a,
            s.save(other, { code: 'hidden', zone: 'west', asset: upload.file })
          )
        ).status,
        'ok'
      );
      t.deepEqual(await s.file(s.b, { ...stage, id: other }), denied);
    }
  );

  ava.serial(
    'record scopes X03 check the moved subtree, not unrelated hidden roots',
    async t => {
      const s = await setup(t, true);
      const home = await s.write({ zone: 'north', code: 'a', rank: 1 });
      const away = await s.write({ zone: 'south', code: 'b', rank: 2 });
      const other = await s.write({ zone: 'west', code: 'unrelated', rank: 3 });
      const child = await s.write({ up: home.id, code: 'c', rank: 1 });
      const last = await s.write({ up: child.id, code: 'd', rank: 1 });
      const policy = {
        ...s.policy,
        scopes: s.policy.scopes.filter(m => m.key !== 'west'),
      };
      const limited = await s.grant(s.enrollment.policyVersion, policy);
      t.deepEqual(await s.get(other.id, s.a), denied);
      const changed = await s.run(
        s.a,
        s.save(child.id, { up: away.id }, child.version)
      );
      if (changed.status !== 'ok')
        throw new Error('Unrelated subtree blocked move');
      await s.grant(limited.policyVersion, {
        ...policy,
        restrictions: [{ type: 'entry', record: last.id, roles: ['reader'] }],
      });
      t.deepEqual(
        await s.run(
          s.a,
          s.save(child.id, { up: home.id }, changed.record.version)
        ),
        denied
      );
      const current = await s.get(child.id, s.a);
      if (current.status !== 'ok')
        throw new Error('Move unexpectedly affected parent access');
      t.is(current.record.values.up, away.id);
    }
  );

  ava.serial(
    'record scopes X03 re-enrollment cannot redefine the interpretation of stored scope fields',
    async t => {
      const s = await setup(t, true);
      const row = await s.write({ zone: 'west', code: 'restricted', rank: 1 });
      const request = s.approve(s.enrollment.policyVersion, {
        policy: s.policy,
        definitions: [{ ...s.schema, scope: undefined }],
      });
      t.deepEqual(await s.check(s.a, request), {
        status: 'error',
        code: 'version',
      });
      t.deepEqual(await s.get(row.id), denied);
    }
  );

  ava.serial(
    'record scopes X02 independent memberships gate writes, histories, counts, links and old leases',
    async t => {
      const s = await setup(t);
      const north = await s.write(
        { code: 'alpha', zone: 'north', estimate: 7 },
        s.b
      );
      const south = await s.write({
        code: 'beta',
        zone: 'south',
        estimate: 5,
        private: 'native',
      });
      const west = await s.write({
        code: 'secret',
        zone: 'west',
        estimate: 41,
      });
      const linked = await s.write({
        code: 'linked',
        zone: 'north',
        link: west.id,
      });
      t.deepEqual(await s.get(west.id), denied);
      for (const id of [south.id, linked.id]) {
        const read = await s.get(id);
        if (read.status !== 'ok') throw new Error('Visible scope denied');
        t.false('sequence' in read.record);
        t.false('link' in read.record.values);
        t.false('private' in read.record.values);
      }
      t.is((await s.page()).total, 3);
      t.is((await s.page()).measures?.sum, 12);
      t.is(
        (await s.run(s.b, s.save(north.id, { estimate: 8 }, north.version)))
          .status,
        'ok'
      );
      t.deepEqual(
        await s.run(s.b, s.save(south.id, { estimate: 6 }, south.version)),
        denied
      );
      t.deepEqual(
        await s.run(s.b, s.save(randomUUID(), { zone: 'south', code: 'no' })),
        denied
      );
      t.deepEqual(
        await s.run(s.b, s.save(randomUUID(), { zone: 'west', code: 'no' })),
        denied
      );
      t.deepEqual(
        await s.run(
          s.b,
          s.save(randomUUID(), { zone: 'undeclared', code: 'no' })
        ),
        denied
      );
      t.deepEqual(await s.changes(s.b, { id: south.id }), denied);
      const held = await s.lease(s.b);
      await s.grant(s.enrollment.policyVersion, {
        ...s.policy,
        scopes: s.policy.scopes.filter(m => m.key !== 'north'),
      });
      t.deepEqual(
        await s.use(s.b, held, { action: 'get', id: north.id }),
        denied
      );
      t.deepEqual(await s.get(north.id), denied);
      t.deepEqual(await s.changes(s.b, { id: north.id }), denied);
      t.is((await s.page()).total, 1);
      t.is((await s.page()).measures?.sum, 5);
      t.is((await s.get(south.id)).status, 'ok');
    }
  );

  ava.serial(
    'record scopes X02 a scope binding cannot exceed the release or revive a revoked native role',
    async t => {
      const s = await setup(t);
      const row = await s.write({ zone: 'north', code: 'x' });
      const other = await s.write({ zone: 'south', code: 'other' });
      const next = await s.grant(s.enrollment.policyVersion, {
        ...s.policy,
        bindings: s.policy.bindings.filter(b => b.role !== 'author'),
      });
      t.deepEqual(await s.get(row.id), denied);
      t.is((await s.get(other.id)).status, 'ok');
      await s.grant(next.policyVersion, {
        ...s.policy,
        scopes: s.policy.scopes.map(item => ({
          ...item,
          bindings: item.bindings.map(b =>
            b.role === 'owner' ? b : { ...b, expiresAt: Date.now() - 1 }
          ),
        })),
      });
      t.deepEqual(await s.check(s.b, s.connect), denied);
      t.is((await s.get(row.id, s.a)).status, 'ok');
    }
  );

  ava.serial(
    'record scopes X03 explicit containment follows the whole subtree, ordinary links give no access',
    async t => {
      const s = await setup(t, true);
      const home = await s.write({ zone: 'north', code: 'a', rank: 1 });
      const away = await s.write({ zone: 'west', code: 'b', rank: 2 });
      const child = await s.write({ up: home.id, code: 'c', rank: 1 });
      const last = await s.write({
        up: child.id,
        code: 'd',
        rank: 1,
        private: 'hidden',
      });
      const link = await s.write({
        zone: 'north',
        code: 'link',
        rank: 3,
        link: last.id,
      });
      t.is((await s.page()).total, 4);
      t.is((await s.get(last.id)).status, 'ok');
      // No implicit root, competing scope, missing parent or self-granted move.
      for (const values of [
        {},
        { up: randomUUID() },
        { zone: 'north', up: home.id },
      ])
        t.not(
          (
            await s.run(
              s.a,
              s.save(randomUUID(), { code: 'bad', rank: 1, ...values })
            )
          ).status,
          'ok'
        );
      const move = (parent: string, client = s.a, version = child.version) =>
        s.run(client, s.save(child.id, { up: parent }, version));
      t.deepEqual(await move(away.id, s.b), denied);
      t.not((await move(last.id)).status, 'ok');
      t.is((await s.page()).total, 4);
      const changed = await move(away.id);
      if (changed.status !== 'ok')
        throw new Error('Authorized move failed ' + JSON.stringify(changed));
      for (const id of [child.id, last.id]) {
        t.deepEqual(await s.get(id), denied);
        t.deepEqual(await s.changes(s.b, { id }), denied);
      }
      const after = await s.get(link.id);
      if (after.status !== 'ok') throw new Error('Independent root hidden');
      t.false('link' in after.record.values);
      t.is((await s.page()).total, 2);
      t.not((await move(home.id)).status, 'ok');
      t.deepEqual(await s.get(last.id), denied);
      t.is((await move(home.id, s.a, changed.record.version)).status, 'ok');
      const restored = await s.get(last.id);
      if (restored.status !== 'ok') throw new Error('Restored subtree hidden');
      t.false('private' in restored.record.values);
      t.is((await s.page()).total, 4);
    }
  );

  ava.serial(
    'record scopes X03 a narrower ancestor restriction applies to both the child and derived values',
    async t => {
      const s = await setup(t, true);
      const parent = await s.write({ code: 'p', zone: 'north', rank: 1 });
      const child = await s.write({
        code: 'child',
        up: parent.id,
        rank: 2,
        estimate: 11,
      });
      await s.grant(s.enrollment.policyVersion, {
        ...s.policy,
        restrictions: [
          {
            type: 'entry',
            record: parent.id,
            field: 'estimate',
            roles: ['owner'],
          },
        ],
      });
      const view = await s.get(child.id);
      if (view.status !== 'ok') throw new Error('Expected projected child');
      t.false('estimate' in view.record.values);
      t.is((await s.page()).total, 0);
      t.deepEqual(
        await s.run(s.b, s.save(child.id, { estimate: 12 }, child.version)),
        denied
      );
    }
  );
}
