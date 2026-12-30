import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  archiveFixture,
  capabilities,
  source,
} from './record-archives-fixture.mjs';

const grant = 'records.delete';
const setup = t =>
  archiveFixture(t, {
    granted: [...capabilities, grant],
    specs: [
      {
        ...source,
        fields: [
          ...source.fields,
          { key: 'parent', kind: 'reference', targetType: 'entry' },
        ],
      },
    ],
  });
const stale = { code: 'stale' },
  conflict = { code: 'conflict' },
  denied = { code: 'permission_denied' };

test('local record removal verifies the exact row, unlinks files and unique keys and retires the ID', async t => {
  const s = await setup(t);
  assert(s.ctx.env.supports('record-removal'));
  const asset = await s.stage();
  const { record } = await s.create({ asset });
  s.review.decide = () => false;
  assert.equal(await s.api.remove(s.ws, record), 'cancelled');
  assert.deepEqual(await s.api.get(s.ws, s.key), record);
  assert.equal(await (await s.read(asset)).text(), 'کتاب');
  assert.equal(s.review.log[0].kind, 'record-remove');
  assert.deepEqual(s.review.log[0].values, record.values);
  s.review.decide = () => true;
  assert.equal(await s.api.remove(s.ws, record), 'removed');
  await assert.rejects(s.api.get(s.ws, s.key), { code: 'not_found' });
  await assert.rejects(s.read(asset));
  await assert.rejects(s.stage(), stale);
  await assert.rejects(s.create({}), conflict);
  const fresh = await s.api.create(s.ws, {
    ...s.key,
    id: s.api.allocateId(),
    values: { name: 'First' },
  });
  assert.equal(fresh.status, 'ok');
  assert.equal((await s.api.query(s.ws, s.key.type)).total, 1);
});
test('a concurrent edit or new child invalidates consent and prevents removal', async t => {
  const { api, ws, create, key, review } = await setup(t);
  const { record } = await create({});
  review.decide = async () => {
    await api.update(ws, record, { name: 'Changed' });
    return true;
  };
  await assert.rejects(api.remove(ws, record), stale);
  const changed = await api.get(ws, key);
  assert.equal(changed.values.name, 'Changed');
  let child;
  review.decide = async () => {
    child = (
      await api.create(ws, {
        ...key,
        id: api.allocateId(),
        values: { name: 'child', parent: key.id },
      })
    ).record;
    return true;
  };
  await assert.rejects(api.remove(ws, changed), conflict);
  await assert.rejects(api.remove(ws, changed), conflict);
  assert.equal(review.log.length, 2);
  review.decide = () => true;
  assert.equal(await api.remove(ws, child), 'removed');
  assert.equal(await api.remove(ws, changed), 'removed');
});
test('record removal never survives a permission change, dismissal or workspace lock', async t => {
  const { api, ws, create, key, review, host, entry } = await setup(t);
  const { record } = await create({});
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(api.remove(ws, record, { signal: cancel.signal }), {
    name: 'AbortError',
  });
  host.binding.canWriteWorkspace = false;
  await assert.rejects(api.remove(ws, record), denied);
  host.binding.canWriteWorkspace = true;
  for (const name of [
    grant,
    'records.files.write',
    'records.write',
    'records.read',
  ]) {
    host.grants.set(entry, [name], false);
    await assert.rejects(api.remove(ws, record), denied);
    host.grants.set(entry, [name], true);
  }
  assert.equal(review.log.length, 0);
  const fresh = await api.get(ws, key);
  review.decide = () => {
    host.grants.set(entry, [grant], false);
    host.grants.set(entry, [grant], true);
    return true;
  };
  await assert.rejects(api.remove(ws, fresh));
  assert.deepEqual(await api.get(ws, key), fresh);
});
