import { z } from 'zod';

import { recordKey } from './record-key';
import { validPolicies } from './record-policy-rules';
import { quotaMax, recordQuota, retentionReview } from './record-quota';
import {
  accessScope,
  choiceInput,
  choicePage,
  membersInput,
  membersPage,
  nativeAccess,
  recordBinding,
  scopeAccount,
  scopePreview,
  scopeReceipt,
  scopeRevision,
  scopeUpdate,
  validScopeDefinitions,
  validScopes,
} from './record-scope-policy';

const entity = scopeAccount;
export const extensionName = z
  .string()
  .max(160)
  .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/)
  .refine(id => id !== 'index.json' && id !== 'revision.json');
export { recordKey };
export const recordId = scopeRevision;
const access = nativeAccess;
const editAccess = z.enum(['editor', 'admin']);
export type RecordAccess = z.infer<typeof access>;
const rank = { viewer: 0, editor: 1, admin: 2 };
export const permits = (
  actor: RecordAccess,
  required: RecordAccess = 'viewer'
) => rank[actor] >= rank[required];

const field = z
  .object({
    key: recordKey,
    kind: z.enum([
      'text',
      'number',
      'boolean',
      'date',
      'choice',
      'choices',
      'url',
      'duration',
      'attachment',
      'reference',
    ]),
    required: z.boolean().optional(),
    unique: z.boolean().optional(),
    targetType: recordKey.optional(),
    options: z.array(recordKey).min(1).max(64).optional(),
    runtimeChoices: z.literal(true).optional(),
    custom: z
      .object({
        label: z
          .string()
          .trim()
          .min(1)
          .max(96)
          .refine(
            text =>
              !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
                text
              )
          ),
        retired: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    read: access.optional(),
    write: editAccess.optional(),
  })
  .strict()
  .refine(item => {
    const choices = item.kind === 'choice' || item.kind === 'choices';
    return (
      (!item.custom ||
        (!item.required &&
          !item.unique &&
          !item.runtimeChoices &&
          item.kind !== 'attachment')) &&
      choices === !!item.options &&
      (!item.runtimeChoices || item.kind === 'choice') &&
      (item.kind === 'reference') === !!item.targetType &&
      !(item.kind === 'reference' && item.unique) &&
      (!item.options || new Set(item.options).size === item.options.length) &&
      (!item.unique || (item.kind !== 'choices' && item.kind !== 'attachment'))
    );
  });
export type RecordField = z.infer<typeof field>;
const transition = z
  .object({
    kind: z.literal('transition'),
    field: recordKey,
    initial: z.array(recordKey).min(1).max(64),
    edges: z
      .array(
        z
          .object({
            from: recordKey,
            to: recordKey,
            role: editAccess.optional(),
          })
          .strict()
      )
      .max(128),
  })
  .strict();
const conditional = z
  .object({
    kind: z.literal('requiredIf'),
    field: recordKey,
    when: recordKey,
    equals: z.union([z.boolean(), recordKey]),
  })
  .strict();
const targetCondition = z
  .object({
    kind: z.literal('related'),
    field: recordKey,
    targetField: recordKey,
    oneOf: z.array(recordKey).min(1).max(64),
  })
  .strict();
const rule = z.discriminatedUnion('kind', [
  transition,
  conditional,
  targetCondition,
]);
export type RecordRule = z.infer<typeof rule>;
const checks = z
  .object({ version: z.literal(1), rules: z.array(rule).min(1).max(32) })
  .strict();
function soundRules(fields: RecordField[], rules: RecordRule[]) {
  const seen = new Set<string>();
  for (const r of rules) {
    const target = fields.find(f => f.key === r.field);
    const key = r.kind + '.' + r.field;
    if (!target || seen.has(key)) return false;
    seen.add(key);
    if (r.kind === 'transition') {
      const allowed = new Set(target.options);
      if (
        !target.required ||
        target.kind !== 'choice' ||
        target.runtimeChoices ||
        new Set(r.initial).size !== r.initial.length ||
        r.initial.some(v => !allowed.has(v)) ||
        new Set(r.edges.map(e => e.from + '.' + e.to)).size !==
          r.edges.length ||
        r.edges.some(
          e => e.from === e.to || !allowed.has(e.from) || !allowed.has(e.to)
        )
      )
        return false;
    } else if (r.kind === 'related') {
      if (
        target.kind !== 'reference' ||
        new Set(r.oneOf).size !== r.oneOf.length
      )
        return false;
    } else {
      const when = fields.find(f => f.key === r.when);
      if (
        !when ||
        when.key === target.key ||
        (when.kind === 'boolean'
          ? typeof r.equals !== 'boolean'
          : when.kind !== 'choice' ||
            typeof r.equals !== 'string' ||
            !when.options?.includes(r.equals))
      )
        return false;
    }
  }
  return true;
}
const endpointKind = z.enum(['record', 'note', 'block']);
export const relationship = z
  .object({
    key: recordKey,
    from: endpointKind,
    to: endpointKind,
    fromType: recordKey.optional(),
    toType: recordKey.optional(),
    cardinality: z.enum(['one-to-many', 'many-to-many']),
  })
  .strict()
  .refine(
    edge =>
      (edge.from === 'record') === (edge.fromType !== undefined) &&
      (edge.to === 'record') === (edge.toType !== undefined)
  );
export type Relationship = z.infer<typeof relationship>;

export const recordType = z
  .object({
    type: recordKey,
    version: z.number().int().min(1).max(1_000_000),
    sequence: z.boolean().optional(),
    customizable: z.literal(true).optional(),
    scope: z
      .object({
        field: recordKey,
        inherit: z.boolean().optional(),
        counters: z
          .array(
            z
              .object({
                key: recordKey,
                maximum: z.number().int().min(1).max(1_000_000).optional(),
              })
              .strict()
          )
          .min(1)
          .max(4)
          .refine(
            items => new Set(items.map(item => item.key)).size === items.length
          )
          .optional(),
      })
      .strict()
      .optional(),
    read: access.optional(),
    write: editAccess.optional(),
    fields: z.array(field).min(1).max(32),
    hierarchy: z
      .object({ parent: recordKey, order: recordKey })
      .strict()
      .optional(),
    relationships: z.array(relationship).min(1).max(16).optional(),
    checks: checks.optional(),
  })
  .strict()
  .refine(spec => {
    const edit = spec.write ?? 'editor';
    const first = spec.fields.findIndex(f => f.custom);
    if (
      first >= 0 &&
      (!spec.customizable ||
        first === 0 ||
        spec.fields.slice(first).some(f => !f.custom))
    )
      return false;
    if (
      spec.relationships &&
      new Set(spec.relationships.map(r => r.key)).size !==
        spec.relationships.length
    )
      return false;
    if (spec.scope) {
      const field = spec.fields.find(f => f.key === spec.scope?.field);
      if (
        field?.kind !== 'text' ||
        field.unique ||
        (spec.scope.inherit
          ? !spec.hierarchy || field.required
          : !field.required)
      )
        return false;
    }
    if (spec.hierarchy) {
      const { parent, order } = spec.hierarchy;
      const link = spec.fields.find(f => f.key === parent);
      const rank = spec.fields.find(f => f.key === order);
      if (
        link?.kind !== 'reference' ||
        link.targetType !== spec.type ||
        link.required ||
        link.unique ||
        rank?.kind !== 'number' ||
        !rank.required ||
        rank.unique
      )
        return false;
    }
    return (
      permits(edit, spec.read) &&
      soundRules(spec.fields, spec.checks?.rules ?? []) &&
      new Set(spec.fields.map(f => f.key)).size === spec.fields.length &&
      spec.fields.every(
        f =>
          (!f.runtimeChoices || !!spec.scope) &&
          permits(f.write ?? edit, f.read) &&
          (!f.required || permits(edit, f.write ?? edit))
      )
    );
  });
export type RecordType = z.infer<typeof recordType>;

/** Only optional workspace-defined fields can follow the registered ones.
 * Label, order and retirement are part of the reviewed schema version. */
export function isCustomField(
  item: RecordType['fields'][number]
): item is RecordType['fields'][number] & {
  kind: Exclude<RecordType['fields'][number]['kind'], 'attachment'>;
  custom: { label: string; retired?: true };
  required?: false;
  unique?: false;
  runtimeChoices?: never;
} {
  return (
    !!item.custom &&
    item.kind !== 'attachment' &&
    !item.required &&
    !item.unique &&
    !item.runtimeChoices
  );
}
export const customFields = z
  .object({
    type: recordKey,
    version: z.number().int().min(1).max(1_000_000),
    fields: z.array(field.refine(isCustomField)).max(31),
  })
  .strict();
const text = z
  .string()
  .max(4096)
  .refine(s => !/[\0\ud800-\udfff]/u.test(s));
const number = z
  .number()
  .finite()
  .min(Number.MIN_SAFE_INTEGER)
  .max(Number.MAX_SAFE_INTEGER);
const cell = z.union([
  text,
  number,
  z.boolean(),
  z.array(recordKey).min(1).max(64),
]);
export type RecordCell = z.infer<typeof cell>;
export const recordValues = z.record(recordKey, cell);
export type RecordValues = z.infer<typeof recordValues>;
export const dataOfRecord = z
  .object({
    id: recordId,
    type: recordKey,
    version: recordId,
    schemaVersion: z.number().int().min(1),
    createdBy: entity.optional(),
    updatedBy: entity.optional(),
    createdAt: z.number().int().nonnegative().safe().optional(),
    updatedAt: z.number().int().nonnegative().safe().optional(),
    sequence: z.number().int().safe().positive().optional(),
    counters: z
      .record(recordKey, z.number().int().positive().max(1_000_000))
      .refine(v => Object.keys(v).length > 0 && Object.keys(v).length <= 4)
      .optional(),
    values: recordValues,
  })
  .strict();
export type RecordData = z.infer<typeof dataOfRecord>;
export const recordIssue = z
  .object({
    field: recordKey,
    code: z.enum([
      'required',
      'unknown',
      'type',
      'choice',
      'duplicate',
      'transition',
      'reference',
      'cycle',
      'condition',
      'retired',
      'approval',
      'limit',
    ]),
  })
  .strict();
export type RecordIssue = z.infer<typeof recordIssue>;
// No nested JSON values or arbitrarily long choice lists on this channel.
export function boundedValues(v: unknown) {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== null && proto !== Object.prototype) return false;
  const keys = Object.keys(v);
  if (keys.length > 32) return false;
  return keys.every(k => {
    const prop = Object.getOwnPropertyDescriptor(v, k);
    if (!prop || !('value' in prop)) return false;
    const value: unknown = prop.value;
    return (
      recordKey.safeParse(k).success &&
      (value === null ||
        (typeof value === 'string' && value.length <= 4096) ||
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'boolean' ||
        (Array.isArray(value) &&
          value.length <= 64 &&
          Object.keys(value).length === value.length &&
          value.every(id => typeof id === 'string' && id.length <= 48)))
    );
  });
}
const changes = z.custom<Record<string, unknown>>(boundedValues);
export const recordPatch = z
  .object({
    id: recordId,
    values: changes,
    expected: recordId.optional(),
  })
  .strict();
