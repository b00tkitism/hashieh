import { createHash, randomUUID } from 'node:crypto';

import type {
  RealtimeRequestName,
  RealtimeRequestOutputOf,
} from '@affine/realtime';
import {
  createRetryKey,
  edgeChangeOf,
  type TransactionEdge,
} from '@affine/realtime/record-commit';
import { policyRequest, type RecordData } from '@affine/realtime/records';
import ava, { type ExecutionContext } from 'ava';

import type {
  checkpointFixture,
  jobFixture,
  recordFixture,
} from './gateway.spec';

type Client = Awaited<ReturnType<typeof recordFixture>>['a'];
type Send = <Op extends RealtimeRequestName>(
  client: Client,
  op: Op,
  input: unknown
) => Promise<{ data: RealtimeRequestOutputOf<Op> } | { error: unknown }>;
const denied = { status: 'error', code: 'permission_denied' } as const;
const stale = { status: 'error', code: 'stale' } as const;
const invalid = (field: string) =>
  ({ status: 'invalid', issues: [{ field, code: 'approval' }] }) as const;
const type = 'entry';
const target = (row: RecordData) => ({
  type,
  id: row.id,
  expected: row.version,
});
const link = (from: RecordData, to: RecordData): TransactionEdge => ({
  type,
  version: 1,
  key: 'owns',
  from: target(from),
  to: target(to),
  action: 'link',
});

