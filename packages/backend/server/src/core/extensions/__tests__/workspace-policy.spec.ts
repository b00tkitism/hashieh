import {
  extensionDecision,
  type ExtensionPolicy,
  policyEdit,
  type WorkspacePolicyReply,
} from '@affine/realtime/extension-policy';
import test from 'ava';

import { SpaceAccessDenied } from '../../../base';
import type { CurrentUser } from '../../auth';
import { WorkspaceRole } from '../../permission';
import { RealtimeRegistry } from '../../realtime/registry';
import { permitsWorkspaceExtension } from '../workspace-policy';
import { WorkspaceExtensionPolicy } from '../workspace-policy-realtime';

const id = 'org.example.notes';
const actor = { id: 'alice' } as CurrentUser;
const target = { workspaceId: 'w', accountId: actor.id };
const policy: ExtensionPolicy = {
  otherwise: 'restrict',
  rules: [{ id, version: '1.2.3', decision: 'recommend' }],
};
const change = { ...target, expected: null, policy };

function setup() {
  const registry = new RealtimeRegistry();
  const events: unknown[][] = [];
  const state = {
    role: WorkspaceRole.Owner,
    manage: true,
    read: true,
    sync: true,
    generation: 1n,
    row: undefined as { revision: string; policy: unknown } | undefined,
  };
  const ac = {
    user: () => ({
      workspace: () => ({
        assert: async () => {},
        permissions: async () => ({
          role: state.role,
          permissions: {
            'Workspace.Sync': state.sync,
            'Workspace.Read': state.read,
            'Workspace.Users.Manage': state.manage,
          },
        }),
      }),
    }),
  };
  const tx = {
    async $queryRaw(parts: TemplateStringsArray) {
      const sql = parts.join('');
      if (sql.includes('FROM workspaces')) return [{ id: 'w' }];
      if (sql.includes('FROM workspace_sync_permission_generations'))
        return [{ generation: state.generation }];
      if (sql.includes('FROM workspace_extension_policies'))
        return state.row ? [state.row] : [];
      throw new Error(sql);
    },
    async $executeRaw(parts: TemplateStringsArray, ...args: string[]) {
      if (parts.join('').includes('INSERT INTO workspace_extension_policies')) {
        state.row = { revision: args[1], policy: JSON.parse(args[2]) };
        state.generation++;
      }
      return 1;
    },
  };
  const service = new WorkspaceExtensionPolicy(
    ac as never,
    { $transaction: (fn: (value: typeof tx) => unknown) => fn(tx) } as never,
    registry,
    { publishChanged: (...args: unknown[]) => events.push(args) } as never
  );
  service.onModuleInit();
  const run = async (
    op: 'get' | 'review' | 'apply',
    input: unknown,
    connectionId = 'c'
  ) => {
    const handler = registry.getRequest(`workspace.extensions.${op}`);
    const value = await handler.handle(actor, handler.input.parse(input), {
      connectionId,
    });
    return (value as WorkspacePolicyReply).result;
  };
  const review = async () => {
    const answer = await run('review', change);
    if (answer.status !== 'review') throw new Error(answer.status);
    return { ...change, review: answer.review };
  };
  return { events, review, run, service, state, tx };
}

test('policy syntax uses bounded, exact rules and one sorted entry per extension', t => {
  const candidate = (rules: unknown[]) =>
    policyEdit.safeParse({ ...change, policy: { ...policy, rules } }).success;
  const rule = policy.rules[0];
  t.true(candidate([{ ...rule, version: 'v1.2.3-beta.1+build.8' }]));
  for (const version of [
    '*',
    '^1',
    '01.2.3',
    '1.2.3-preview..1',
    '1.2.3-00',
    '1.0.0+',
  ])
    t.false(candidate([{ ...rule, version }]));
  t.false(candidate([rule, rule]));
  t.false(candidate([{ ...rule, id: 'index.json' }]));
  t.false(candidate([{ ...rule, grant: 'workspace.write' }]));
  t.false(candidate([{ ...rule, id: 'org.example.z' }, rule]));
  t.false(
    candidate(
      Array.from({ length: 129 }, (_, n) => ({
        ...rule,
        id: id + String(n).padStart(3, '0'),
      }))
    )
  );
});

