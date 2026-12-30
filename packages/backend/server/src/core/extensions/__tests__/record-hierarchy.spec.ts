import { randomUUID } from 'node:crypto';

import {
  hierarchyDepth,
  hierarchyEntry,
  type HierarchyNode,
} from '@affine/realtime/record-hierarchy';
import {
  type Enrollment,
  type RecordData,
  type RecordIdentity,
  type RecordType,
  recordType,
  sameDefinition,
} from '@affine/realtime/records';
import test from 'ava';

import type { Transaction } from '../authority';
import { forbidden, limit, RecordRights } from '../permissions';
import { inspectHierarchy } from '../record-hierarchy';

const schema: RecordType = {
  type: 'tree',
  version: 1,
  fields: [
    { key: 'up', kind: 'reference', targetType: 'tree' },
    { key: 'rank', kind: 'number', required: true },
  ],
  hierarchy: { parent: 'up', order: 'rank' },
};
test('hierarchy metadata identifies an optional self-reference and a required independent rank', t => {
  t.true(recordType.safeParse(schema).success);
  const ordinary = { ...schema, hierarchy: undefined };
  t.false(sameDefinition(schema, ordinary));
  const [parent, order] = schema.fields;
  for (const fields of [
    [{ ...parent, targetType: 'other' }, order],
    [{ ...parent, unique: true }, order],
    [{ ...parent, required: true }, order],
    [parent, { ...order, required: false }],
    [parent, { ...order, unique: true }],
    [parent, { ...order, kind: 'text' }],
    [order],
  ])
    t.false(recordType.safeParse({ ...schema, fields }).success);
});

const identity: RecordIdentity = {
  protocol: 1,
  accountId: 'member',
  extensionId: 'org.example.tree',
  workspaceId: 'room',
  packageDigest: 'sha256:' + '1'.repeat(64),
  packageVersion: '1.0.0',
};
function fixture() {
  const enrollment: Enrollment = {
    policyVersion: randomUUID(),
    enrollmentId: randomUUID(),
    packageVersion: identity.packageVersion,
    packageDigest: identity.packageDigest,
    approvedAt: 1,
    approvedBy: 'owner',
    definitions: [schema],
    policy: {
      enabled: true,
      roles: [{ key: 'members', actions: ['view', 'create', 'change'] }],
      bindings: [{ native: 'editor', role: 'members' }],
      restrictions: [],
    },
  };
  const chain = (length: number) => {
    const rows: HierarchyNode[] = [];
    for (let i = 0; i < length; i++)
      rows.push({
        id: randomUUID(),
        version: randomUUID(),
        order: i,
        parent: rows.at(-1)?.id ?? null,
      });
    return rows.reverse();
  };
  const state = { parents: chain(3), cut: false };
  const tx = {
    async $queryRaw(parts: TemplateStringsArray) {
      if (parts.join('').includes('RECURSIVE chain')) return state.parents;
      if (parts.join('').includes('RECURSIVE branch'))
        return state.cut ? [{ depth: hierarchyDepth }] : [];
      throw new Error('Unexpected query');
    },
  } as unknown as Transaction;
  const before: RecordData = {
    id: randomUUID(),
    type: 'tree',
    version: randomUUID(),
    schemaVersion: 1,
    values: { rank: 1 },
  };
  const inspect = () => {
    const rights = new RecordRights(
      identity,
      { role: 'editor', generation: 1n, guest: false },
      enrollment,
      schema
    );
    const candidate = {
      ...before,
      values: { rank: 1, up: state.parents[0].id },
    };
    return inspectHierarchy(tx, rights, candidate, before);
  };
  return { state, inspect, before, enrollment, chain };
}
test('the type guard rejects paths into the moving branch without disclosing inaccessible ancestor IDs', async t => {
  const { before, inspect, state, enrollment } = fixture();
  t.is(hierarchyEntry(schema, before).parent, null);
  t.is(await inspect(), undefined);
  before.id = state.parents[2].id;
  t.deepEqual(await inspect(), {
    status: 'invalid',
    issues: [{ field: 'up', code: 'cycle' }],
  });
  enrollment.policy.restrictions.push({
    type: 'tree',
    record: state.parents[1].id,
    roles: [],
  });
  t.deepEqual(await inspect(), forbidden);
});

test('depth checks include the moved subtree and its new ancestors', async t => {
  const { inspect, state, chain } = fixture();
  state.parents = chain(hierarchyDepth);
  t.is(await inspect(), undefined);
  state.cut = true;
  t.deepEqual(await inspect(), limit);
  state.cut = false;
  state.parents = chain(hierarchyDepth + 1);
  t.deepEqual(await inspect(), limit);
});
test('visibility exceptions fail before querying subtree height, even for an unrelated hidden row', async t => {
  const { inspect, state, enrollment } = fixture();
  enrollment.policy.restrictions.push({
    type: 'tree',
    record: randomUUID(),
    field: 'up',
    roles: [],
  });
  t.deepEqual(await inspect(), forbidden);
  state.cut = true;
  t.deepEqual(await inspect(), forbidden);
});
