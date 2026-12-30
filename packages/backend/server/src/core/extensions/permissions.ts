import type { AccessScope } from '@affine/realtime/record-scope-policy';
import {
  type Enrollment,
  permits,
  type RecordAccess,
  type RecordAction,
  type RecordData,
  type RecordIdentity,
  type RecordPolicy,
  type RecordResult,
  type RecordType,
  type RecordValues,
} from '@affine/realtime/records';

import type { ScopeDirectory } from './record-scopes';

export const forbidden = {
  status: 'error',
  code: 'permission_denied',
} as const;
export const unavailable = { status: 'error', code: 'unavailable' } as const;
export const stale = { status: 'error', code: 'stale' } as const;
export const version = { status: 'error', code: 'version' } as const;
export const limit = { status: 'error', code: 'limit' } as const;

export type WorkspaceAccess = {
  role: RecordAccess;
  generation: bigint;
  guest: boolean;
  scopes?: ScopeDirectory;
  background?: boolean;
};

// Exact workspace role bindings. A named account still needs native access.
// A single role must survive every matching ancestor. No allow rule at a
// leaf can repair an upstream denial. An empty role list means deny all.
export class RecordRights {
  readonly role: RecordAccess;
  readonly until: number;
  private readonly actions = new Map<RecordAction, Set<string>>();
  private readonly rules: RecordPolicy['restrictions'];
  private readonly types = new Map<string, RecordRights>();
  private readonly exclusions = new Map<string, readonly string[]>();
  private readonly memberships = new Map<string, Set<string>>();
  private readonly scopedRoles = new Set<string>();
  private readonly scopes = new Map<string, AccessScope>();
  private seen = -1;

  constructor(
    readonly identity: RecordIdentity,
    readonly access: WorkspaceAccess,
    readonly enrollment: Enrollment,
    readonly schema: RecordType,
    private readonly now = Date.now()
  ) {
    this.role = access.role;
    const { policy } = enrollment;
    this.rules = policy.restrictions.filter(rule => rule.type === schema.type);
    let deadline = Infinity;
    if (policy.enabled)
      for (const b of policy.bindings) {
        if (b.accountId !== identity.accountId && b.native !== this.role)
          continue;
        if (access.guest && (!b.accountId || !b.expiresAt)) continue;
        if (b.expiresAt && b.expiresAt <= now) continue;
        deadline = Math.min(deadline, b.expiresAt ?? Infinity);
        const role = policy.roles.find(r => r.key === b.role);
        for (const action of role?.actions ?? []) {
          const set = this.actions.get(action) ?? new Set<string>();
          set.add(b.role);
          this.actions.set(action, set);
        }
      }
    // Scope membership narrows release bindings. Each scope role must be
    // held by this identity under BOTH the release and the runtime scope.
    for (const scope of policy.scopes ?? []) {
      const roles = new Set<string>();
      for (const b of scope.bindings) {
        if (b.accountId !== identity.accountId && b.native !== this.role)
          continue;
        if (access.guest && (!b.accountId || !b.expiresAt)) continue;
        if (b.expiresAt && b.expiresAt <= now) continue;
        deadline = Math.min(deadline, b.expiresAt ?? Infinity);
        roles.add(b.role);
        this.scopedRoles.add(b.role);
      }
      this.scopes.set(scope.key, scope);
      if (roles.size) this.memberships.set(scope.key, roles);
    }
    this.until = deadline;
  }

  related(type: string) {
    if (type === this.schema.type) return this;
    let rights = this.types.get(type);
    if (!rights) {
      const target = this.enrollment.definitions.find(t => t.type === type);
      if (!target) throw new Error('Undefined record type');
      rights = new RecordRights(
        this.identity,
        this.access,
        this.enrollment,
        target,
        this.now
      );
      this.types.set(type, rights);
    }
    return rights;
  }

  /** A readable field cannot grant access to a protected target. */
  canSeeValue(
    key: string,
    values: RecordValues,
    action: RecordAction = 'view'
  ) {
    const target = this.schema.fields.find(f => f.key === key)?.targetType;
    if (!target) return true;
    const value = values[key];
    return this.related(target).can(
      action,
      typeof value === 'string' ? value : undefined
    );
  }

