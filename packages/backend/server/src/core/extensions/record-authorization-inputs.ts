import { isDeepStrictEqual } from 'node:util';

import type { JobDraft } from '@affine/realtime/record-jobs';
import {
  nativeAccess,
  scopeAccount,
} from '@affine/realtime/record-scope-policy';
import {
  type Enrollment,
  recordId,
  recordKey,
  type RecordType,
} from '@affine/realtime/records';
import { z } from 'zod';

import type { RecordRights } from './permissions';
import type { ApprovalRow } from './record-approval-store';
import type { ScopeDirectory } from './record-scopes';

// Only the server constructs these facts under the enrollment lock. Never
// accept them as part of a public operation or persist user-entered values.
// "all" covers all accessible scopes of a dynamic input, including a future
// expansion of access. [] represents an unscoped type.
const subject = z.object({ id: scopeAccount, native: nativeAccess }).strict();
const target = z
  .object({
    type: recordKey,
    scopes: z.union([z.literal('all'), z.array(recordKey).max(512)]),
  })
  .strict();
const location = z
  .object({
    type: recordKey,
    id: recordId,
    key: recordKey,
    destination: recordKey.optional(),
  })
  .strict();
type Location = z.infer<typeof location>;
export const authorizationInputs = z
  .object({
    source: recordId,
    locations: z.array(location).max(8192).optional(),
    people: z.array(subject).min(1).max(9),
    targets: z.array(target).min(1).max(32),
  })
  .strict();
export type AuthorizationInputs = z.infer<typeof authorizationInputs>;
type Person = AuthorizationInputs['people'][number];
type Area = AuthorizationInputs['targets'][number];

// A concrete record may move when its ancestor changes, with no new
// revision of its own. Never run old work in an unreviewed scope.
export function withinLocations(
  directory: ScopeDirectory | undefined,
  raw: unknown
) {
  // Rows created before dependency tracking are bound to the entire policy.
  if (raw == null) return true;
  const parsed = authorizationInputs.safeParse(raw);
  if (!parsed.success) return false;
  return matchesLocations(directory, parsed.data);
}

function matchesLocations(
  directory: ScopeDirectory | undefined,
  inputs: AuthorizationInputs
) {
  return (
    !inputs.locations ||
    inputs.locations.every(({ type, id, key, destination }) => {
      const current = directory?.resolve(type, id)?.key;
      return !!current && (current === key || current === destination);
    })
  );
}

class Inputs {
  private readonly locations = new Map<string, Location>();
  private readonly chosen = new Map<string, Set<string> | 'all'>();
  constructor(private readonly rights: RecordRights) {}

  at(spec: RecordType, key?: string) {
    const prior = this.chosen.get(spec.type);
    if (prior === 'all') return;
    if (!spec.scope) {
      this.chosen.set(spec.type, new Set());
      return;
    }
    const keys = prior ?? new Set<string>();
    this.chosen.set(spec.type, key ? keys.add(key) : 'all');
  }

  record(type: string, id: string, destination?: string) {
    const access = this.rights.related(type);
    const key = access.scopeKey(id);
    this.at(access.schema, key);
    if (!access.schema.scope || !key) return;
    const slot = type + '/' + id;
    const target = destination ?? this.locations.get(slot)?.destination;
    this.locations.set(slot, {
      type,
      id,
      key,
      ...(target ? { destination: target } : {}),
    });
  }

  finish(reviewers: readonly RecordRights[] = []): AuthorizationInputs {
    const people = [this.rights, ...reviewers].map(r => ({
      id: r.identity.accountId,
      native: r.role,
    }));
    const targets = [...this.chosen].map(([type, keys]): Area => ({
      type,
      scopes: keys === 'all' ? 'all' : [...keys].sort(),
    }));
    return {
      source: this.rights.enrollment.policyVersion,
      people,
      targets,
      ...(this.locations.size
        ? { locations: [...this.locations.values()] }
        : {}),
    };
  }
}

export function serviceInputs(rights: RecordRights, key?: string) {
  const areas = new Inputs(rights);
  areas.at(rights.schema, key);
  return areas.finish();
}

export function followInputs(rights: RecordRights, ids: readonly string[]) {
  const areas = new Inputs(rights);
  for (const id of ids) areas.record(rights.schema.type, id);
  return areas.finish();
}

export function approvalInputs(
  rights: RecordRights,
  row: ApprovalRow,
  reviewers: readonly RecordRights[]
) {
  const areas = new Inputs(rights);
  for (const item of row.effects?.records ?? []) {
    const spec = rights.related(item.type).schema;
    if (!item.source && !item.destination) areas.at(spec);
    if (item.source) areas.at(spec, item.source);
    if (item.destination) areas.at(spec, item.destination);
  }
  for (const item of row.draft.updates) {
    if (item.version !== null) areas.record(rights.schema.type, item.id);
    else if (!row.effects) {
      const label = rights.schema.scope?.field;
      const key = label && item.values[label];
      areas.at(rights.schema, typeof key === 'string' ? key : undefined);
    }
  }
  return areas.finish(reviewers);
}