export type RecordPatch = z.infer<typeof recordPatch>;
export const recordTask = z.discriminatedUnion('action', [
  z.object({ action: z.literal('prepare'), schema: recordType }).strict(),
  z
    .object({
      action: z.literal('get'),
      id: recordId,
      // Time-bound a proposed relationship when retaining its target for review.
      reviewTarget: z.literal(true).optional(),
      // Require fresh visibility and write scope for a reviewed comparison,
      // including absent and explicitly cleared fields.
      writable: z
        .object({
          operation: z.enum(['create', 'change']),
          proposal: z
            .object({ values: changes, expected: recordId.optional() })
            .strict()
            .optional(),
          fields: z
            .array(recordKey)
            .max(32)
            .refine(keys => new Set(keys).size === keys.length),
        })
        .strict()
        .refine(
          probe => probe.operation === 'create' || probe.fields.length > 0
        )
        .refine(
          p =>
            !p.proposal ||
            (p.fields.length === Object.keys(p.proposal.values).length &&
              p.fields.every(k => Object.hasOwn(p.proposal?.values ?? {}, k)) &&
              (p.operation === 'change') === !!p.proposal.expected)
        )
        .optional(),
    })
    .strict(),
  z.object({ action: z.literal('save'), patch: recordPatch }).strict(),
]);
export const recordIdentity = z
  .object({
    protocol: z.literal(1),
    workspaceId: entity,
    accountId: entity,
    extensionId: extensionName,
    packageVersion: z
      .string()
      .max(128)
      .regex(/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/),
    packageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();
export type RecordIdentity = z.infer<typeof recordIdentity>;
export const recordAuthority = z
  .object({
    enrollmentId: recordId,
    policyVersion: recordId,
  })
  .strict();
export type RecordAuthority = z.infer<typeof recordAuthority>;
export const recordLease = recordAuthority.extend({ leaseId: recordId });
export const recordAction = z.enum([
  'view',
  'create',
  'change',
  'delete',
  'share',
  'export',
  'approve',
  'administer',
  'notify',
  'automate',
  'history',
]);
export type RecordAction = z.infer<typeof recordAction>;
// Exactly one account or native role per binding. Even named guests must
// have current membership and native permission to use this workspace.
const binding = recordBinding;
const restriction = z
  .object({
    type: recordKey,
    record: recordId.optional(),
    field: recordKey.optional(),
    roles: z.array(recordKey).max(16),
  })
  .strict();
export const recordPolicy = z
  .object({
    enabled: z.boolean(),
    roles: z
      .array(
        z
          .object({
            key: recordKey,
            actions: z
              .array(recordAction)
              .min(1)
              .max(recordAction.options.length),
          })
          .strict()
      )
      .max(16),
    bindings: z.array(binding).max(128),
    restrictions: z.array(restriction).max(256),
    limits: recordQuota.optional(),
    offline: z
      .array(
        z
          .object({
            type: recordKey,
            fields: z
              .array(recordKey)
              .min(1)
              .max(32)
              .refine(a => new Set(a).size === a.length),
            seconds: z.number().int().min(1).max(900),
            persistent: z.boolean().optional(),
          })
          .strict()
      )
      .max(32)
      .refine(a => new Set(a.map(i => i.type)).size === a.length)
      .optional(),
    scopes: z.array(accessScope).max(quotaMax.scopes).optional(),
  })
  .strict()
  .refine(p => {
    const roles = new Set(p.roles.map(r => r.key));
    return (
      roles.size === p.roles.length &&
      validScopes(p.scopes ?? [], p.roles) &&
      p.bindings.every(b => roles.has(b.role)) &&
      p.restrictions.every(rule => rule.roles.every(role => roles.has(role))) &&
      p.roles.every(r => new Set(r.actions).size === r.actions.length) &&
      new Set(p.restrictions.map(r => [r.type, r.record, r.field].join('.')))
        .size === p.restrictions.length
    );
  });
export type RecordPolicy = z.infer<typeof recordPolicy>;
export function validDefinitions(items: RecordType[]) {
  const specs = new Map(items.map(item => [item.type, item]));
  return (
    specs.size === items.length &&
    items.every(item =>
      (item.relationships ?? []).every(
        edge =>
          (!edge.fromType || specs.has(edge.fromType)) &&
          (!edge.toType || specs.has(edge.toType))
      )
    ) &&
    items.every(item =>
      item.fields.every(f => {
        if (!f.targetType) return true;
        const target = specs.get(f.targetType);
        if (!target) return false;
        const rule = item.checks?.rules.find(
          r => r.field === f.key && r.kind === 'related'
        );
        if (!rule || rule.kind !== 'related') return true;
        const field = target.fields.find(k => k.key === rule.targetField);
        return (
          field?.kind === 'choice' &&
          rule.oneOf.every(v => field.options?.includes(v))
        );
      })
    )
  );
}
export const recordDefinitions = z
  .array(recordType)
  .min(1)
  .max(32)
  .refine(validDefinitions);
export const enrollment = recordAuthority.extend({
  packageVersion: recordIdentity.shape.packageVersion,
  packageDigest: recordIdentity.shape.packageDigest,
  definitions: recordDefinitions,
  policy: recordPolicy,
  approvedBy: entity,
  approvedAt: z.number().int().safe().nonnegative(),
});
export type Enrollment = z.infer<typeof enrollment>;
export const policyRequest = recordIdentity
  .extend({
    task: z.discriminatedUnion('action', [
      z.object({ action: z.literal('inspect') }).strict(),
      membersInput.extend({ action: z.literal('scope-members') }),
      scopeUpdate.extend({ action: z.literal('scope-update') }),
      choiceInput.extend({ action: z.literal('choice-values') }),
      z
        .object({ action: z.literal('policy-revision'), revision: recordId })
        .strict(),
      z.object({ action: z.literal('connect'), schema: recordType }).strict(),
      z.object({ action: z.literal('fields'), schema: recordType }).strict(),
      z
        .object({
          action: z.literal('authorize'),
          expected: recordId.nullable(),
          policy: recordPolicy,
          definitions: recordDefinitions,
        })
        .strict(),
    ]),
  })
  .refine(({ task }) => {
    if (task.action === 'scope-update')
      return (
        new TextEncoder().encode(JSON.stringify(task)).length <= 512 * 1024
      );
    if (task.action !== 'authorize') return true;
    const types = new Map(task.definitions.map(d => [d.type, d]));
    return (
      new TextEncoder().encode(JSON.stringify(task)).length <= 512 * 1024 &&
      (task.policy.scopes ?? []).every(
        s =>
          validScopeDefinitions(s, types) &&
          validPolicies(
            s.policies,
            types,
            task.policy.roles,
            validRecordValue,
            s.choices
          )
      ) &&
      (task.policy.offline ?? []).every(rule => {
        const type = types.get(rule.type);
        return (
          type &&
          rule.fields.every(key => {
            const field = type.fields.find(f => f.key === key);
            return (
              field &&
              key !== type.scope?.field &&
              !['reference', 'attachment', 'choices'].includes(field.kind)
            );
          })
        );
      }) &&
      task.policy.restrictions.every(r => {
        const spec = types.get(r.type);
        return spec && (!r.field || spec.fields.some(f => f.key === r.field));
      })
    );
  });
export type PolicyRequest = z.infer<typeof policyRequest>;
export const recordReview = z
  .object({ connectionId: entity, decisionId: recordId })
  .strict();
export type RecordReview = z.infer<typeof recordReview>;
export const policyApply = z
  .object({ request: policyRequest, review: recordReview })
  .strict()
  .refine(
    ({ request }) =>
      request.task.action === 'authorize' ||
      request.task.action === 'scope-update'
  );
export type PolicyApply = z.infer<typeof policyApply>;
export const policyReply = recordIdentity.extend({
  result: z.discriminatedUnion('status', [
    z
      .object({ status: z.literal('scope-members'), page: membersPage })
      .strict(),
    z.object({ status: z.literal('choice-values'), page: choicePage }).strict(),
    z.object({ status: z.literal('fields'), definition: recordType }).strict(),
    z
      .object({
        status: z.literal('scope-review'),
        preview: scopePreview,
        review: recordReview,
      })
      .strict(),
    z
      .object({ status: z.literal('scope-saved'), receipt: scopeReceipt })
      .strict(),
    z
      .object({
        status: z.literal('revision'),
        current: enrollment.nullable(),
        previous: recordId.nullable(),
      })
      .strict(),
    z
      .object({ status: z.literal('policy'), current: enrollment.nullable() })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        current: enrollment.nullable(),
        review: recordReview,
        retention: retentionReview.optional(),
      })
      .strict(),
    z
      .object({ status: z.literal('connected'), authority: recordLease })
      .strict(),
    z
      .object({
        status: z.literal('error'),
        code: z.enum([
          'permission_denied',
          'version',
          'conflict',
          'stale',
          'limit',
          'unavailable',
        ]),
      })
      .strict(),
  ]),
});
export type PolicyReply = z.infer<typeof policyReply>;
export const recordScope = recordIdentity.extend({
  type: recordKey,
  version: z.number().int().min(1).max(1_000_000),
  authority: recordLease,
});
export const recordRequest = recordScope
  .extend({ task: recordTask })
  .refine(
    req =>
      req.task.action !== 'prepare' ||
      (req.task.schema.type === req.type &&
        req.task.schema.version === req.version)
  );
