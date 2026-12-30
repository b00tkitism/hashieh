import { createHash, randomBytes } from 'node:crypto';

import type { SubmissionEndpoint } from '@affine/realtime/record-submissions';
import ava from 'ava';

import { purgeExpiredSubmissions } from '../../core/extensions/record-submission-retention';
import type { submissionFixture } from './gateway.spec';

type Fixture = Awaited<ReturnType<typeof submissionFixture>>;
const test = ava.serial;
function pair() {
  const credential = randomBytes(32).toString('hex');
  return {
    credential,
    verifier: createHash('sha256').update(credential, 'ascii').digest('hex'),
  };
}
function target({ endpoint, version }: SubmissionEndpoint) {
  return { endpoint, version };
}
async function create(s: Fixture, options: object = {}) {
  const key = pair();
  const change = {
    ...s.enable({ persistent: true, ...options }),
    verifier: key.verifier,
  };
  const result = await s.send(s.a, s.apply(change), await s.review(change));
  if (result.status !== 'enabled' || !result.item.persistent)
    throw new Error('No active endpoint');
  return { item: result.item, key };
}

async function change(s: Fixture, request: object) {
  const result = await s.send(s.a, s.apply(request), await s.review(request));
  if (result.status !== 'updated') throw new Error('Missing update');
  return result.item;
}

