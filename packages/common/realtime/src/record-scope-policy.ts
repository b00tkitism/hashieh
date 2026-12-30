import { z } from 'zod';

import { recordKey } from './record-key';
import { scopedPolicies, scopedRules } from './record-policy-rules';
import { quotaMax } from './record-quota';
import type { RecordField, RecordType } from './records';

export const scopeAccount = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
export const scopeRevision = z
  .string()
  .uuid()
  .regex(/^[a-f0-9-]+$/);
export const nativeAccess = z.enum(['viewer', 'editor', 'admin']);
const expiresAt = z.number().int().positive().max(8640000000000000);
const assignment = z
  .object({ role: recordKey, expiresAt: expiresAt.optional() })
  .strict();
const named = assignment.extend({ accountId: scopeAccount });
export const recordBinding = z.union([
  named.extend({ native: z.never().optional() }),
  assignment.extend({ native: nativeAccess, accountId: z.never().optional() }),
]);
const unique = (values: string[]) => new Set(values).size === values.length;
const roles = z.array(recordKey).min(1).max(16).refine(unique);
export const scopeActions = [
  'membership',
  'roles',
  'rules',
  'choices',
] as const;
const actions = z
  .array(z.enum(scopeActions))
  .min(1)
  .max(scopeActions.length)
  .refine(unique);
const delegate = z
  .object({
    id: recordKey,
    accountId: scopeAccount,
    actions,
    roles: roles.optional(),
    expiresAt,
    descendants: z.literal(true).optional(),
  })
  .strict()
  .refine(
    grant =>
      (grant.actions.includes('membership') ||
        grant.actions.includes('roles')) === !!grant.roles
  );
export type ScopeDelegate = z.infer<typeof delegate>;
const reader = z
  .object({ type: recordKey, counter: recordKey, roles })
  .strict();
export const choiceOptions = z
  .array(
    z
      .object({
        id: recordKey,
        label: z
          .string()
          .min(1)
          .max(128)
          .refine(
            v => v.trim() === v && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(v)
          ),
        retired: z.literal(true).optional(),
      })
      .strict()
  )
  .min(1)
  .max(64)
  .refine(items => unique(items.map(o => o.id)) && items.some(o => !o.retired));
export type ChoiceOptions = z.infer<typeof choiceOptions>;
const choices = z
  .object({ type: recordKey, field: recordKey, options: choiceOptions })
  .strict();
export type ScopeChoices = z.infer<typeof choices>;

export const accessScope = z
  .object({
    key: recordKey,
    parent: recordKey.optional(),
    bindings: z.array(recordBinding).max(quotaMax.bindingsPerScope),
    delegates: z.array(delegate).min(1).max(32).optional(),
    counterReaders: z.array(reader).min(1).max(128).optional(),
    choices: z.array(choices).min(1).max(128).optional(),
    policies: scopedPolicies.optional(),
  })
  .strict();
export type AccessScope = z.infer<typeof accessScope>;

export function scopeUsage(scopes: readonly Pick<AccessScope, 'bindings'>[]) {
  let bindingsPerScope = 0;
  let scopeBindings = 0;
  for (const { bindings } of scopes) {
    bindingsPerScope = Math.max(bindingsPerScope, bindings.length);
    scopeBindings += bindings.length;
  }
  return { scopes: scopes.length, bindingsPerScope, scopeBindings };
}