export type RecordRequest = z.infer<typeof recordRequest>;
export const recordErrorCode = z.enum([
  'not_found',
  'permission_denied',
  'conflict',
  'stale',
  'version',
  'invalid',
  'limit',
  'unavailable',
]);
export const recordResult = z.discriminatedUnion('status', [
  z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
  z.object({ status: z.literal('ready') }).strict(),
  z
    .object({
      status: z.literal('invalid'),
      issues: z.array(recordIssue).min(1).max(64),
    })
    .strict(),
  z.object({ status: z.literal('ok'), record: dataOfRecord }).strict(),
]);
export type RecordResult = z.infer<typeof recordResult>;
export const recordReply = recordScope
  .extend({
    result: recordResult,
    /** Upper bound for an authorized comparison when an effective role
     * expires. The client also deducts the round-trip duration. */
    reviewMs: z.number().int().min(0).max(300000).optional(),
  })
  .refine(
    res =>
      res.result.status !== 'ok' ||
      (res.result.record.type === res.type &&
        res.result.record.schemaVersion === res.version)
  );
export type RecordReply = z.infer<typeof recordReply>;

export function validRecordValue(field: RecordField, value: RecordCell) {
  switch (field.kind) {
    case 'reference':
      return recordId.safeParse(value).success;
    case 'attachment':
      return recordId.safeParse(value).success;
    case 'text':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number';
    case 'boolean':
      return typeof value === 'boolean';
    case 'date':
      return (
        typeof value === 'string' &&
        /^\d{4}-\d\d-\d\d$/.test(value) &&
        value >= '0001-01-01' &&
        new Date(value + 'T00:00:00Z').toJSON()?.slice(0, 10) === value
      );
    case 'duration':
      return (
        typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      );
    case 'url': {
      if (
        typeof value !== 'string' ||
        value.length > 2048 ||
        !/^https?:\/\/[^/\\\s]/i.test(value) ||
        /[\s\\\p{Cc}\p{Bidi_Control}]/u.test(value)
      )
        return false;
      try {
        const url = new URL(value);
        return !!url.hostname && !url.username && !url.password;
      } catch {
        return false;
      }
    }
    case 'choice':
      return (
        typeof value === 'string' &&
        (field.runtimeChoices
          ? recordKey.safeParse(value).success
          : field.options?.includes(value))
      );
    case 'choices':
      return (
        Array.isArray(value) &&
        new Set(value).size === value.length &&
        value.every(id => field.options?.includes(id))
      );
  }
}