export function scheduleInputs(rights: RecordRights, draft: JobDraft) {
  const { schema } = rights;
  const areas = new Inputs(rights);
  const mark = (id?: string) =>
    id ? areas.record(schema.type, id) : areas.at(schema);
  const field = schema.scope?.field;
  const parent = schema.scope?.inherit ? schema.hierarchy?.parent : undefined;
  const target = (key: string) =>
    schema.fields.find(f => f.key === key)?.targetType;
  const write = (
    values: Record<string, unknown>,
    creating: boolean,
    mapped: string[] = []
  ) => {
    const location = field && values[field];
    const container = parent && values[parent];
    if (typeof location === 'string') areas.at(schema, location);
    else if (typeof container === 'string') mark(container);
    else if (creating) areas.at(schema);
    if (mapped.some(k => k === field || k === parent)) areas.at(schema);
    for (const k of Object.keys(values)) {
      const type = target(k),
        value = values[k];
      if (type && typeof value === 'string') areas.record(type, value);
    }
    for (const k of mapped) {
      const type = target(k);
      if (type) areas.at(rights.related(type).schema);
    }
    // A check on an unchanged related record runs even on a partial patch.
    for (const check of schema.checks?.rules ?? []) {
      if (check.kind !== 'related') continue;
      const type = target(check.field);
      if (!creating && type && !(check.field in values))
        areas.at(rights.related(type).schema);
    }
  };
  const update = (id: string, values: Record<string, unknown>) => {
    const location = field && values[field];
    const container = parent && values[parent];
    const destination =
      typeof location === 'string'
        ? location
        : typeof container === 'string'
          ? rights.scopeKey(container)
          : undefined;
    areas.record(schema.type, id, destination);
  };
  if (draft.trigger) mark(draft.trigger.record);
  for (const step of draft.steps) {
    if (step.kind === 'lookup') {
      mark(step.id);
      for (const field of step.fields) {
        const type = target(field);
        if (type) areas.at(rights.related(type).schema);
      }
    } else if ('values' in step) {
      if (step.kind === 'update') update(step.id, step.values);
      write(
        step.values,
        step.kind === 'create',
        step.map?.map(m => m.into)
      );
    }
  }
  for (const item of draft.batch?.changes ?? []) {
    if (item.action === 'update') update(item.id, item.values);
    write(item.values, item.action === 'create');
  }
  return areas.finish();
}

// Each reviewed participant uses a native role as well as an account. New
// grants matter too. Silently adding a role must not extend a prior consent.
function matches(
  person: Person,
  binding: Enrollment['policy']['bindings'][number]
) {
  return binding.native === person.native || binding.accountId === person.id;
}

export function approvalExpiry(
  rights: RecordRights,
  inputs: AuthorizationInputs
) {
  const person = inputs.people.find(
    item => item.id === rights.identity.accountId
  );
  if (!person) return 0;
  const { policy } = rights.enrollment;
  const now = Date.now();
  let deadline = Infinity;
  const check = (bindings: Enrollment['policy']['bindings']) => {
    for (const binding of bindings)
      if (
        matches(person, binding) &&
        binding.expiresAt &&
        binding.expiresAt > now
      )
        deadline = Math.min(deadline, binding.expiresAt);
  };
  check(policy.bindings);
  for (const scope of policy.scopes ?? []) {
    if (
      inputs.targets.some(
        t => t.scopes === 'all' || t.scopes.includes(scope.key)
      )
    )
      check(scope.bindings);
  }
  return deadline;
}

function byKey(a: { key: string }, b: { key: string }) {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

// Build a policy view containing only record access facts. Delegation,
// counter display, retention, caches and resource budgets do not grant any
// additional writes. Their separate checks still use the current policy.
function facts(
  enrollment: Enrollment,
  inputs: AuthorizationInputs,
  directory?: ScopeDirectory
) {
  const { policy } = enrollment;
  const relevant = (b: Enrollment['policy']['bindings'][number]) =>
    inputs.people.some(p => matches(p, b));
  const bindings = policy.bindings.filter(relevant);
  const roles = policy.roles.filter(r => bindings.some(b => b.role === r.key));
  const scopes = new Map(policy.scopes?.map(scope => [scope.key, scope]));
  const targets = inputs.targets.map(({ type, scopes: keys }) => {
    const selected =
      keys === 'all'
        ? [...scopes.values()].sort(byKey)
        : keys.map(key => scopes.get(key));
    const areas = selected.flatMap(scope => {
      if (!scope) return [];
      const local = scope.bindings.filter(
        b => relevant(b) && roles.some(r => r.key === b.role)
      );
      if (keys === 'all' && !local.length) return [];
      return [
        {
          key: scope.key,
          bindings: local,
          rules: scope.policies?.find(r => r.type === type)?.rules,
          choices: (scope.choices ?? [])
            .filter(c => c.type === type)
            .sort((a, b) => (a.field < b.field ? -1 : 1))
            .map(c => ({
              field: c.field,
              options: c.options
                .map(o => [o.id, !!o.retired])
                .sort(([a], [b]) => (a < b ? -1 : 1)),
            })),
        },
      ];
    });
    return {
      type,
      spec: enrollment.definitions.find(d => d.type === type),
      areas,
      restrictions: policy.restrictions.filter(rule => {
        if (rule.type !== type) return false;
        // An ancestor restriction also applies to every descendant in its
        // inherited scope. Omit only a row proven to be in another scope.
        // Missing and future rows, global rules and dynamic inputs stay bound.
        if (!rule.record || keys === 'all' || !keys.length) return true;
        const key = directory?.resolve(type, rule.record)?.key;
        return !key || keys.includes(key);
      }),
    };
  });
  return { bindings, roles, targets };
}

export function unchangedInputs(
  old: Enrollment,
  next: Enrollment,
  value: unknown,
  directory?: ScopeDirectory
) {
  const parsed = authorizationInputs.safeParse(value);
  if (!parsed.success || !matchesLocations(directory, parsed.data))
    return false;
  const inputs = parsed.data;
  if (
    inputs.targets.some(
      t =>
        !old.definitions.some(d => d.type === t.type) ||
        !next.definitions.some(d => d.type === t.type)
    )
  )
    return false;
  return isDeepStrictEqual(
    facts(old, inputs, directory),
    facts(next, inputs, directory)
  );
}