// Parentage applies only to explicit administrative grants. It never gives
// members record access or changes the meaning of a record's own hierarchy.
export function validScopes(
  scopes: AccessScope[],
  permissions: readonly { key: string; actions: readonly string[] }[]
) {
  const byKey = new Map(scopes.map(s => [s.key, s]));
  if (
    byKey.size !== scopes.length ||
    scopeUsage(scopes).scopeBindings > quotaMax.scopeBindings
  )
    return false;
  const roles = new Map(permissions.map(r => [r.key, r.actions]));
  const grantIds = new Set<string>();
  const visited = new Set<string>();
  for (const scope of scopes) {
    const chain = new Set<string>();
    for (let node = scope; !visited.has(node.key);) {
      if (chain.has(node.key)) return false;
      chain.add(node.key);
      if (!node.parent) break;
      const parent = byKey.get(node.parent);
      if (!parent) return false;
      node = parent;
    }
    for (const key of chain) visited.add(key);
    if (!scope.bindings.every(b => roles.has(b.role))) return false;
    const accounts = new Set<string>();
    for (const grant of scope.delegates ?? []) {
      if (grantIds.has(grant.id) || accounts.has(grant.accountId)) return false;
      grantIds.add(grant.id);
      accounts.add(grant.accountId);
      for (const id of grant.roles ?? []) {
        const rights = roles.get(id);
        if (!rights || rights.includes('administer')) return false;
      }
    }
    const readers = scope.counterReaders ?? [];
    if (
      !unique(readers.map(r => r.type + '.' + r.counter)) ||
      readers.some(r => !r.roles.every(id => roles.get(id)?.includes('view')))
    )
      return false;
    if (!unique((scope.choices ?? []).map(c => c.type + '.' + c.field)))
      return false;
  }
  return true;
}

export function validScopeDefinitions(
  scope: AccessScope,
  types: Map<string, RecordType>
) {
  for (const reader of scope.counterReaders ?? []) {
    if (
      !types
        .get(reader.type)
        ?.scope?.counters?.some(c => c.key === reader.counter)
    )
      return false;
  }
  for (const set of scope.choices ?? []) {
    const field = types.get(set.type)?.fields.find(f => f.key === set.field);
    if (
      !field?.runtimeChoices ||
      !field.options?.every(id => set.options.some(o => o.id === id))
    )
      return false;
  }
  return true;
}

export function optionsFor(
  scope: AccessScope,
  type: string,
  field: RecordField
): ChoiceOptions {
  return (
    scope.choices?.find(s => s.type === type && s.field === field.key)
      ?.options ?? (field.options ?? []).map(id => ({ id, label: id }))
  );
}

const pageCursor = z
  .object({
    scope: recordKey,
    policyVersion: scopeRevision,
    offset: z.number().int().min(1).max(quotaMax.bindingsPerScope),
  })
  .strict();
export const membersInput = z
  .object({
    scope: recordKey,
    after: pageCursor.optional(),
    first: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export const membersPage = z
  .object({
    scope: recordKey,
    policyVersion: scopeRevision,
    actions,
    roles: z.array(recordKey).max(16).refine(unique),
    expiresAt: expiresAt.optional(),
    items: z.array(recordBinding).max(100),
    next: pageCursor.optional(),
    policies: scopedPolicies.optional(),
  })
  .strict();
export const choiceInput = z
  .object({ scope: recordKey, type: recordKey, field: recordKey })
  .strict();
export const choicePage = choiceInput.extend({
  policyVersion: scopeRevision,
  options: choiceOptions,
});
const scopeChange = z.discriminatedUnion('kind', [
  named.extend({ kind: z.literal('add') }),
  named.extend({ kind: z.literal('assign'), previous: recordKey }),
  z
    .object({
      kind: z.literal('remove'),
      accountId: scopeAccount,
      role: recordKey,
    })
    .strict(),
  z
    .object({
      kind: z.literal('rules'),
      type: recordKey,
      rules: scopedRules.nullable(),
    })
    .strict(),
  choices.extend({
    kind: z.literal('choices'),
    rules: scopedRules.nullable().optional(),
  }),
]);
export const scopeUpdate = z
  .object({
    scope: recordKey,
    expected: scopeRevision,
    change: scopeChange,
  })
  .strict();
export type ScopeUpdate = z.infer<typeof scopeUpdate>;
export const scopePreview = z
  .object({
    scope: recordKey,
    policyVersion: scopeRevision,
    grant: recordKey.optional(),
    previous: z
      .object({
        bindings: z
          .array(recordBinding)
          .max(quotaMax.bindingsPerScope)
          .optional(),
        rules: scopedRules.optional(),
        options: choiceOptions.optional(),
      })
      .strict(),
  })
  .strict();
export type ScopePreview = z.infer<typeof scopePreview>;
export const scopeReceipt = z
  .object({ scope: recordKey, policyVersion: scopeRevision })
  .strict();