/** Run on the client for feedback and independently on the server under
 * the type lock. Null explicitly clears a field. Omitted values survive. */
export function validateRecord(
  type: RecordType,
  patch: Record<string, unknown>,
  prior: RecordValues = {}
) {
  const values = { ...prior };
  const issues: RecordIssue[] = [];
  const fields = new Map(type.fields.map(f => [f.key, f]));
  for (const [key, value] of Object.entries(patch)) {
    const info = fields.get(key);
    if (!info) {
      issues.push({ field: key, code: 'unknown' });
      continue;
    }
    if (value === null) {
      delete values[key];
      continue;
    }
    const parsed = cell.safeParse(value);
    if (!parsed.success || !validRecordValue(info, parsed.data)) {
      issues.push({ field: key, code: info.options ? 'choice' : 'type' });
      continue;
    }
    if (info.unique && typeof value === 'string' && value.length > 256) {
      issues.push({ field: key, code: 'limit' });
      continue;
    }
    values[key] = parsed.data;
  }
  for (const info of type.fields) {
    const value = values[info.key];
    if (
      info.required &&
      (value === undefined || (typeof value === 'string' && !value.trim())) &&
      !issues.some(issue => issue.field === info.key)
    )
      issues.push({ field: info.key, code: 'required' });
  }
  return { values, issues };
}

