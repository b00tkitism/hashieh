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

  can(action: RecordAction, id?: string, field?: string) {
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
    const rules = this.rules.filter(
      r => (!r.record || r.record === id) && (!r.field || r.field === field)
    );
    return [...roles].some(role => rules.every(r => r.roles.includes(role)));
  }

  /** Finite row exceptions can be pushed into the query before LIMIT/count. */
  excluded(action: RecordAction = 'view', field?: string) {
    const cacheKey = action + '.' + (field ?? '');
    const cached = this.exclusions.get(cacheKey);
    if (cached) return cached;
    const excluded = [
      ...new Set(
        this.rules.flatMap(r =>
          r.record && !this.can(action, r.record, field) ? [r.record] : []
        )
      ),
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
    if (this.excluded().length || this.excluded(action).length)
      delete projected.sequence;
    return { status: 'ok', record: projected };
  }

  writable(action: 'create' | 'change', id: string, keys: string[]) {
    if (!this.can('view', id) || !this.can(action, id)) return false;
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
        !this.can('view', id, rule.field) ||
        (rule.kind === 'requiredIf' && !this.can('view', id, rule.when))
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
        this.can('view', id, key) &&
        this.can(action, id, key) &&
        (!field.unique ||
          (!this.excluded('view', key).length &&
            this.can('view', undefined, key)))
      );
    });
  }
}