  can(action: RecordAction, id?: string, field?: string, onlyRole?: string) {
    if (!permits(this.role, this.schema.read)) return false;
    if (action === 'administer' && this.role !== 'admin') return false;
    if (
      !['view', 'export', 'history'].includes(action) &&
      this.role === 'viewer'
    )
      return false;
    if (
      ['create', 'change', 'delete'].includes(action) &&
      !permits(this.role, this.schema.write ?? 'editor')
    )
      return false;
    if (field) {
      const spec = this.schema.fields.find(f => f.key === field);
      if (!spec || !permits(this.role, spec.read)) return false;
      if (
        (action === 'create' || action === 'change' || action === 'delete') &&
        !permits(this.role, spec.write ?? this.schema.write ?? 'editor')
      )
        return false;
    }
    const roles = this.actions.get(action);
    if (!roles?.size) return false;
    const binding =
      this.schema.scope && id
        ? this.access.scopes?.resolve(this.schema.type, id)
        : undefined;
    if (this.schema.scope && id && !binding) return false;
    const rules = this.rules.filter(
      r =>
        (!r.record || r.record === id || binding?.path.includes(r.record)) &&
        (!r.field || r.field === field)
    );
    return [...roles].some(
      role =>
        (onlyRole === undefined || role === onlyRole) &&
        (!this.schema.scope ||
          (binding
            ? this.memberships.get(binding.key)?.has(role)
            : this.scopedRoles.has(role))) &&
        rules.every(r => r.roles.includes(role))
    );
  }

  /** For flat lists each queried field needs a surviving role in the
   * same scope. Different fields may be granted by different roles, as
   * in can() for a concrete row. Row-specific exceptions need the directory. */
  readableScopes(fields: readonly string[]) {
    if (
      !this.schema.scope ||
      this.schema.scope.inherit ||
      this.rules.some(rule => rule.record)
    )
      return;
    return [...this.memberships].flatMap(([key, roles]) =>
      [undefined, ...fields].every(field =>
        [...roles].some(role => this.can('view', undefined, field, role))
      )
        ? [key]
        : []
    );
  }

  /** Metadata is scoped independently of any particular row. Check one
   * role against both this scope and the ordinary release/field rules. */
  inScope(key: string, field?: string, action: RecordAction = 'view') {
    if (!this.schema.scope) return false;
    for (const role of this.memberships.get(key) ?? []) {
      if (
        this.can('view', undefined, this.schema.scope.field, role) &&
        this.can('view', undefined, field, role) &&
        this.can(action, undefined, field, role)
      )
        return true;
    }
    return false;
  }

  scopeForRecord(id: string) {
    const key = this.scopeKey(id);
    return key ? this.scopes.get(key) : undefined;
  }

  /** For historical reads, deny access when a scoped record no longer exists. */
  activeIds(): readonly string[] | undefined {
    return this.schema.scope
      ? (this.access.scopes?.ids(this.schema.type) ?? [])
      : undefined;
  }

  scopeKey(id: string) {
    return this.access.scopes?.resolve(this.schema.type, id)?.key;
  }

  // Changing parentage can publish every descendant. Both original and
  // destination policies must allow moving every member of that subtree.
  proposed(row: Pick<RecordData, 'id' | 'values'>): RecordRights | undefined {
    if (!this.schema.scope) return this;
    const directory = this.access.scopes;
    const candidate = directory?.propose(this.schema, row);
    if (!candidate || !directory) return;
    if (candidate.next === directory) return this;
    const next = new RecordRights(
      this.identity,
      { ...this.access, scopes: candidate.next },
      this.enrollment,
      this.schema,
      this.now
    );
    for (const id of candidate.affected) {
      if (!next.can('view', id)) return;
      if (!directory.has(this.schema.type, id)) continue;
      for (const access of [this, next]) {
        if (
          !access.can('view', id) ||
          !access.can('change', id) ||
          !access.can('share', id)
        )
          return;
        // A caller cannot republish fields that it cannot inspect.
        if (this.schema.fields.some(f => !access.can('view', id, f.key)))
          return;
      }
    }
    return next;
  }