/** Local feedback and authoritative enforcement share these rules.
 * The storage adapter resolves related rows inside the same transaction. */
export function validateChanges(
  spec: RecordType,
  role: RecordAccess,
  values: RecordValues,
  previous?: RecordValues
) {
  const issues: RecordIssue[] = [];
  if (spec.customizable) {
    for (const { key, custom } of spec.fields) {
      if (
        custom?.retired &&
        JSON.stringify(values[key]) !== JSON.stringify(previous?.[key])
      ) {
        issues.push({ field: key, code: 'retired' });
      }
    }
  }
  for (const rule of spec.checks?.rules ?? []) {
    const { field } = rule;
    const value = values[field];
    if (rule.kind === 'requiredIf') {
      if (
        values[rule.when] === rule.equals &&
        (value === undefined || (typeof value === 'string' && !value.trim()))
      )
        issues.push({ field, code: 'required' });
    } else if (rule.kind === 'transition') {
      if (typeof value !== 'string') continue;
      if (!previous) {
        if (!rule.initial.includes(value))
          issues.push({ field, code: 'transition' });
      } else if (previous[field] !== value) {
        const edge = rule.edges.find(
          e => e.from === previous[field] && e.to === value
        );
        if (!edge || !permits(role, edge.role ?? 'editor'))
          issues.push({ field, code: 'transition' });
      }
    }
  }
  return issues;
}

