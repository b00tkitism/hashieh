import { isDeepStrictEqual } from 'node:util';

import type {
  PolicyCondition,
  RuntimeRule,
} from '@affine/realtime/record-policy-rules';
import {
  type AccessScope,
  optionsFor,
  scopeActions,
  type ScopeDelegate,
  type ScopePreview,
  type ScopeUpdate,
  scopeUsage,
} from '@affine/realtime/record-scope-policy';
import {
  type Enrollment,
  type PolicyReply,
  type PolicyRequest,
  policyRequest,
  type RecordIdentity,
  type RecordPolicy,
} from '@affine/realtime/records';

import {
  forbidden,
  limit,
  RecordRights,
  stale,
  version,
  type WorkspaceAccess,
} from './permissions';
import { applyQuota } from './record-quota';

type Task = PolicyRequest['task'];
type ScopeTask = Extract<
  Task,
  { action: 'scope-members' | 'scope-update' | 'choice-values' }
>;
type Binding = AccessScope['bindings'][number];

export type ScopePlan = {
  status: 'scope-plan';
  task: Extract<Task, { action: 'authorize' }>;
  update: ScopeUpdate;
  preview: ScopePreview;
  deadline: number;
};

export function scopeTask(task: Task): task is ScopeTask {
  return (
    task.action === 'scope-members' ||
    task.action === 'scope-update' ||
    task.action === 'choice-values'
  );
}

// Compare each independent ceiling under the authorization row lock. While
// over a lowered cap, even a same-count swap must not admit new assignments.
export function withinScopeQuota(policy: RecordPolicy, prior?: RecordPolicy) {
  const limits = applyQuota(policy.limits);
  const scopes = policy.scopes ?? [];
  const usage = scopeUsage(scopes);
  const before = new Map((prior?.scopes ?? []).map(s => [s.key, s]));
  for (const scope of scopes) {
    const old = before.get(scope.key);
    if (!old && scopes.length > limits.scopes) return false;
    if (
      usage.scopeBindings <= limits.scopeBindings &&
      scope.bindings.length <= limits.bindingsPerScope
    )
      continue;
    const remaining = new Map<string, number[]>();
    const id = (b: Binding) => JSON.stringify([b.role, b.accountId, b.native]);
    for (const b of old?.bindings ?? []) {
      const key = id(b);
      const lifetimes = remaining.get(key) ?? [];
      lifetimes.push(b.expiresAt ?? Infinity);
      remaining.set(key, lifetimes);
    }
    for (const lifetimes of remaining.values()) lifetimes.sort((a, b) => a - b);
    for (const b of scope.bindings) {
      const lifetimes = remaining.get(id(b));
      const match =
        lifetimes?.findIndex(until => until >= (b.expiresAt ?? Infinity)) ?? -1;
      if (!lifetimes || match < 0) return false;
      lifetimes.splice(match, 1);
    }
  }
  return true;
}

function delegated(
  scope: AccessScope,
  policy: RecordPolicy,
  actor: string
): ScopeDelegate | undefined {
  const byKey = new Map(policy.scopes?.map(s => [s.key, s]));
  let current: AccessScope | undefined = scope;
  while (current) {
    const grant = current.delegates?.find(d => d.accountId === actor);
    if (grant) {
      // Nearest declaration takes precedence, including an expired grant.
      return (current === scope || grant.descendants) &&
        grant.expiresAt > Date.now()
        ? grant
        : undefined;
    }
    current = current.parent ? byKey.get(current.parent) : undefined;
  }
  return;
}

function keys(condition: PolicyCondition) {
  return [condition.field, ...('other' in condition ? [condition.other] : [])];
}

// A delegated check editor cannot replace protected approval or transition
// rules. Preserve those and any predicate whose inputs they may not inspect.
function editable(
  rule: RuntimeRule,
  rights: RecordRights | undefined,
  scope: string
) {
  if (!rights || rule.kind === 'approval' || rule.kind === 'transition')
    return false;
  const fields = rule.kind === 'check' ? keys(rule.test) : [rule.field];
  return [...fields, ...(rule.when?.flatMap(keys) ?? [])].every(
    f =>
      rights.inScope(scope, f) &&
      !rights.enrollment.policy.restrictions.some(
        r =>
          r.type === rights.schema.type &&
          r.record &&
          (!r.field || r.field === f)
      )
  );
}

