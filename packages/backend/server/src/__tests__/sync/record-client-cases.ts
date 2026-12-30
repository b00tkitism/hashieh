import { randomUUID } from 'node:crypto';

import type { QueryReply } from '@affine/realtime/record-query';
import ava from 'ava';

import type { recordFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof recordFixture>>;
const denied = { status: 'error', code: 'permission_denied' } as const;

async function persist(
  s: Fixture,
  fields: string[],
  spec: object = {},
  client = s.a
) {
  const authority = await s.lease(client);
  const res: { data?: QueryReply } = await client
    .timeout(5000)
    .emitWithAck('realtime:request', {
      op: 'workspace.records.query',
      input: {
        ...s.scope,
        ...(client === s.b ? { accountId: s.member.user.id } : {}),
        type: s.schema.type,
        version: s.schema.version,
        authority,
        task: { action: 'cache', spec, persist: { fields } },
      },
      clientVersion: '0.27.5',
    });
  if (!res.data) throw new Error('Rejected record query');
  return res.data.result;
}

export function registerRecordClientCases(fixture: typeof recordFixture) {
  ava.serial(
    'Y07 persistence needs current workspace approval and may only query the chosen visible fields',
    async t => {
      const s = await fixture(t);
      const offline = {
        type: 'entry',
        fields: ['code', 'private'],
        seconds: 120,
      };
      const grant = await s.enroll(null, {
        policy: { ...s.policy, offline: [offline] },
      });
      t.is((await s.run(s.a, s.prepare)).status, 'ready');
      const id = randomUUID();
      t.is(
        (
          await s.run(
            s.a,
            s.save(id, {
              code: id,
              private: 'owner',
              estimate: 10,
            })
          )
        ).status,
        'ok'
      );
      t.deepEqual(await persist(s, ['code']), denied);
      const session = await s.query(s.a, {}, 'cache');
      if (session.status !== 'cached') throw new Error('Session page missing');
      t.is(session.persistent, undefined);

      const expiresAt = Date.now() + 60_000;
      const issued = await s.enroll(grant.policyVersion, {
        policy: {
          ...s.policy,
          offline: [{ ...offline, persistent: true }],
          bindings: s.policy.bindings.map(b =>
            b.native === 'editor' ? { ...b, expiresAt } : b
          ),
        },
      });
      t.deepEqual(await persist(s, ['estimate']), denied);
      t.deepEqual(
        await persist(s, ['code'], { sort: { by: 'private', dir: 'asc' } }),
        denied
      );
      const owner = await persist(s, ['code']);
      if (owner.status !== 'cached') throw new Error('Persistent page missing');
      t.true(owner.persistent);
      t.deepEqual(
        owner.items.map(row => row.values),
        [{ code: id }]
      );
      const reader = await persist(s, offline.fields, {}, s.b);
      if (reader.status !== 'cached') throw new Error('Reader page missing');
      t.true(reader.persistent);
      t.true(reader.validFor > 0 && reader.validFor <= 60_000);
      t.deepEqual(
        reader.items.map(row => row.values),
        [{ code: id }]
      );
      await s.enroll(issued.policyVersion, { policy: s.policy });
      t.deepEqual(await persist(s, ['code'], {}, s.b), denied);
    }
  );
}