export function relatedCondition(spec: RecordType, field: string) {
  const condition = spec.checks?.rules.find(
    r => r.kind === 'related' && r.field === field
  );
  return condition?.kind === 'related' ? condition : undefined;
}

export function validateRelationship(
  spec: RecordType,
  field: string,
  related: RecordValues | undefined
): RecordIssue | undefined {
  const when = relatedCondition(spec, field);
  if (!related) return { field, code: 'reference' };
  if (when) {
    const value = related[when.targetField];
    if (typeof value !== 'string' || !when.oneOf.includes(value))
      return { field, code: 'condition' };
  }
  return;
}

export function visibleRecord(
  spec: RecordType,
  role: RecordAccess,
  record: RecordData
): RecordResult {
  if (!permits(role, spec.read))
    return { status: 'error', code: 'permission_denied' };
  const values: RecordValues = {};
  for (const field of spec.fields)
    if (permits(role, field.read) && Object.hasOwn(record.values, field.key))
      values[field.key] = record.values[field.key];
  return { status: 'ok', record: { ...record, values } };
}

export const sameDefinition = (a: RecordType, b: RecordType) =>
  JSON.stringify(recordType.parse(a)) === JSON.stringify(recordType.parse(b));

/** Compare parsed schemas without their workspace fields or version. */
export function sameRegistration(a: RecordType, b: RecordType) {
  const fixed = (spec: RecordType) =>
    JSON.stringify({
      ...spec,
      version: 0,
      fields: spec.fields.filter(f => !f.custom),
    });
  return fixed(a) === fixed(b);
}