function changeMember(
  scope: AccessScope,
  change: Extract<ScopeUpdate['change'], { accountId: string }>,
  grant: ScopeDelegate | undefined,
  prior: ScopePreview['previous']
) {
  const { accountId, role } = change;
  const member = scope.bindings.filter(b => b.accountId === accountId);
  const previous = change.kind === 'assign' ? change.previous : role;
  const matches = member.filter(b => b.role === previous);
  if (grant) {
    if (!grant.roles?.includes(role) || !grant.roles.includes(previous))
      return false;
    if (change.kind === 'assign') {
      if (!grant.actions.includes('roles')) return false;
    } else {
      if (!grant.actions.includes('membership')) return false;
      if (!grant.actions.includes('roles') && role !== grant.roles[0])
        return false;
    }
    if (
      change.kind !== 'remove' &&
      (!change.expiresAt || change.expiresAt > grant.expiresAt)
    )
      return false;
  }
  if (change.kind === 'add') {
    // Additional roles on an existing member require role-assignment rights.
    if (
      matches.length ||
      (member.length && grant && !grant.actions.includes('roles'))
    )
      return false;
  } else {
    if (!matches.length) return false;
    if (
      change.kind === 'assign' &&
      role !== previous &&
      member.some(b => b.role === role)
    )
      return false;
    if (
      change.kind === 'remove' &&
      member.length !== matches.length &&
      grant &&
      !grant.actions.includes('roles')
    )
      return false;
  }
  // Don't reorder a member when the assignment already has this term.
  if (
    change.kind === 'assign' &&
    previous === role &&
    matches.length === 1 &&
    matches[0].expiresAt === change.expiresAt
  )
    return true;
  prior.bindings = matches;
  scope.bindings = scope.bindings.filter(
    b => b.accountId !== accountId || b.role !== previous
  );
  if (change.kind !== 'remove') {
    if (change.expiresAt && change.expiresAt <= Date.now()) return false;
    scope.bindings.push({
      accountId,
      role,
      ...(change.expiresAt && { expiresAt: change.expiresAt }),
    });
  }
  return true;
}

function changeRules(
  scope: AccessScope,
  change: Extract<ScopeUpdate['change'], { type: string }>,
  grant: ScopeDelegate | undefined,
  rights: RecordRights | undefined,
  prior: ScopePreview['previous']
) {
  if (!rights?.schema.scope) return false;
  const { type } = change;
  if (change.kind === 'choices') {
    if (
      grant &&
      (!grant.actions.includes('choices') ||
        !rights.inScope(scope.key, change.field, 'change'))
    )
      return false;
    const field = rights.schema.fields.find(f => f.key === change.field);
    if (!field?.runtimeChoices) return false;
    prior.options = optionsFor(scope, type, field);
    if (!isDeepStrictEqual(prior.options, change.options))
      scope.choices = [
        ...(scope.choices ?? []).filter(
          c => c.type !== type || c.field !== change.field
        ),
        { type, field: change.field, options: change.options },
      ];
  }
  if (change.rules !== undefined) {
    const allowed = (r: RuntimeRule) =>
      !grant || editable(r, rights, scope.key);
    if (
      grant &&
      (!grant.actions.includes('rules') ||
        !rights.inScope(scope.key) ||
        change.rules?.some(r => !allowed(r)))
    )
      return false;
    const current = scope.policies?.find(p => p.type === type)?.rules ?? [];
    const visible = current.filter(allowed);
    if (isDeepStrictEqual(visible, change.rules ?? [])) return true;
    if (visible.length) prior.rules = visible;
    const rules = [
      ...current.filter(r => !allowed(r)),
      ...(change.rules ?? []),
    ];
    const policies = (scope.policies ?? []).filter(p => p.type !== type);
    if (rules.length) policies.push({ type, rules });
    if (policies.length) scope.policies = policies;
    else delete scope.policies;
  }
  return true;
}