export function registerPersistentSubmissions(
  fixture: typeof submissionFixture
) {
  for (const field of ['private', 'code']) {
    test(`record submissions X22 apply ${field} permissions to the selected scope on approval, renewal and intake`, async t => {
      const owner = { role: 'owner', native: 'admin' };
      const author = { role: 'author', native: 'admin' };
      const s = await fixture(t, false, ({ schema, policy }) => {
        Object.assign(schema, {
          fields: [
            ...schema.fields,
            { key: 'zone', kind: 'text', required: true },
          ],
          scope: { field: 'zone' },
        });
        policy.roles.find(r => r.key === 'author')?.actions.push('automate');
        Object.assign(policy, {
          bindings: [owner, author],
          scopes: [
            { key: 'north', bindings: [author] },
            { key: 'south', bindings: [owner] },
          ],
          restrictions: [{ type: 'entry', field, roles: ['owner'] }],
        });
      });
      const key = pair();
      const request = (zone: string) => ({
        ...s.enable({
          persistent: true,
          fixed: { private: 'controlled', zone },
        }),
        verifier: key.verifier,
      });
      const denied = request('north');
      const allowed = request('south');
      const invalid = { status: 'error', code: 'invalid' };
      t.deepEqual(await s.send(s.a, s.plan(denied)), invalid);
      const review = await s.review(allowed);
      t.deepEqual(await s.send(s.a, s.apply(denied), review), invalid);
      const enabled = await s.send(s.a, s.apply(allowed), review);
      if (enabled.status !== 'enabled')
        throw new Error('No approved south destination');
      const { item } = enabled;
      const submit = () => ({
        ...s.delivery(item.endpoint),
        credential: key.credential,
      });
      await s.post(submit(), true);
      // The account still has both roles, but its privileges at the approved
      // destination have changed. A new review must not rebind the old grant.
      await s.enroll(s.initial.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [
            { key: 'north', bindings: [owner] },
            { key: 'south', bindings: [author] },
          ],
        },
      });
      await s.post(submit());
      const renew = {
        action: 'renew',
        ...target(item),
        draft: allowed.draft,
        verifier: pair().verifier,
      };
      t.deepEqual(await s.send(s.a, s.plan(renew)), {
        status: 'error',
        code: 'permission_denied',
      });
    });
  }

  test('record submissions X22 keep the public address across renewal, rotate credentials, stop retries while suspended and preserve the audit', async t => {
    const s = await fixture(t);
    const { item, key } = await create(s);
    const { endpoint } = item;
    const delivery = s.delivery(endpoint);
    await s.post(delivery);
    await s.post({ ...delivery, credential: pair().credential });
    await s.post({ ...delivery, credential: key.credential }, true);
    const next = pair(),
      last = pair();
    const renew = {
      action: 'renew',
      ...target(item),
      draft: s.enable({ persistent: true, limit: 8 }).draft,
      verifier: next.verifier,
    };
    t.is((await s.send(s.b, s.plan(renew))).status, 'error');
    const renewed = await change(s, renew);
    t.is(renewed.endpoint, endpoint);
    t.not(renewed.version, item.version);
    t.is(renewed.accepted, 0);
    t.is(renewed.limit, 8);
    await s.post({ ...delivery, credential: key.credential });
    await s.post({ ...delivery, credential: next.credential }, true);
    const rotate = {
      action: 'rotate',
      ...target(renewed),
      verifier: last.verifier,
    };
    const review = await s.review(rotate);
    const swapped = await s.send(
      s.a,
      s.apply({ ...rotate, verifier: pair().verifier }),
      review
    );
    t.is(swapped.status, 'error');
    const rotated = await change(s, rotate);
    t.is(rotated.accepted, 0);
    t.is(rotated.endpoint, endpoint);
    await s.post({ ...delivery, credential: next.credential });
    await s.post(
      { ...s.delivery(endpoint), credential: last.credential },
      true
    );
    const suspended = await change(s, {
      action: 'suspend',
      ...target(rotated),
    });
    t.false(suspended.active);
    t.true(suspended.suspended === true);
    await s.post({ ...delivery, credential: last.credential });
    await s.post({ ...s.delivery(endpoint), credential: last.credential });
    t.is((await s.query(s.a)).status, 'page');
    const [stats] = await s.db.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM extension_records WHERE workspace_id=${s.workspaceId}`;
    t.is(stats.count, 2);
    const revoke = { action: 'revoke', ...target(suspended) };
    t.is(
      (await s.send(s.a, s.apply(revoke), await s.review(revoke))).status,
      'revoked'
    );
    await s.post({ ...s.delivery(endpoint), credential: last.credential });
    const trail = await s.send(s.a, { action: 'submission-audit' });
    if (trail.status !== 'audit') throw new Error('No management trail');
    t.deepEqual(
      trail.items.map(x => [x.action, x.accepted]),
      [
        ['revoke', 1],
        ['suspend', 1],
        ['rotate', 0],
        ['renew', 1],
        ['enable', 0],
      ]
    );
    t.true(trail.items.every(x => x.endpoint === endpoint && x.byYou));
    t.is((await s.send(s.b, { action: 'submission-audit' })).status, 'error');
    const publicText = JSON.stringify([trail, rotated, suspended, renewed]);
    for (const k of [key, next, last]) {
      t.false(publicText.includes(k.credential));
      t.false(publicText.includes(k.verifier));
    }
  });

  test('record submissions X22 deny revoked owners and incompatible settings, and rebind only through the current policy', async t => {
    const s = await fixture(t);
    const { item, key } = await create(s);
    const credentials = pair();
    const renew = {
      action: 'renew',
      ...target(item),
      draft: s.enable({ persistent: true }).draft,
      verifier: credentials.verifier,
    };
    const request = async (patch: object) =>
      s.send(s.a, s.plan({ ...renew, draft: { ...renew.draft, ...patch } }));
    for (const patch of [
      { fields: ['phase'] },
      { fixed: { private: 'different' } },
      { audience: 'signed-in' },
    ])
      t.is((await request(patch)).status, 'error');
    const revokePolicy = await s.enroll(s.initial.policyVersion, {
      policy: {
        ...s.policy,
        roles: s.policy.roles.map(r => ({
          ...r,
          actions: r.actions.filter(a => a !== 'automate'),
        })),
      },
    });
    const delivery = s.delivery(item.endpoint);
    await s.post({ ...delivery, credential: key.credential });
    t.is((await request({})).status, 'error');
    await s.enroll(revokePolicy.policyVersion, { policy: s.policy });
    await s.post({ ...delivery, credential: key.credential });
    const approved = await change(s, renew);
    t.is(approved.endpoint, item.endpoint);
    await s.post({ ...delivery, credential: key.credential });
    await s.post({ ...delivery, credential: credentials.credential }, true);
    const [row] = await s.db.$queryRaw<{ data: string }[]>`
      SELECT row_to_json(e)::text AS data FROM extension_submission_endpoints e
      WHERE endpoint_id=${item.endpoint}::uuid`;
    t.false(row.data.includes(credentials.credential));
    t.false(row.data.includes(key.credential));
    const newGrant = {
      ...renew,
      ...target(approved),
      verifier: pair().verifier,
    };
    await s.db
      .$executeRaw`UPDATE extension_submission_endpoints SET schema_digest=${'0'.repeat(64)}
      WHERE endpoint_id=${item.endpoint}::uuid`;
    t.deepEqual(await s.send(s.a, s.plan(newGrant)), {
      status: 'error',
      code: 'version',
    });
    await s.post({
      ...s.delivery(item.endpoint),
      credential: credentials.credential,
    });
  });

  test('record submissions X22 a stale rotation cannot undo suspension or reset rate and duplicate protection', async t => {
    const s = await fixture(t);
    const { item, key } = await create(s, { limit: 1000 });
    const { endpoint } = item;
    const targetRotation = {
      ...target(item),
      action: 'rotate',
      verifier: pair().verifier,
    };
    const review = await s.review(targetRotation);
    const pause = await change(s, { action: 'suspend', ...target(item) });
    t.deepEqual(await s.send(s.a, s.apply(targetRotation), review), {
      status: 'error',
      code: 'stale',
    });
    await s.post({ ...s.delivery(endpoint), credential: key.credential });
    await s.db
      .$executeRaw`INSERT INTO extension_submission_receipts(endpoint_id,delivery_id,payload_digest)
      SELECT ${endpoint}::uuid,gen_random_uuid(),repeat('0',64) FROM generate_series(1,999)`;
    const credentials = pair();
    const renewed = await change(s, {
      ...target(pause),
      action: 'renew',
      draft: s.enable({ persistent: true }).draft,
      verifier: credentials.verifier,
    });
    const delivery = {
      ...s.delivery(endpoint),
      credential: credentials.credential,
    };
    await s.post(delivery, true);
    await s.post(delivery, true);
    await s.post({
      ...s.delivery(endpoint),
      credential: credentials.credential,
    });
    const other = pair();
    await change(s, {
      ...target(renewed),
      action: 'renew',
      draft: s.enable({ persistent: true }).draft,
      verifier: other.verifier,
    });
    await s.post({ ...s.delivery(endpoint), credential: other.credential });
    await s.db
      .$executeRaw`UPDATE extension_submission_receipts SET accepted_at=clock_timestamp()-interval '25 hours'
      WHERE endpoint_id=${endpoint}::uuid`;
    await s.post({ ...delivery, credential: other.credential }, true);
    await s.post(
      { ...s.delivery(endpoint), credential: other.credential },
      true
    );
    const [stats] = await s.db.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM extension_records WHERE workspace_id=${s.workspaceId}`;
    t.is(stats.count, 2);
    await s.db
      .$executeRaw`UPDATE extension_submission_audit SET occurred_at=clock_timestamp()-interval '91 days'
      WHERE endpoint_id=${endpoint}::uuid`;
    await purgeExpiredSubmissions(s.db);
    t.deepEqual(await s.send(s.a, { action: 'submission-audit' }), {
      status: 'audit',
      items: [],
    });
  });

  test('record submissions X22 expiry stops writes before cleanup and permits a reviewed renewal during the grace period', async t => {
    const s = await fixture(t);
    const { item, key } = await create(s);
    const { endpoint } = item;
    const prior = Date.now() - 120_000;
    await s.db
      .$executeRaw`UPDATE extension_submission_endpoints SET created_at=now()-interval '1 day',
      expires_at=${new Date(prior)},config=jsonb_set(config,'{expiresAt}',to_jsonb(${BigInt(prior)}::bigint))
      WHERE endpoint_id=${endpoint}::uuid`;
    await s.post({ ...s.delivery(endpoint), credential: key.credential });
    await purgeExpiredSubmissions(s.db);
    const listed = await s.send(s.a, { action: 'submission-list' });
    if (listed.status !== 'list') throw new Error('Missing list');
    t.is(listed.items.length, 1);
    t.false(listed.items[0].active);
    const next = pair();
    const renewed = await change(s, {
      action: 'renew',
      ...target(item),
      draft: s.enable({ persistent: true }).draft,
      verifier: next.verifier,
    });
    t.is(renewed.endpoint, endpoint);
    await s.post({ ...s.delivery(endpoint), credential: key.credential });
    await s.post(
      { ...s.delivery(endpoint), credential: next.credential },
      true
    );
    await s.db.$executeRaw`UPDATE extension_submission_endpoints
      SET created_at=now()-interval '33 days',expires_at=now()-interval '31 days'
      WHERE endpoint_id=${endpoint}::uuid`;
    await purgeExpiredSubmissions(s.db);
    t.deepEqual(await s.send(s.a, { action: 'submission-list' }), {
      status: 'list',
      items: [],
    });
    t.deepEqual(
      await s.db
        .$queryRaw`SELECT 1 FROM extension_submission_receipts WHERE endpoint_id=${endpoint}::uuid`,
      []
    );
  });
}