/** A reply can add fields only to an opted-in, unchanged registration. */
export function extendsRegistration(base: RecordType, effective: RecordType) {
  return (
    base.customizable === true &&
    effective.customizable === true &&
    !base.fields.some(f => f.custom) &&
    effective.version >= base.version &&
    (!effective.fields.some(f => f.custom) ||
      effective.version > base.version) &&
    sameRegistration(base, effective)
  );
}

/** Returns the full row for storage. Always project with visibleRecord before sending it. */
export function applyRecordPatch(
  spec: RecordType,
  role: RecordAccess,
  patch: RecordPatch,
  prior: RecordData | undefined,
  revision: string,
  sequence?: number
): RecordResult {
  if (
    !permits(role, spec.read) ||
    !permits(role, spec.write ?? 'editor') ||
    spec.fields.some(
      f =>
        Object.hasOwn(patch.values, f.key) &&
        !permits(role, f.write ?? spec.write ?? 'editor')
    )
  )
    return { status: 'error', code: 'permission_denied' };
  if (patch.expected !== prior?.version)
    return { status: 'error', code: patch.expected ? 'stale' : 'conflict' };
  const { values, issues } = validateRecord(spec, patch.values, prior?.values);
  for (const field of spec.fields) {
    if (field.targetType === spec.type && values[field.key] === patch.id)
      issues.push({
        field: field.key,
        code: field.key === spec.hierarchy?.parent ? 'cycle' : 'reference',
      });
  }
  if (!issues.length)
    issues.push(...validateChanges(spec, role, values, prior?.values));
  if (issues.length) return { status: 'invalid', issues };
  if (new TextEncoder().encode(JSON.stringify(values)).length > 32 * 1024)
    return { status: 'error', code: 'limit' };
  if (prior && JSON.stringify(values) === JSON.stringify(prior.values))
    return { status: 'ok', record: prior };
  const serial = prior?.sequence ?? sequence;
  return {
    status: 'ok',
    record: {
      type: spec.type,
      id: patch.id,
      version: revision,
      schemaVersion: spec.version,
      ...(serial !== undefined ? { sequence: serial } : {}),
      values,
    },
  };
}
