import { z } from 'zod';

import { recordKey } from './record-key';
import type { ScopeChoices } from './record-scope-policy';
import type { RecordCell, RecordField, RecordType } from './records';

const scalar = z.union([
  z
    .string()
    .max(512)
    .refine(v => !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(v)),
  z.number().finite(),
  z.boolean(),
]);
const comparison = z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']);
const condition = z.union([
  z.object({ field: recordKey, op: z.enum(['present', 'absent']) }).strict(),
  z.object({ field: recordKey, op: comparison, value: scalar }).strict(),
  z.object({ field: recordKey, op: comparison, other: recordKey }).strict(),
]);
export type PolicyCondition = z.infer<typeof condition>;
const names = (max: number) =>
  z
    .array(recordKey)
    .min(1)
    .max(max)
    .refine(a => new Set(a).size === a.length);
const when = z.array(condition).min(1).max(8).optional();
const branch = z
  .object({ to: recordKey, roles: names(16).optional(), when })
  .strict();
const rule = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('require'), field: recordKey, when }).strict(),
  z
    .object({
      kind: z.literal('allow'),
      field: recordKey,
      values: z.array(scalar).min(1).max(64),
      when,
    })
    .strict(),
  z.object({ kind: z.literal('check'), test: condition, when }).strict(),
  z
    .object({
      kind: z.literal('transition'),
      field: recordKey,
      initial: z.array(branch).min(1).max(64),
      edges: z.array(branch.extend({ from: recordKey })).max(64),
      retired: names(64).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('approval'),
      fields: z
        .array(recordKey)
        .max(32)
        .refine(a => new Set(a).size === a.length),
      relationships: names(16).optional(),
      when,
      required: z.number().int().min(1).max(8),
      reviewers: names(16).optional(),
    })
    .strict(),
]);
export type RuntimeRule = z.infer<typeof rule>;
export const scopedRules = z.array(rule).min(1).max(24);
export const scopedPolicies = z
  .array(
    z
      .object({
        type: recordKey,
        rules: scopedRules,
      })
      .strict()
  )
  .min(1)
  .max(32)
  .refine(p => new Set(p.map(x => x.type)).size === p.length);

export function validPolicies(
  policies: z.infer<typeof scopedPolicies> | undefined,
  types: Map<string, RecordType>,
  roles: readonly { key: string; actions: readonly string[] }[],
  validate: (f: RecordField, v: RecordCell) => boolean | undefined,
  choices: readonly ScopeChoices[] = []
) {
  if (!policies) return true;
  return policies.every(({ type, rules }) => {
    const spec = types.get(type);
    if (!spec?.scope) return false;
    const options = new Map(
      choices.filter(c => c.type === type).map(c => [c.field, c.options])
    );
    const field = (k: string) => {
      const f = spec.fields.find(f => f.key === k);
      if (!f?.runtimeChoices) return f;
      // Policy predicates must name a real ID, even though client drafts
      // can only validate the key format until a scope has been resolved.
      return {
        ...f,
        runtimeChoices: undefined,
        options: options.get(k)?.map(o => o.id) ?? f.options,
      };
    };
    const plain = (k: string) => {
      const f = field(k);
      return f && !['attachment', 'reference', 'choices'].includes(f.kind)
        ? f
        : undefined;
    };
    const approved = (rolesFor: string[] | undefined, action: string) =>
      !rolesFor ||
      rolesFor.every(id =>
        roles.some(r => r.key === id && r.actions.includes(action))
      );
    const validCondition = (item: PolicyCondition) => {
      const f = plain(item.field);
      if (!f) return false;
      if (item.op === 'absent' || item.op === 'present') return true;
      if (
        !['eq', 'ne'].includes(item.op) &&
        !['number', 'date', 'duration'].includes(f.kind)
      )
        return false;
      if ('other' in item) {
        const peer = plain(item.other);
        return f.key !== item.other && peer?.kind === f.kind;
      }
      return 'value' in item && !!validate(f, item.value);
    };
    const conditions = (items?: PolicyCondition[]) =>
      !items || items.every(validCondition);
    // Resolve the intersection of unconditional allow lists before
    // publishing a dynamic set. No static restriction may strand a retired
    // value or eliminate every possible initial state.
    for (const f of spec.fields) {
      if (!f.runtimeChoices) continue;
      const active = new Set(
        options
          .get(f.key)
          ?.filter(o => !o.retired)
          .map(o => o.id) ?? f.options
      );
      for (const r of rules) {
        if (r.kind !== 'allow' || r.when || r.field !== f.key) continue;
        for (const id of active) if (!r.values.includes(id)) active.delete(id);
      }
      if (!active.size) return false;
      for (const r of rules) {
        if (r.kind !== 'transition' || r.field !== f.key) continue;
        if (!r.initial.some(b => active.has(b.to))) return false;
        if (
          options
            .get(f.key)
            ?.some(
              o =>
                o.retired &&
                !r.edges.some(b => b.from === o.id && active.has(b.to))
            )
        )
          return false;
      }
    }
    const targets = new Set<string>();
    return rules.every(r => {
      if (r.kind === 'transition') {
        const f = field(r.field);
        if (f?.kind !== 'choice' || !f.required || targets.has(r.field))
          return false;
        targets.add(r.field);
        const known = (key: string) => !!f.options?.includes(key);
        const retired = options.get(r.field)?.filter(o => o.retired) ?? [];
        const active = (key: string) =>
          known(key) &&
          !r.retired?.includes(key) &&
          !retired.some(o => o.id === key);
        return (
          (!r.retired ||
            !spec.fields.some(f => f.key === r.field && f.runtimeChoices)) &&
          (!r.retired || r.retired.every(known)) &&
          r.initial.every(
            b =>
              active(b.to) && conditions(b.when) && approved(b.roles, 'create')
          ) &&
          r.edges.every(
            b =>
              known(b.from) &&
              active(b.to) &&
              b.from !== b.to &&
              conditions(b.when) &&
              approved(b.roles, 'change')
          )
        );
      }
      if (!conditions(r.when)) return false;
      if (r.kind === 'check') return validCondition(r.test);
      if (r.kind === 'approval')
        return (
          (r.fields.length > 0 || !!r.relationships) &&
          r.fields.every(key => !!field(key)) &&
          // Relationship guards apply to both directions and every owner.
          // Native document edits have their own non-transactional path.
          (!r.relationships ||
            (!r.when &&
              r.relationships.every(key =>
                spec.relationships?.some(
                  rel =>
                    rel.key === key &&
                    rel.from === 'record' &&
                    rel.to === 'record' &&
                    (rel.fromType === type || rel.toType === type)
                )
              ))) &&
          approved(r.reviewers, 'approve')
        );
      const f = plain(r.field);
      return (
        !!f &&
        (r.kind === 'require' ||
          (new Set(r.values).size === r.values.length &&
            r.values.every(v => !!validate(f, v)) &&
            r.values.some(
              v => !options.get(r.field)?.some(o => o.id === v && o.retired)
            )))
      );
    });
  });
}