test('version decisions never silently widen a pin or an explicit restriction', t => {
  t.is(extensionDecision(policy, id, 'v1.2.3'), 'recommend');
  t.is(extensionDecision(policy, id, '1.2.3+build'), 'restrict');
  t.is(extensionDecision(policy, 'other.plugin', '1.2.3'), 'restrict');
  const deny: ExtensionPolicy = {
    otherwise: 'allow',
    rules: [{ id, version: 'v1.2.3', decision: 'restrict' }],
  };
  t.is(extensionDecision(deny, id, '1.2.3'), 'restrict');
  t.is(extensionDecision(deny, id, '1.2.4'), 'allow');
  t.is(
    extensionDecision({ ...policy, otherwise: 'allow' }, id, '1.0.0'),
    'restrict'
  );
});

test('workspace policy reads and proposed changes check native rights and the authenticated account', async t => {
  const { run, state } = setup();
  await t.throwsAsync(run('get', { ...target, accountId: 'bob' }), {
    instanceOf: SpaceAccessDenied,
  });
  for (const role of [
    WorkspaceRole.External,
    WorkspaceRole.Collaborator,
    WorkspaceRole.Admin,
    WorkspaceRole.Owner,
  ]) {
    state.role = role;
    const canManage =
      role === WorkspaceRole.Admin || role === WorkspaceRole.Owner;
    t.deepEqual(await run('get', target), {
      status: 'current',
      revision: null,
      policy: { otherwise: 'allow', rules: [] },
      canManage,
    });
    t.is((await run('review', change)).status, canManage ? 'review' : 'denied');
  }
  state.manage = false;
  t.is((await run('review', change)).status, 'denied');
  state.read = false;
  t.is((await run('get', target)).status, 'denied');
  state.read = true;
  state.sync = false;
  t.is((await run('get', target)).status, 'denied');
});

test('applying requires one unchanged, connection-bound review and publishes only an invalidation', async t => {
  const { run, review, events, state } = setup();
  const a = await review();
  const b = await review();
  t.is((await run('apply', a, 'other')).status, 'stale');
  t.is(
    (await run('apply', { ...a, policy: { ...policy, rules: [] } })).status,
    'stale'
  );
  t.is(state.row, undefined);
  const applied = await run('apply', a);
  t.is(applied.status, 'applied');
  t.deepEqual(await run('get', target), { ...applied, status: 'current' });
  t.is((await run('apply', a)).status, 'stale');
  t.is((await run('apply', b)).status, 'stale');
  t.is((await run('review', change)).status, 'stale');
  t.deepEqual(events, [
    [
      'workspace.extensions.changed',
      { workspaceId: 'w' },
      'policy-updated',
      { room: 'workspace:w:extensions' },
    ],
  ]);
});

test('revocation, disconnect and permission generation changes end the decision', async t => {
  const { run, review, service, state } = setup();
  const a = await review();
  service.onDisconnect({ connectionId: 'c' });
  t.is((await run('apply', a)).status, 'stale');
  const b = await review();
  state.generation++;
  t.is((await run('apply', b)).status, 'stale');
  const c = await review();
  state.manage = false;
  t.is((await run('apply', c)).status, 'denied');
  t.is(state.row, undefined);
});

test('record authorization rechecks stored rules in the calling transaction, including malformed policy', async t => {
  const { state, tx, run, review } = setup();
  const permits = (packageVersion: string) =>
    permitsWorkspaceExtension(tx as never, {
      workspaceId: target.workspaceId,
      extensionId: id,
      packageVersion,
    });
  t.true(await permits('2.0.0'));
  await run('apply', await review());
  t.true(await permits('1.2.3'));
  t.false(await permits('2.0.0'));
  state.row = { revision: crypto.randomUUID(), policy: {} };
  t.false(await permits('1.2.3'));
  t.is((await run('get', target)).status, 'unavailable');
});