export function registerExpandedCases(
  records: typeof recordFixture,
  send: Send,
  jobs: typeof jobFixture,
  checkpoints: typeof checkpointFixture
) {
  async function setup(t: ExecutionContext, required = false) {
    const s = await records(t, true, false, true, true);
    const { a, b } = s;
    Object.assign(s.schema, {
      fields: [
        ...s.schema.fields.map(f =>
          f.key === 'asset' ? { ...f, required } : f
        ),
        { key: 'zone', kind: 'text' },
        {
          key: 'related',
          kind: 'reference',
          targetType: required ? 'private' : type,
          required,
        },
      ],
      scope: { field: 'zone', inherit: true },
    });
    Object.assign(s.privateSchema, {
      read: 'viewer',
      write: 'editor',
      fields: [{ key: 'name', kind: 'text', required: true }],
    });
    const definitions = [s.schema, s.privateSchema];
    const { bindings } = s.policy;
    const roles = s.policy.roles.map(r =>
      r.key === 'author' ? { ...r, actions: ['view', 'approve'] } : r
    );
    const rule = {
      kind: 'approval',
      fields: ['zone', 'up', 'rank', 'related', 'asset'],
      relationships: ['owns'],
      required: 1,
      reviewers: ['author'],
    };
    const make = (guarded = true, revision: object = {}) => ({
      ...s.policy,
      roles,
      scopes: ['north', 'south', 'remote'].map(key => ({
        key,
        bindings,
        ...(guarded && key !== 'remote'
          ? { policies: [{ type, rules: [rule] }] }
          : {}),
      })),
      ...revision,
    });
    const enroll = (expected: string | null, policy = make()) =>
      s.enroll(expected, { policy, definitions });
    const start = await enroll(null, make(false));
    t.is((await s.run(a, s.prepare)).status, 'ready');
    t.is(
      (
        await s.run(
          a,
          { action: 'prepare', schema: s.privateSchema },
          { type: 'private' }
        )
      ).status,
      'ready'
    );
    const write = async (values: object) => {
      const result = await s.run(
        a,
        s.save(randomUUID(), { rank: 1, code: randomUUID(), ...values })
      );
      if (result.status !== 'ok')
        throw new Error('Failed to seed test record ' + JSON.stringify(result));
      return result.record;
    };
    const get = async (id: string) => {
      const result = await s.run(a, { action: 'get', id });
      if (result.status !== 'ok') throw new Error('Missing record');
      return result.record;
    };
    const bytes = Buffer.from('only the final commit can publish this');
    const stage = async (id: string) => {
      const result = await s.file(a, {
        action: 'stage',
        id,
        field: 'asset',
        mime: 'text/plain',
        bytes: bytes.toString('base64'),
      });
      if (result.status !== 'staged') throw new Error('File staging failed');
      return result.file;
    };
    const read = (id: string, file: string) =>
      s.file(b, { action: 'read', id, field: 'asset', file });
    const submit = (updates: object[], relationships?: object[]) => ({
      id: randomUUID(),
      kind: 'submit',
      draft: {
        reviewers: [s.member.user.id],
        required: 1,
        expiresAt: Date.now() + 300000,
        updates,
        ...(relationships ? { relationships } : {}),
      },
    });
    const call = async (client: Client, task: object, review?: object) => {
      const input = {
        ...s.scope,
        type,
        version: 1,
        accountId: client === a ? s.owner.user.id : s.member.user.id,
        authority: await s.lease(client),
        task,
        ...(review ? { review } : {}),
      };
      const response = await send(
        client,
        review
          ? 'workspace.records.approval.apply'
          : 'workspace.records.approval',
        input
      );
      if ('error' in response)
        throw new Error(
          'Rejected review transport ' + JSON.stringify(response.error)
        );
      return response.data.result;
    };
    const plan = (client: Client, change: object) =>
      call(client, { action: 'approval-plan', change });
    const preview = async (client: Client, change: object) => {
      const result = await plan(client, change);
      if (result.status !== 'review')
        throw new Error('Review failed ' + JSON.stringify(result));
      return result;
    };
    const apply = (
      client: Client,
      change: object,
      shown: Awaited<ReturnType<typeof preview>>
    ) =>
      call(
        client,
        {
          action: 'approval-apply',
          revision: shown.request.revision,
          change,
        },
        shown.review
      );
    const act = async (client: Client, change: object) => {
      const result = await apply(client, change, await preview(client, change));
      if (result.status !== 'saved')
        throw new Error('Apply failed ' + JSON.stringify(result));
      return result.request;
    };
    const vote = (
      { id, revision }: { id: string; revision: string },
      kind = 'approve'
    ) => ({ kind, id, revision });
    const edges = () =>
      s.db.$queryRaw<
        { id: string }[]
      >`SELECT edge_id AS id FROM extension_record_edges WHERE workspace_id=${s.workspaceId}`;
    return {
      ...s,
      rule,
      make,
      enroll,
      start,
      definitions,
      write,
      get,
      stage,
      read,
      bytes,
      submit,
      plan,
      preview,
      apply,
      act,
      vote,
      edges,
      call,
    };
  }

  ava.serial(
    'Y03 approved hierarchy, references, attachments and edges commit together exactly once',
    async t => {
      const s = await setup(t);
      const source = await s.write({ zone: 'north' }),
        root = await s.write({ zone: 'south' });
      const child = await s.write({ up: source.id }),
        peer = await s.write({ zone: 'north' });
      await s.enroll(s.start.policyVersion);
      const file = await s.stage(source.id);
      const values = {
        up: root.id,
        zone: null,
        rank: 9,
        related: peer.id,
        asset: file,
      };
      const edit = { id: source.id, version: source.version, values };
      const edge = link(source, peer);
      const change = s.submit(
        [edit, { id: peer.id, version: peer.version, values: { estimate: 5 } }],
        [edge]
      );
      const shown = await s.preview(s.a, change);
      t.is(shown.request.effects?.records.length, 4);
      t.deepEqual(
        shown.request.effects?.records.find(r => r.id === child.id),
        {
          type,
          id: child.id,
          version: child.version,
          source: 'north',
          destination: 'south',
          inherited: true,
        }
      );
      t.deepEqual(shown.request.effects?.files, [
        {
          id: source.id,
          field: 'asset',
          file,
          kind: 'after',
          mime: 'text/plain',
          bytes: s.bytes.length,
          sha256: createHash('sha256').update(s.bytes).digest('hex'),
        },
      ]);
      t.false(
        JSON.stringify(shown.request).includes(s.bytes.toString('base64'))
      );
      t.deepEqual(shown.request.relationships, [edge]);
      const swapped = {
        ...change,
        draft: {
          ...change.draft,
          updates: [{ ...edit, values: { ...values, rank: 3 } }],
        },
      };
      t.deepEqual(await s.apply(s.a, swapped, shown), stale);
      const proposal = await s.act(s.a, change);
      const vote = s.vote(proposal);
      const reviewer = await s.preview(s.b, vote);
      t.deepEqual(reviewer.request.effects, shown.request.effects);
      t.deepEqual(await s.read(source.id, file), stale);
      t.deepEqual(await s.edges(), []);
      const outcome = await s.apply(s.b, vote, reviewer);
      if (outcome.status !== 'saved')
        throw new Error('No approved result ' + JSON.stringify(outcome));
      t.is(outcome.request.state, 'applied');
      t.truthy(outcome.request.operationId);
      t.deepEqual(await s.apply(s.b, vote, reviewer), stale);
      const saved = await s.get(source.id);
      t.is(saved.values.up, root.id);
      t.is(saved.values.rank, 9);
      t.false(Object.hasOwn(saved.values, 'zone'));
      t.is(saved.values.related, peer.id);
      t.is((await s.get(peer.id)).values.estimate, 5);
      t.deepEqual(await s.read(source.id, file), {
        status: 'file',
        file,
        mime: 'text/plain',
        bytes: s.bytes.toString('base64'),
      });
      t.is((await s.edges()).length, 1);
      const affected = await s.db.$queryRaw<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM extension_record_events
      WHERE workspace_id=${s.workspaceId} AND operation_id=${outcome.request.operationId}::uuid`;
      t.is(affected[0].n, 2);
    }
  );

  ava.serial(
    'Y03 an altered file, parent, target or descendant prevents review and never publishes bytes',
    async t => {
      const s = await setup(t);
      const root = await s.write({ zone: 'north' }),
        destiny = await s.write({ zone: 'south' }),
        ref = await s.write({ zone: 'south' });
      const child = await s.write({ up: root.id });
      await s.enroll(s.start.policyVersion);
      for (const mode of [
        'file',
        'parent',
        'target',
        'descendant',
        'reject',
      ] as const) {
        const file = await s.stage(root.id);
        const change = s.submit(
          [
            {
              id: root.id,
              version: root.version,
              values: {
                zone: null,
                up: destiny.id,
                asset: file,
                related: ref.id,
              },
            },
          ],
          [link(root, await s.get(ref.id))]
        );
        const proposal = await s.act(s.a, change);
        const vote = s.vote(proposal, mode === 'reject' ? 'reject' : 'approve');
        const shown = await s.preview(s.b, vote);
        if (mode === 'file') {
          // Simulate out-of-band storage damage without changing the file ID.
          await s.db
            .$executeRaw`UPDATE extension_record_files SET content=decode('0203','hex')
          WHERE workspace_id=${s.workspaceId} AND file_id=${file}::uuid`;
        } else if (mode !== 'reject') {
          const target =
            mode === 'parent' ? destiny : mode === 'target' ? ref : child;
          t.is(
            (
              await s.run(
                s.a,
                s.save(target.id, { estimate: 3 }, target.version)
              )
            ).status,
            'ok'
          );
        }
        const result = await s.apply(s.b, vote, shown);
        if (mode === 'reject') {
          if (result.status !== 'saved') throw new Error('Missing rejection');
          t.is(result.request.state, 'rejected');
        } else {
          t.deepEqual(result, stale);
          const info = await s.call(s.b, {
            action: 'approval-get',
            id: proposal.id,
          });
          if (info.status !== 'details')
            throw new Error('Missing stale summary');
          t.is(info.request.state, 'invalidated');
          t.deepEqual(info.request.updates, []);
          t.falsy(info.request.effects);
        }
        t.deepEqual(await s.read(root.id, file), stale);
        t.is((await s.get(root.id)).version, root.version);
        t.deepEqual(await s.edges(), []);
      }
    }
  );

  ava.serial(
    'Y03 a transfer requires every guarded field from every inherited record',
    async t => {
      const s = await setup(t);
      const root = await s.write({ zone: 'remote' });
      const ref = await s.write({ zone: 'south' });
      const before = await s.write({ up: root.id, related: ref.id });
      const asset = await s.stage(before.id);
      t.is(
        (await s.run(s.a, s.save(before.id, { asset }, before.version))).status,
        'ok'
      );
      const child = await s.get(before.id);
      const policy = s.make();
      const reader = { native: 'editor', role: 'reader' };
      const changed = await s.enroll(
        s.start.policyVersion,
        s.make(true, {
          bindings: [...policy.bindings, reader],
          scopes: policy.scopes.map(area => ({
            ...area,
            bindings: [...area.bindings, reader],
          })),
          restrictions: [
            {
              type,
              record: child.id,
              field: 'related',
              roles: ['owner', 'reader'],
            },
          ],
        })
      );
      const proposal = s.submit([
        { id: root.id, version: root.version, values: { zone: 'south' } },
      ]);
      // The member can see the value, but has no approver role on that field.
      t.deepEqual(await s.plan(s.a, proposal), denied);
      t.is((await s.get(root.id)).values.zone, 'remote');
      await s.enroll(changed.policyVersion);
      const edit = {
        id: child.id,
        version: child.version,
        values: { estimate: 4 },
      };
      for (const ordered of [
        [edit, ...proposal.draft.updates],
        [...proposal.draft.updates, edit],
      ]) {
        const review = await s.preview(s.a, s.submit(ordered));
        t.true(
          review.request.effects?.references?.some(
            r => r.id === child.id && r.target === ref.id
          ) === true
        );
        t.true(
          review.request.effects?.files.some(
            f => f.id === child.id && f.kind === 'retained' && f.file === asset
          ) === true
        );
      }
      const allowed = await s.act(
        s.a,
        s.submit([edit, ...proposal.draft.updates])
      );
      const shown = await s.preview(s.b, s.vote(allowed));
      t.true(
        shown.request.effects?.references?.some(
          r => r.id === child.id && r.target === ref.id
        ) === true
      );
      t.is((await s.act(s.b, s.vote(allowed))).state, 'applied');
    }
  );

  ava.serial(
    'Y03 changing a prerequisite binds retained references and immutable file data',
    async t => {
      const s = await setup(t);
      const target = await s.write({ zone: 'north' });
      let seed = await s.write({
        zone: 'north',
        phase: 'a',
        related: target.id,
      });
      const asset = await s.stage(seed.id);
      t.is(
        (await s.run(s.a, s.save(seed.id, { asset }, seed.version))).status,
        'ok'
      );
      seed = await s.get(seed.id);
      const config = s.make(false);
      const rule = {
        kind: 'approval',
        fields: ['asset', 'related'],
        required: 1,
        when: [{ field: 'phase', op: 'eq', value: 'b' }],
      };
      await s.enroll(
        s.start.policyVersion,
        s.make(false, {
          scopes: config.scopes.map(area =>
            area.key === 'north'
              ? { ...area, policies: [{ type, rules: [rule] }] }
              : area
          ),
        })
      );
      const proposal = s.submit([
        { id: seed.id, version: seed.version, values: { phase: 'b' } },
      ]);
      const submitted = await s.act(s.a, proposal);
      const vote = s.vote(submitted);
      const preview = await s.preview(s.b, vote);
      t.deepEqual(preview.request.effects?.references, [
        { id: seed.id, field: 'related', target: target.id },
      ]);
      t.is(preview.request.effects?.files[0].kind, 'retained');
      t.is(preview.request.effects?.files[0].file, asset);
      t.is(
        (await s.run(s.a, s.save(target.id, { estimate: 3 }, target.version)))
          .status,
        'ok'
      );
      t.deepEqual(await s.apply(s.b, vote, preview), stale);
      t.is((await s.get(seed.id)).values.phase, 'a');
    }
  );

  ava.serial(
    'Y03 a relationship-only guard covers existing links on transfer and binds the edge identity',
    async t => {
      const s = await setup(t);
      const root = await s.write({ zone: 'remote' });
      const peer = await s.write({ zone: 'remote' });
      const config = s.make(false);
      const onlyLinks = { ...s.rule, fields: [] };
      await s.enroll(
        s.start.policyVersion,
        s.make(false, {
          scopes: config.scopes.map(area =>
            area.key === 'south'
              ? { ...area, policies: [{ type, rules: [onlyLinks] }] }
              : area
          ),
        })
      );
      const operate = async (edge: TransactionEdge) => {
        const submitted = await s.act(s.a, s.submit([], [edge]));
        t.is((await s.act(s.b, s.vote(submitted))).state, 'applied');
      };
      const edge = link(root, peer);
      await operate(edge);
      const first = (await s.edges())[0];
      const transfer = { zone: 'south' };
      t.deepEqual(
        await s.run(s.a, s.save(root.id, transfer, root.version)),
        denied
      );
      const move = () =>
        s.submit([{ id: root.id, version: root.version, values: transfer }]);
      const prior = await s.act(s.a, move());
      const vote = s.vote(prior);
      const review = await s.preview(s.b, vote);
      t.is(review.request.effects?.links?.[0].id, first.id);
      await operate({ ...edge, id: first.id, action: 'unlink' });
      await operate(edge);
      t.not((await s.edges())[0].id, first.id);
      t.deepEqual(await s.apply(s.b, vote, review), stale);
      t.is((await s.get(root.id)).values.zone, 'remote');
      const changed = await s.act(s.a, move());
      t.is((await s.act(s.b, s.vote(changed))).state, 'applied');
      t.is((await s.get(root.id)).values.zone, 'south');
    }
  );

  ava.serial(
    'Y03 Y10 staged proposals survive only unrelated updates and force a fresh vote preview',
    async t => {
      const s = await setup(t);
      const root = await s.write({ zone: 'north' });
      const second = await s.write({ zone: 'north' });
      const start = await s.enroll(s.start.policyVersion);
      const submit = async (source: RecordData) => {
        const asset = await s.stage(source.id);
        const review = await s.act(
          s.a,
          s.submit([
            {
              id: source.id,
              version: source.version,
              values: { zone: 'south', asset },
            },
          ])
        );
        return { asset, vote: s.vote(review) };
      };
      const active = await submit(root),
        revoked = await submit(second);
      const old = await s.preview(s.b, active.vote);
      const config = s.make();
      const change = (areas: string[]) =>
        s.make(true, {
          scopes: config.scopes.map(area =>
            areas.includes(area.key)
              ? {
                  ...area,
                  bindings: area.bindings.filter(b => b.role !== 'author'),
                }
              : area
          ),
        });
      const edited = await s.enroll(start.policyVersion, change(['remote']));
      t.deepEqual(await s.apply(s.b, active.vote, old), stale);
      const fresh = await s.preview(s.b, active.vote);
      t.deepEqual(fresh.request.effects, old.request.effects);
      t.is((await s.act(s.b, active.vote)).state, 'applied');
      t.is((await s.get(root.id)).values.asset, active.asset);
      const removed = await s.enroll(
        edited.policyVersion,
        change(['remote', 'south'])
      );
      await s.enroll(removed.policyVersion, change(['remote']));
      t.deepEqual(await s.plan(s.b, revoked.vote), denied);
      t.deepEqual(await s.read(second.id, revoked.asset), stale);
      t.is((await s.get(second.id)).version, second.version);
    }
  );

  ava.serial(
    'Y03 pure relationships, removals and batches all use the declared approval guard',
    async t => {
      const s = await setup(t);
      const a = await s.write({ zone: 'north' }),
        b = await s.write({ zone: 'south' });
      const config = s.make();
      const valid = (rule: object) =>
        policyRequest.safeParse({
          ...s.scope,
          task: s.approve(s.start.policyVersion, {
            definitions: s.definitions,
            policy: {
              ...config,
              scopes: [
                {
                  key: 'north',
                  bindings: s.policy.bindings,
                  policies: [{ type, rules: [rule] }],
                },
              ],
            },
          }),
        }).success;
      t.true(
        valid({
          kind: 'approval',
          fields: [],
          relationships: ['owns'],
          required: 1,
        })
      );
      for (const item of [
        { fields: [] },
        { relationships: ['mentions'] },
        { relationships: ['missing'] },
        { when: [{ field: 'code', op: 'present' }] },
      ])
        t.false(
          valid({
            kind: 'approval',
            fields: [],
            required: 1,
            relationships: ['owns'],
            ...item,
            ...('fields' in item ? { relationships: undefined } : {}),
          })
        );
      await s.enroll(s.start.policyVersion);
      const check = async (edge: TransactionEdge) => {
        t.deepEqual(await s.edgePlan(edgeChangeOf(edge)), denied);
        t.deepEqual(
          await s.transaction(s.a, {
            action: 'plan',
            transaction: {
              retryKey: createRetryKey(),
              operations: [
                {
                  type,
                  version: 1,
                  id: a.id,
                  expected: a.version,
                  values: { estimate: 2 },
                },
              ],
              relationships: [edge],
            },
          }),
          denied
        );
        t.is((await s.get(a.id)).version, a.version);
        const submitted = await s.act(s.a, s.submit([], [edge]));
        t.is((await s.act(s.b, s.vote(submitted))).state, 'applied');
      };
      const item = link(a, b);
      await check(item);
      const attached = await s.edges();
      t.is(attached.length, 1);
      await check({ ...item, action: 'unlink', id: attached[0].id });
      t.deepEqual(await s.edges(), []);
    }
  );

  ava.serial(
    'Y03 a create with a required cross-type reference and required file works only after review',
    async t => {
      const s = await setup(t, true);
      const ref = await s.run(s.a, s.save(randomUUID(), { name: 'catalog' }), {
        type: 'private',
      });
      if (ref.status !== 'ok') throw new Error('Missing required target');
      await s.enroll(s.start.policyVersion);
      const id = randomUUID(),
        asset = await s.stage(id);
      const values = {
        zone: 'north',
        rank: 4,
        code: 'first',
        asset,
        related: ref.record.id,
      };
      t.deepEqual(await s.run(s.a, s.save(id, values)), invalid('zone'));
      t.deepEqual(
        await s.run(s.a, {
          action: 'get',
          id,
          writable: {
            operation: 'create',
            fields: Object.keys(values),
            proposal: { values },
          },
        }),
        invalid('zone')
      );
      const proposal = await s.act(
        s.a,
        s.submit([{ id, version: null, values }])
      );
      const vote = s.vote(proposal);
      const shown = await s.preview(s.b, vote);
      t.true(
        shown.request.effects?.records.some(
          r => r.type === 'private' && r.version === ref.record.version
        )
      );
      t.is((await s.act(s.b, vote)).state, 'applied');
      t.deepEqual((await s.get(id)).values, values);
      t.is((await s.read(id, asset)).status, 'file');
    }
  );

  ava.serial(
    'Y03 references and ordering are guarded for imports, direct edits, transactions and checkpoint creation',
    async t => {
      const s = await setup(t);
      const root = await s.write({ zone: 'north' }),
        other = await s.write({ zone: 'north' });
      await s.enroll(s.start.policyVersion);
      for (const [field, value] of [
        ['rank', 2],
        ['related', other.id],
        ['zone', 'south'],
        ['asset', await s.stage(root.id)],
      ] as const) {
        const values = { [field]: value };
        t.deepEqual(
          await s.run(s.a, s.save(root.id, values, root.version)),
          invalid(field)
        );
        t.deepEqual(
          await s.run(s.a, {
            action: 'get',
            id: root.id,
            writable: {
              operation: 'change',
              fields: [field],
              proposal: { values, expected: root.version },
            },
          }),
          invalid(field)
        );
        t.deepEqual(
          await s.transaction(s.a, {
            action: 'plan',
            transaction: {
              retryKey: createRetryKey(),
              operations: [
                {
                  type,
                  version: 1,
                  id: root.id,
                  expected: root.version,
                  values,
                },
              ],
            },
          }),
          {
            status: 'rejected',
            index: 0,
            code: 'invalid',
            issues: [{ field, code: 'approval' }],
          }
        );
      }
      const c = await checkpoints(t, false, true);
      await c.enroll(c.enrolled.policyVersion, {
        policy: {
          ...c.policy,
          scopes: [
            {
              key: 'north',
              bindings: c.policy.bindings,
              policies: [
                {
                  type,
                  rules: [{ kind: 'approval', fields: ['zone'], required: 1 }],
                },
              ],
            },
          ],
        },
      });
      const point = await c.checkpoint();
      const binding = {
        ...c.first.binding,
        values: { code: 'sync', zone: 'north' },
      };
      t.deepEqual(
        await c.read({ action: 'sync-plan', step: { ...c.first, binding } }),
        invalid('zone')
      );
      t.deepEqual(await c.checkpoint(), point);
    }
  );

  ava.serial(
    'Y03 workers cannot schedule a guarded reference assignment or scope transfer',
    async t => {
      const s = await jobs(t, true, true);
      const first = await s.run(
        s.a,
        s.save(randomUUID(), { code: 'job', zone: 'north', phase: 'a' })
      );
      const other = await s.run(
        s.a,
        s.save(randomUUID(), { code: 'ref', zone: 'north', phase: 'a' })
      );
      if (first.status !== 'ok' || other.status !== 'ok')
        throw new Error('Missing job fixture');
      const schedule = (values: object) =>
        s.schedule([
          {
            kind: 'update',
            id: first.record.id,
            version: first.record.version,
            values,
          },
        ]);
      const before = await s.runChange(schedule({ related: other.record.id }));
      await s.enroll(s.enrollment.policyVersion, {
        policy: {
          ...s.policy,
          scopes: [
            {
              key: 'north',
              bindings: s.policy.bindings,
              policies: [
                {
                  type,
                  rules: [
                    {
                      kind: 'approval',
                      fields: ['related', 'zone'],
                      required: 1,
                    },
                  ],
                },
              ],
            },
            { key: 'south', bindings: s.policy.bindings },
          ],
        },
      });
      await s.worker().drain();
      t.false(
        (await s.runs(before.id)).items.some(r => r.state === 'completed')
      );
      for (const values of [{ related: other.record.id }, { zone: 'south' }])
        t.deepEqual(await s.reviewJob(schedule(values)), {
          status: 'error',
          code: 'invalid',
        });
      const saved = await s.run(s.a, { action: 'get', id: first.record.id });
      if (saved.status !== 'ok') throw new Error('Missing record after worker');
      t.is(saved.record.version, first.record.version);
    }
  );
}
