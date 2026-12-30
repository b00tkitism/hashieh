import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { filePartSize, fileTask } from '@affine/realtime/record-files';
import { recordQuotaReport } from '@affine/realtime/record-quota';
import ava, { type ExecutionContext } from 'ava';
import Sinon from 'sinon';

import { expireRecordHistory } from '../../core/extensions/record-events';
import { collectRecordObjects } from '../../core/extensions/record-file-objects';
import { ceiling } from '../../core/extensions/record-quota';
import { StorageRuntimeProvider } from '../../core/storage-runtime';
import type { recordFixture } from './gateway.spec';

const test = ava.serial;
const mime = 'application/octet-stream';
const field = 'asset';
const limit = { status: 'error', code: 'limit' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const unavailable = { status: 'error', code: 'unavailable' } as const;
const invalid = { status: 'error', code: 'invalid' } as const;
const max = 100 * 1024 ** 3;
const largest = 250 * 1024 ** 2;
const sha = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const buffer = Buffer.alloc(filePartSize, 42);
const tail = Buffer.from('پایان');
function offer(id: string) {
  return {
    action: 'begin',
    id,
    field,
    mime,
    size: buffer.length + tail.length,
    hashes: [sha(buffer), sha(tail)],
  };
}

function privateStore(t: ExecutionContext, workspaceFileBytes = max) {
  const sandbox = Sinon.createSandbox();
  t.teardown(() => sandbox.restore());
  sandbox.replace(ceiling, 'fileSize', largest);
  sandbox.replace(ceiling, 'files', 4096);
  sandbox.replace(ceiling, 'fileBytes', max);
  sandbox.replace(ceiling, 'workspaceFileBytes', workspaceFileBytes);
  const items = new Map<string, Buffer>();
  const faults = { write: false, read: false, remove: false };
  const store = StorageRuntimeProvider.prototype;
  const put = sandbox
    .stub(store, 'putObject')
    .callsFake(async (scope, key, body, meta) => {
      t.is(scope, 'blob');
      t.is(meta?.contentLength, body.length);
      items.set(key, body);
      if (faults.write) throw new Error('Private provider error after put');
      return {
        contentLength: body.length,
        contentType: mime,
        lastModified: new Date(),
      };
    });
  const get = sandbox.stub(store, 'getObject').callsFake(async (scope, key) => {
    t.is(scope, 'blob');
    const value = items.get(key);
    return value
      ? {
          body: Readable.from(faults.read ? Buffer.alloc(value.length) : value),
        }
      : {};
  });
  const remove = sandbox
    .stub(store, 'deleteObject')
    .callsFake(async (scope, key) => {
      t.is(scope, 'blob');
      if (faults.remove) throw new Error('Private provider unavailable');
      items.delete(key);
    });
  return { store, items, faults, put, get, remove };
}

export function registerObjectCases(fixture: typeof recordFixture) {
  test('record objects keep the socket bound and cannot be reserved on the standard plan', async t => {
    const s = await fixture(t, true);
    const id = randomUUID();
    const begin = offer(id);
    t.true(fileTask.safeParse(begin).success);
    t.false(fileTask.safeParse({ ...begin, size: largest + 1 }).success);
    t.false(
      fileTask.safeParse({
        ...begin,
        hashes: Array.from({ length: 33 }, () => begin.hashes[0]),
      }).success
    );
    t.false(fileTask.safeParse({ ...begin, url: 'private' }).success);
    t.false(
      fileTask.safeParse({
        action: 'part',
        id,
        field,
        file: randomUUID(),
        index: 32,
        bytes: 'YQ==',
      }).success
    );
    await s.enroll(null, {
      policy: { ...s.policy, limits: { fileSize: 2 * 1024 ** 2 } },
    });
    await s.run(s.a, s.prepare);
    t.deepEqual(await s.file(s.a, begin), limit);
  });
  test('record objects bind the reservation, verify stored bytes and resume only the missing suffix', async t => {
    const { put, items, faults } = privateStore(t);
    const s = await fixture(t, true);
    const id = randomUUID();
    const begin = offer(id);
    const grant = await s.enroll(null, {
      policy: { ...s.policy, limits: { fileBytes: begin.size, files: 1 } },
    });
    await s.run(s.a, s.prepare);
    const oversized = Buffer.alloc(filePartSize + 1).toString('base64');
    t.deepEqual(
      await s.file(s.a, { id, field, mime, action: 'stage', bytes: oversized }),
      limit
    );
    const reservation = await s.file(s.a, begin);
    if (reservation.status !== 'upload')
      throw new Error('Expected private staging');
    const { file } = reservation;
    const request = { id, field, file };
    const next = (next: number) => ({ status: 'upload', file, next });
    const finish = { ...request, action: 'finish' };
    const cancel = { ...request, action: 'cancel' };
    const first = {
      ...request,
      action: 'part',
      index: 0,
      bytes: buffer.toString('base64'),
    };
    const last = {
      ...request,
      action: 'part',
      index: 1,
      bytes: tail.toString('base64'),
    };
    t.deepEqual(await s.file(s.a, { ...first, bytes: oversized }), invalid);
    t.false(put.called);
    t.deepEqual(await s.file(s.other, begin), next(0));
    t.deepEqual(await s.file(s.a, { ...begin, id: randomUUID() }), limit);
    t.deepEqual(
      await s.file(s.a, { ...begin, hashes: [sha(tail), sha(tail)] }),
      limit
    );
    t.deepEqual(
      await s.file(s.a, { ...begin, hashes: [sha(buffer)] }),
      invalid
    );
    t.deepEqual(await s.file(s.a, last), stale);
    t.deepEqual(await s.file(s.b, cancel), stale);
    t.deepEqual(await s.file(s.b, finish), stale);
    t.deepEqual(await s.file(s.a, { ...finish, id: randomUUID() }), stale);
    t.deepEqual(await s.file(s.a, { ...finish, field: 'hidden' }), stale);
    t.deepEqual(await s.file(s.a, { ...first, bytes: last.bytes }), invalid);
    t.true(put.notCalled);
    faults.write = true;
    t.deepEqual(await s.file(s.a, first), unavailable);
    t.deepEqual(await s.file(s.other, begin), next(0));
    faults.write = false;
    t.deepEqual(await s.file(s.other, first), next(1));
    t.deepEqual(await s.file(s.a, first), next(1));
    t.is(put.callCount, 2);
    t.is(items.size, 1);
    t.deepEqual(
      [...items.keys()],
      [`${s.workspaceId}/.record-files/${file}/0`]
    );
    t.deepEqual(await s.file(s.other, begin), next(1));
    const save = s.save(id, { code: 'sample', asset: file });
    t.is((await s.run(s.a, save)).status, 'error');
    t.deepEqual(await s.file(s.a, finish), stale);
    t.deepEqual(await s.file(s.other, last), next(2));
    items.delete(`${s.workspaceId}/.record-files/${file}/1`);
    t.deepEqual(await s.file(s.a, finish), unavailable);
    t.deepEqual(await s.file(s.a, begin), next(1));
    t.deepEqual(await s.file(s.other, last), next(2));
    const staged = { status: 'staged', file };
    t.deepEqual(await s.file(s.other, finish), staged);
    t.deepEqual(await s.file(s.a, finish), staged);
    t.deepEqual(await s.file(s.a, cancel), stale);
    t.deepEqual(await s.file(s.a, last), stale);
    const read = { ...request, action: 'read' };
    t.deepEqual(await s.file(s.b, read), stale);
    t.is((await s.run(s.a, save)).status, 'ok');
    const [stored] = await s.db.$queryRaw<{ sha: string; content: null }[]>`
     SELECT object_sha256 AS sha,content FROM extension_record_files WHERE file_id=${file}::uuid`;
    t.deepEqual(stored, {
      sha: sha(Buffer.concat([buffer, tail])),
      content: null,
    });
    const manifest = {
      status: 'manifest',
      file,
      size: begin.size,
      mime,
      hashes: begin.hashes,
    };
    t.deepEqual(await s.file(s.b, read), manifest);
    t.deepEqual(await s.file(s.b, { ...read, part: 2 }), invalid);
    t.like(await s.file(s.b, { ...read, action: 'export', part: 1 }), {
      code: 'permission_denied',
    });
    faults.read = true;
    t.deepEqual(await s.file(s.b, { ...read, part: 1 }), unavailable);
    faults.read = false;
    await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { fileSize: 1, fileBytes: 0, files: 0 } },
    });
    t.deepEqual(await s.file(s.b, { ...read, part: 1 }), {
      status: 'file',
      file,
      mime,
      bytes: last.bytes,
    });
    t.deepEqual(await s.file(s.a, begin), limit);
  });
  test('record objects charge aborted bytes through cleanup and survive a provider outage', async t => {
    const { store, items, faults, remove } = privateStore(t, 4);
    const s = await fixture(t, true);
    await s.enroll(null);
    await s.run(s.a, s.prepare);
    const target = { field, id: randomUUID() };
    const stage = { ...target, action: 'stage', mime, bytes: 'Zm9v' };
    const other = { ...stage, id: randomUUID() };
    const pending = await s.file(s.a, stage);
    if (pending.status !== 'upload')
      throw new Error('Expected private staging');
    const { file } = pending;
    const part = {
      ...target,
      file,
      action: 'part',
      index: 0,
      bytes: stage.bytes,
    };
    const cancel = { ...target, file, action: 'cancel' };
    t.like(await s.file(s.a, part), { next: 1 });
    t.deepEqual(await s.file(s.a, other), limit);
    const clean = () => collectRecordObjects(s.db, store);
    const retry = () =>
      s.db
        .$executeRaw`UPDATE extension_record_file_gc SET available_at=now() WHERE workspace_id=${s.workspaceId}`;
    await t.throwsAsync(
      s.db.$transaction(async tx => {
        await tx.$executeRaw`DELETE FROM extension_record_files WHERE file_id=${file}::uuid`;
        throw new Error('Undo test delete');
      })
    );
    t.is(await clean(), 0);
    t.is(items.size, 1);
    t.deepEqual(await s.file(s.a, cancel), { status: 'cancelled', file });
    t.deepEqual(await s.file(s.a, part), stale);
    t.deepEqual(await s.file(s.a, other), limit);
    t.is(await retry(), 1);
    faults.remove = true;
    t.is(await clean(), 0);
    t.true(remove.calledOnce);
    t.is(await clean(), 0);
    t.true(remove.calledOnce);
    t.deepEqual(await s.file(s.a, other), limit);
    t.is(await retry(), 1);
    faults.remove = false;
    const runs = await Promise.all([clean(), clean()]);
    t.is(runs[0] + runs[1], 1);
    t.is(items.size, 0);
    t.true(remove.calledTwice);
    const replacement = await s.file(s.a, other);
    t.is(replacement.status, 'upload');
    await s.db
      .$executeRaw`UPDATE extension_record_files SET expires_at=now()-interval '1 minute'
     WHERE workspace_id=${s.workspaceId}`;
    await expireRecordHistory(s.db);
    t.is(await retry(), 1);
    t.is(await clean(), 1);
  });
  test('record objects clear one expiry batch of small files within the same part budget as eight maximum files', async t => {
    const { store, remove, faults } = privateStore(t);
    const { db, workspaceId } = await fixture(t, true);
    const enqueue = (n: number, bytes: number) =>
      db.$executeRaw`INSERT INTO extension_record_file_gc (workspace_id, file_id, bytes)
        SELECT ${workspaceId}, gen_random_uuid(), ${bytes}::int FROM generate_series(1, ${n}::int)`;
    const clean = () => collectRecordObjects(db, store);

    await enqueue(64, 1);
    t.is(await clean(), 64);
    t.is(remove.callCount, 64);

    remove.resetHistory();
    await enqueue(9, largest);
    t.is(await clean(), 8);
    t.is(remove.callCount, 256);
    t.is(await clean(), 1);
    t.is(remove.callCount, 288);

    remove.resetHistory();
    await enqueue(20, 1);
    faults.remove = true;
    t.is(await clean(), 0);
    t.is(remove.callCount, 8);
    faults.remove = false;
    t.is(await clean(), 12);
    t.is(
      await db.$executeRaw`UPDATE extension_record_file_gc SET available_at=now()
        WHERE workspace_id=${workspaceId}`,
      8
    );
    t.is(await clean(), 8);
  });
  test('record objects refuse old grants and enforce 100 GiB across a workspace at admission', async t => {
    privateStore(t);
    const s = await fixture(t, true);
    const grant = await s.enroll(null);
    await s.run(s.a, s.prepare);
    const begin = offer(randomUUID());
    const first = await s.file(s.a, begin);
    if (first.status !== 'upload') throw new Error('Expected an upload');
    const next = await s.enroll(grant.policyVersion, {
      policy: { ...s.policy, limits: { files: 4096 } },
    });
    t.not(next.policyVersion, grant.policyVersion);
    t.deepEqual(
      await s.file(s.a, {
        action: 'finish',
        field,
        id: begin.id,
        file: first.file,
      }),
      stale
    );
    t.deepEqual(
      await s.file(s.a, {
        action: 'cancel',
        field,
        id: begin.id,
        file: first.file,
      }),
      stale
    );
    t.deepEqual(
      await s.file(s.a, {
        action: 'part',
        field,
        id: begin.id,
        file: first.file,
        index: 0,
        bytes: 'Zm9v',
      }),
      stale
    );
    // Reserve logical space in metadata. No file body is allocated.
    await s.db.$executeRaw`INSERT INTO extension_record_files
     (workspace_id,extension_id,type_id,file_id,record_id,field_id,actor_id,enrollment_id,
      policy_revision,permission_generation,expires_at,mime,object_size,part_hashes,uploaded_parts,object_sha256)
     SELECT workspace_id,extension_id,type_id,gen_random_uuid(),gen_random_uuid(),field_id,actor_id,
       enrollment_id,policy_revision,permission_generation,expires_at,mime,amount,
       array_fill(repeat('0',64),ARRAY[((amount+8388607)/8388608)::int]),((amount+8388607)/8388608)::int,repeat('0',64)
     FROM extension_record_files CROSS JOIN (
       SELECT CASE WHEN n<=409 THEN 262144000 ELSE ${max}::bigint-409*262144000::bigint-${begin.size}-1 END AS amount
       FROM generate_series(1,410) n
     ) occupied WHERE file_id=${first.file}::uuid`;
    const usage = async () => {
      const result = await s.query(s.a, { capacity: true }, 'quotas');
      if (result.status !== 'quotas') throw new Error('No quota report');
      return recordQuotaReport.parse(result.report).usage?.fileBytes;
    };
    t.is(await usage(), max - 1);
    const stage = (client: typeof s.a) =>
      s.file(client, {
        action: 'stage',
        mime,
        id: randomUUID(),
        field,
        bytes: 'YQ==',
      });
    const race = await Promise.all([stage(s.a), stage(s.other)]);
    t.is(race.filter(r => r.status === 'upload').length, 1);
    t.is(
      race.filter(r => r.status === 'error' && r.code === 'limit').length,
      1
    );
    t.is(await usage(), max);
  });
}