  /** Finite row exceptions can be pushed into the query before LIMIT/count. */
  excluded(action: RecordAction = 'view', field?: string) {
    const generation = this.access.scopes?.revision ?? 0;
    if (this.seen !== generation) {
      this.exclusions.clear();
      this.seen = generation;
    }
    const cacheKey = action + '.' + (field ?? '');
    const cached = this.exclusions.get(cacheKey);
    if (cached) return cached;
    const ids =
      this.activeIds() ?? this.rules.flatMap(r => (r.record ? [r.record] : []));
    const excluded = [
      ...new Set(ids.filter(id => !this.can(action, id, field))),
    ];
    this.exclusions.set(cacheKey, excluded);
    return excluded;
  }

  visible(record: RecordData, action: RecordAction = 'view'): RecordResult {
    if (!this.can('view', record.id) || !this.can(action, record.id))
      return forbidden;
    const values: RecordData['values'] = {};
    for (const key of Object.keys(record.values))
      if (
        this.can('view', record.id, key) &&
        this.can(action, record.id, key) &&
        this.canSeeValue(key, record.values) &&
        this.canSeeValue(key, record.values, action)
      )
        values[key] = record.values[key];
    const projected = { ...record, values };
    delete projected.counters;
    // A counter may reveal earlier activity. Explicit grants reveal only
    // individual assigned values in the issuing scope, never a sequence
    // head. Keep the restrictive administrator default and omit exports.
    const { scope, type } = this.schema;
    if (
      scope?.counters &&
      action === 'view' &&
      !this.access.guest &&
      this.can('view', record.id, scope.field)
    ) {
      const issued = this.access.scopes?.original(type, record.id);
      const policy = this.scopeForRecord(record.id);
      if (issued && policy && issued.scope === policy.key) {
        if (
          this.can('administer', record.id) &&
          this.can('history', record.id) &&
          !this.rules.some(r => r.record)
        ) {
          projected.counters = { ...issued.numbers };
        } else {
          for (const grant of policy.counterReaders ?? []) {
            if (
              grant.type !== type ||
              !Object.hasOwn(issued.numbers, grant.counter)
            )
              continue;
            if (
              grant.roles.some(
                role =>
                  this.can('view', record.id, undefined, role) &&
                  this.can('view', record.id, scope.field, role)
              )
            ) {
              (projected.counters ??= {})[grant.counter] =
                issued.numbers[grant.counter];
            }
          }
        }
      }
    }
    if (
      this.schema.scope ||
      this.excluded().length ||
      this.excluded(action).length
    )
      delete projected.sequence;
    return { status: 'ok', record: projected };
  }

  writable(action: 'create' | 'change', id: string, keys: string[]) {
    // A new identity has no scope until its complete proposed values are
    // available. This is only preflight. The write path checks the full row.
    const subject =
      action === 'create' &&
      this.schema.scope &&
      !this.access.scopes?.has(this.schema.type, id)
        ? undefined
        : id;
    if (!this.can('view', subject) || !this.can(action, subject)) return false;
    // Do not turn a global uniqueness constraint into a way to test for a
    // hidden record. Only principals who can inspect the whole index may
    // offer a value for a unique field.
    for (const rule of this.schema.checks?.rules ?? []) {
      if (rule.kind === 'requiredIf') {
        const type = this.schema.fields.find(
          f => f.key === rule.field
        )?.targetType;
        if (
          type &&
          (!this.related(type).can('view') ||
            this.related(type).excluded().length)
        )
          return false;
      }
      if (rule.kind === 'related') {
        const type = this.schema.fields.find(
          f => f.key === rule.field
        )?.targetType;
        if (!type) return false;
        const target = this.related(type);
        if (
          !target.can('view', undefined, rule.targetField) ||
          target.excluded('view', rule.targetField).length > 0
        )
          return false;
      }
      if (
        !this.can('view', subject, rule.field) ||
        (rule.kind === 'requiredIf' && !this.can('view', subject, rule.when))
      )
        return false;
    }
    const required =
      action === 'create'
        ? this.schema.fields.filter(f => f.required).map(f => f.key)
        : [];
    return [...new Set([...keys, ...required])].every(key => {
      const field = this.schema.fields.find(f => f.key === key);
      if (!field) return true; // generic validator reports unknown fields
      return (
        this.can('view', subject, key) &&
        this.can(action, subject, key) &&
        (!field.unique ||
          (!this.excluded('view', key).length &&
            this.can('view', undefined, key)))
      );
    });
  }
}
