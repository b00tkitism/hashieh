import { randomUUID } from 'node:crypto';

import {
  type Edge,
  type EdgeApply,
  type EdgeRequest,
  type Endpoint,
  planEdges,
} from '@affine/realtime/record-edges';
import {
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import test from 'ava';

import type { BackendRuntimeProvider } from '../../backend-runtime';
import type { DocReader } from '../../doc/reader';
import type { PermissionAccess } from '../../permission';
import type { ExtensionAuthority, Transaction } from '../authority';
import { forbidden, type RecordRights, stale } from '../permissions';
import { cleanRecordEdges } from '../record-edge-cleanup';
import { visibleEdgeDocuments } from '../record-edge-documents';

const schema: RecordType = {
  type: 'entry',
  version: 1,
  fields: [{ key: 'name', kind: 'text' }],
  relationships: [
    {
      key: 'owns',
      from: 'record',
      fromType: 'entry',
      to: 'record',
      toType: 'entry',
      cardinality: 'one-to-many',
    },
    { key: 'cites', from: 'note', to: 'block', cardinality: 'many-to-many' },
  ],
};
const record = (id: string): Endpoint => ({
  kind: 'record',
  type: 'entry',
  id,
});
const note = (docId: string): Endpoint => ({ kind: 'note', docId });
const block = (docId: string): Endpoint => ({
  kind: 'block',
  docId,
  blockId: 'block',
});
const actor = { workspaceId: 'room', accountId: 'alice' };
test('relationship declarations preserve direction, enforce endpoint types and refuse duplicate keys', t => {
  t.true(recordType.safeParse(schema).success);
  const [first, second] = schema.relationships ?? [];
  for (const relationships of [
    [first, first],
    [{ ...first, toType: undefined }],
    [{ ...second, toType: 'entry' }],
    [{ ...second, fromType: 'entry' }],
    [{ ...first, cardinality: 'many' }],
  ])
    t.false(recordType.safeParse({ ...schema, relationships }).success);
  t.false(sameDefinition(schema, { ...schema, relationships: [second] }));
  const a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  const link = (from: Endpoint, to: Endpoint, key = 'owns') => ({
    operation: 'link' as const,
    value: { key, from, to },
  });
  const rules = schema.relationships ?? [];
  const run = (...items: ReturnType<typeof link>[]) =>
    planEdges('room', rules, [], items, randomUUID);
  const allowed = link(record(a), record(b));
  t.is(run(allowed, link(record(a), record(c))).status, 'applied');
  t.deepEqual(run(allowed, link(record(c), record(b))), {
    status: 'error',
    code: 'conflict',
  });
  for (const item of [
    link(record(a), record(a)),
    link(record(a), note(b)),
    link(note('room'), block('target'), 'cites'),
    link(block('target'), note('source'), 'cites'),
  ])
    t.deepEqual(run(item), { status: 'error', code: 'invalid' });
  t.deepEqual(
    run(
      ...Array.from({ length: 17 }, (_, index) =>
        link(note('note' + index), block('target'), 'cites')
      )
    ),
    { status: 'error', code: 'limit' }
  );
});

test('native edge checks use logical catalog membership, physical grants, fresh copy permission and live block data', async t => {
  const checks: string[] = [];
  const runtime = {
    async executeDomainCommandV1({
      actorUserId,
      workspaceId,
      only,
    }: {
      actorUserId: string;
      workspaceId: string;
      only: string[];
    }) {
      t.is(actorUserId, actor.accountId);
      t.is(workspaceId, actor.workspaceId);
      return { ids: only.filter(id => id !== 'private'), hasMore: false };
    },
  } as unknown as BackendRuntimeProvider;
  const reader = {
    async getDocIdAliases() {
      return new Map([
        ['logical', 'physical'],
        ['bad', 'room'],
      ]);
    },
    async getDoc(_workspace: string, id: string) {
      checks.push('load:' + id);
      return null;
    },
  } as unknown as DocReader;
  const permissions = {
    user: () => ({
      workspace: () => ({
        async docs(docs: { id: string; docId: string }[], right: string) {
          for (const doc of docs) checks.push(right + ':' + doc.docId);
          return docs.filter(
            item =>
              item.id !== 'denied' &&
              (right !== 'Doc.Copy' || item.id !== 'no-copy')
          );
        },
      }),
    }),
  } as unknown as PermissionAccess;
  const visible = await visibleEdgeDocuments(
    permissions,
    reader,
    runtime,
    { identity: actor } as RecordRights,
    [
      note('private'),
      note('room'),
      note('logical'),
      block('gone'),
      note('denied'),
      note('bad'),
      note('no-copy'),
    ],
    true,
    true
  );
  t.deepEqual([...visible], [['logical', 'physical']]);
  t.true(
    checks.includes('Doc.Read:physical') && checks.includes('Doc.Copy:physical')
  );
  t.false(
    checks.includes('Doc.Read:room') ||
      checks.includes('Doc.Read:private') ||
      checks.includes('Doc.Copy:denied')
  );
  t.true(checks.includes('load:gone'));
});

function fixture() {
  const state = {
    admin: true,
    deleted: ['gone'],
    allowed: true,
    removed: 0,
    version: '1',
  };
  const rights = {
    schema,
    identity: actor,
    access: { generation: '1' },
    until: Date.now() + 60000,
    can: () => state.admin,
  } as unknown as RecordRights;
  const review = { decisionId: randomUUID(), connectionId: 'test' };
  let digest: string | undefined;
  const authority = {
    reserve(_c: string, _g: string, value: string) {
      digest = value;
      return review;
    },
    consume(_c: string, _g: string, value: string) {
      const same = digest === value;
      digest = undefined;
      return same ? Date.now() + 30000 : undefined;
    },
    checkDeadline() {},
  } as unknown as ExtensionAuthority;
  const tx = {
    async $queryRaw(parts: TemplateStringsArray) {
      const sql = parts.join('');
      if (
        !sql.includes("lifecycle_state='deleted'") ||
        !sql.includes('FOR SHARE')
      )
        throw new Error('Expected native deletion tombstones');
      return state.deleted.map(id => ({ id, revision: state.version }));
    },
    async $executeRaw() {
      state.removed++;
      return 1;
    },
  } as unknown as Transaction;
  const scope = {
    ...actor,
    extensionId: 'org.example.records',
    type: 'entry',
    version: 1,
    authority: {
      enrollmentId: randomUUID(),
      policyVersion: randomUUID(),
      leaseId: randomUUID(),
    },
    protocol: 1 as const,
    packageVersion: '1.0.0',
    packageDigest: 'sha256:' + '1'.repeat(64),
  };
  const stored: Edge[] = [
    { id: randomUUID(), key: 'cites', from: note('gone'), to: block('target') },
    {
      id: randomUUID(),
      key: 'cites',
      from: note('trash'),
      to: block('target'),
    },
  ];
  const run = (commit = false) => {
    const request: EdgeRequest | EdgeApply = commit
      ? { ...scope, task: { action: 'cleanup' }, review }
      : { ...scope, task: { action: 'planCleanup' } };
    return cleanRecordEdges(
      tx,
      rights,
      authority,
      request,
      'test',
      stored,
      async items =>
        new Map(
          items.flatMap(e =>
            e.kind !== 'record' && state.allowed
              ? [[e.docId, e.docId] as const]
              : []
          )
        )
    );
  };
  return { run, state, stored };
}
test('cleanup requires admin plus a permanent deletion and returns no hidden endpoint identifiers', async t => {
  const { run, state } = fixture();
  state.admin = false;
  t.deepEqual(await run(), forbidden);
  state.admin = true;
  state.allowed = false;
  t.deepEqual(await run(), { status: 'cleaned', count: 0 });
  state.allowed = true;
  const planned = await run();
  if (planned.status !== 'cleanupReview') throw new Error('No review');
  t.is(planned.count, 1);
  t.false(JSON.stringify(planned).includes('gone'));
  t.deepEqual(await run(true), { status: 'cleaned', count: 1 });
  t.is(state.removed, 1);
  t.deepEqual(await run(true), stale);
});
test('cleanup authorization is bound to the exact reviewed links and tombstone revisions', async t => {
  for (const change of ['more', 'revision', 'replaced', 'revoked']) {
    const { run, state, stored } = fixture();
    t.is((await run()).status, 'cleanupReview');
    if (change === 'more') state.deleted.push('trash');
    if (change === 'revision') state.version = '2';
    if (change === 'replaced') stored[0].id = randomUUID();
    if (change === 'revoked') state.allowed = false;
    t.deepEqual(await run(true), stale);
    t.is(state.removed, 0);
  }
});