export async function planScope(
  identity: RecordIdentity,
  current: Enrollment | null,
  native: WorkspaceAccess,
  task: ScopeTask,
  target: (accountId: string) => Promise<WorkspaceAccess | undefined>
): Promise<PolicyReply['result'] | ScopePlan> {
  if (
    !current?.policy.enabled ||
    current.packageDigest !== identity.packageDigest ||
    current.packageVersion !== identity.packageVersion ||
    native.guest
  )
    return forbidden;
  const { policy, policyVersion, definitions } = current;
  const scope = policy.scopes?.find(s => s.key === task.scope);
  if (!scope) return forbidden;
  const types = new Map(
    definitions
      .filter(d => d.scope)
      .map(d => [d.type, new RecordRights(identity, native, current, d)])
  );
  if (task.action === 'choice-values') {
    const rights = types.get(task.type);
    const field = rights?.schema.fields.find(f => f.key === task.field);
    if (
      !rights ||
      !field?.runtimeChoices ||
      !rights.inScope(scope.key, field.key)
    )
      return forbidden;
    return {
      status: 'choice-values',
      page: {
        scope: scope.key,
        type: task.type,
        field: field.key,
        policyVersion,
        options: optionsFor(scope, task.type, field),
      },
    };
  }
  const grant =
    native.role === 'admin'
      ? undefined
      : delegated(scope, policy, identity.accountId);
  const applicable = [...types.values()].find(rights =>
    rights.inScope(scope.key)
  );
  if (
    native.role !== 'admin' &&
    (native.role !== 'editor' || !grant || !applicable)
  )
    return forbidden;
  let deadline = grant
    ? Math.min(grant.expiresAt, applicable?.until ?? 0)
    : Infinity;
  const protectedAccounts = new Set(
    policy.scopes?.flatMap(s => s.delegates?.map(d => d.accountId) ?? [])
  );
  protectedAccounts.add(identity.accountId);
  if (task.action === 'scope-members') {
    if (
      task.after &&
      (task.after.policyVersion !== policyVersion ||
        task.after.scope !== scope.key)
    )
      return stale;
    const editableMembers = grant
      ? scope.bindings.filter(
          b =>
            b.accountId &&
            !protectedAccounts.has(b.accountId) &&
            grant.roles?.includes(b.role) &&
            (grant.actions.includes('roles') || b.role === grant.roles[0])
        )
      : scope.bindings;
    const policies = (scope.policies ?? []).flatMap(({ type, rules }) => {
      if (grant && !grant.actions.includes('rules')) return [];
      const visible = grant
        ? rules.filter(r => editable(r, types.get(type), scope.key))
        : rules;
      return visible.length ? [{ type, rules: visible }] : [];
    });
    const start = task.after?.offset ?? 0;
    const items = editableMembers.slice(start, start + (task.first ?? 50));
    const offset = start + items.length;
    return {
      status: 'scope-members',
      page: {
        scope: scope.key,
        policyVersion,
        actions: grant?.actions ?? [...scopeActions],
        roles: grant ? (grant.roles ?? []) : policy.roles.map(r => r.key),
        ...(grant && { expiresAt: grant.expiresAt }),
        items,
        ...(offset < editableMembers.length && {
          next: { scope: scope.key, policyVersion, offset },
        }),
        ...(policies.length && { policies }),
      },
    };
  }
  if (task.expected !== policyVersion) return stale;
  const next = { ...scope };
  const { change } = task;
  const previous: ScopePreview['previous'] = {};
  if ('accountId' in change) {
    if (grant && protectedAccounts.has(change.accountId)) return forbidden;
    if (!changeMember(next, change, grant, previous)) return forbidden;
    if (change.kind !== 'remove')
      deadline = Math.min(deadline, change.expiresAt ?? Infinity);
    if (grant && change.kind !== 'remove') {
      // Do not create a latent grant for someone outside this release.
      const user = await target(change.accountId);
      if (!user || user.guest || user.role === 'admin') return forbidden;
      const release = policy.bindings.filter(
        b =>
          b.role === change.role &&
          (b.accountId === change.accountId || b.native === user.role) &&
          (!b.expiresAt || b.expiresAt > Date.now())
      );
      if (!release.length) return forbidden;
      deadline = Math.min(
        deadline,
        Math.max(...release.map(b => b.expiresAt ?? Infinity))
      );
    }
  } else if (
    !changeRules(next, change, grant, types.get(change.type), previous)
  )
    return forbidden;

  // Identical full authorization is an administrator's explicit revocation
  // boundary. A narrow operation must never acquire that effect.
  if (isDeepStrictEqual(next, scope)) return version;
  const replacement = {
    ...policy,
    scopes: policy.scopes?.map(s => (s === scope ? next : s)),
  };
  if (!withinScopeQuota(replacement, policy)) return limit;
  const validated = policyRequest.safeParse({
    ...identity,
    task: {
      action: 'authorize',
      expected: policyVersion,
      policy: replacement,
      definitions,
    },
  });
  if (!validated.success || validated.data.task.action !== 'authorize')
    return version;
  if (deadline <= Date.now()) return forbidden;
  return {
    status: 'scope-plan',
    task: validated.data.task,
    deadline,
    update: { scope: scope.key, expected: policyVersion, change },
    preview: {
      scope: scope.key,
      policyVersion,
      previous,
      ...(grant && { grant: grant.id }),
    },
  };
}
