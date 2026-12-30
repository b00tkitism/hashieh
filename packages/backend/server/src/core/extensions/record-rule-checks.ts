import type { ApprovalDraft } from '@affine/realtime/record-approval';
import type {
  PolicyCondition,
  RuntimeRule,
} from '@affine/realtime/record-policy-rules';
import type {
  RecordData,
  RecordIssue,
  RecordResult,
  RecordValues,
} from '@affine/realtime/records';
import { Prisma } from '@prisma/client';

import type { Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';
import { scopeOf } from './record-store';

// An in-process proof supplied only by the H10 vote path or its rolled-back
// preview. Never accept decisions, row IDs or reviewer identities from a write.
export type ApprovalAuthority = {
  requester: RecordRights;
  reviewers: readonly RecordRights[];
  draft: ApprovalDraft;
};

function filled(value: unknown) {
  return (
    value !== undefined && (typeof value !== 'string' || value.trim() !== '')
  );
}
function satisfies(test: PolicyCondition, values: RecordValues) {
  const x = values[test.field];
  if (test.op === 'present') return filled(x);
  if (test.op === 'absent') return !filled(x);
  const y =
    'other' in test
      ? values[test.other]
      : 'value' in test
        ? test.value
        : undefined;
  if (x === undefined || y === undefined) return false;
  switch (test.op) {
    case 'eq':
      return x === y;
    case 'ne':
      return x !== y;
    case 'gt':
      return x > y;
    case 'gte':
      return x >= y;
    case 'lt':
      return x < y;
    case 'lte':
      return x <= y;
  }
}
function relevant(test: PolicyCondition) {
  return [test.field, ...('other' in test ? [test.other] : [])];
}
function dependencies(rule: RuntimeRule) {
  if (rule.kind === 'transition')
    return [
      rule.field,
      ...[...rule.initial, ...rule.edges].flatMap(
        b => b.when?.flatMap(relevant) ?? []
      ),
    ];
  const fields =
    rule.kind === 'approval'
      ? rule.fields
      : rule.kind === 'check'
        ? relevant(rule.test)
        : [rule.field];
  return [...fields, ...(rule.when?.flatMap(relevant) ?? [])];
}
function policies(rights: RecordRights, id: string) {
  const key = rights.scopeKey(id);
  return rights.enrollment.policy.scopes
    ?.find(s => s.key === key)
    ?.policies?.find(p => p.type === rights.schema.type)?.rules;
}
function permitted(
  guard: Extract<RuntimeRule, { kind: 'approval' }>,
  approval: ApprovalAuthority | undefined,
  current: RecordRights,
  next: RecordData,
  before: RecordData | undefined,
  id: string
) {
  if (
    !approval ||
    approval.requester !== current ||
    approval.draft.required < guard.required
  )
    return false;
  const item = approval.draft.updates.find(i => i.id === id);
  if (!item || item.version !== (before?.version ?? null)) return false;
  const proposed = { ...before?.values };
  for (const [key, value] of Object.entries(item.values)) {
    if (value === null) delete proposed[key];
    else proposed[key] = value;
  }
  if (
    Object.keys(proposed).length !== Object.keys(next.values).length ||
    Object.keys(proposed).some(
      k => JSON.stringify(next.values[k]) !== JSON.stringify(proposed[k])
    )
  )
    return false;
  // Every eligible reviewer must satisfy the guard, so any subset which
  // reaches the reviewed threshold consists only of authorized reviewers.
  return (
    approval.reviewers.length >= guard.required &&
    approval.reviewers.every(access => {
      const rights = before ? access : access.proposed(next);
      return (
        rights &&
        (!guard.reviewers ||
          guard.reviewers.some(
            role =>
              rights.can('approve', id, undefined, role) &&
              Object.keys(item.values).every(f =>
                rights.can('approve', id, f, role)
              )
          ))
      );
    })
  );
}

function evaluate(
  rights: RecordRights,
  current: RecordRights,
  row: RecordData,
  before: RecordData | undefined,
  entry: boolean,
  approval?: ApprovalAuthority
): RecordResult | undefined {
  const { id, values } = row;
  const rules = policies(rights, id);
  if (!rules) return;
  const issues: RecordIssue[] = [];
  const match = (tests: PolicyCondition[] | undefined, data = values) =>
    !tests || tests.every(test => satisfies(test, data));
  const can = (roles: string[] | undefined, field: string) =>
    !roles ||
    roles.some(role =>
      rights.can(entry ? 'create' : 'change', id, field, role)
    );
  for (const rule of rules) {
    // Never use a predicate on a hidden field as a validation oracle.
    // The denial is independent of the value of every such field.
    if (dependencies(rule).some(f => !rights.can('view', id, f)))
      return forbidden;
    if (rule.kind === 'transition') {
      const { field } = rule;
      const to = values[field];
      const from = before?.values[field];
      if (!entry && from === to) continue;
      const valid = entry
        ? rule.initial.some(
            b => to === b.to && can(b.roles, field) && match(b.when)
          )
        : rule.edges.some(
            b =>
              b.from === from &&
              b.to === to &&
              can(b.roles, field) &&
              match(b.when)
          );
      if (!valid) issues.push({ field, code: 'transition' });
      continue;
    }
    if (!match(rule.when)) continue;
    if (rule.kind === 'check') {
      if (!satisfies(rule.test, values))
        issues.push({ field: rule.test.field, code: 'condition' });
    } else if (rule.kind === 'approval') {
      // Changing only a prerequisite must not bypass a guard by first setting
      // the protected field and then making the condition true.
      const entered = entry || !before || !match(rule.when, before.values);
      const field = rule.fields.find(k =>
        entered ? values[k] !== undefined : values[k] !== before?.values[k]
      );
      if (field && !permitted(rule, approval, current, row, before, id))
        issues.push({ field, code: 'approval' });
    } else {
      const value = values[rule.field];
      if (rule.kind === 'require' && !filled(value))
        issues.push({ field: rule.field, code: 'required' });
      if (
        rule.kind === 'allow' &&
        value !== undefined &&
        !rule.values.some(v => v === value)
      )
        issues.push({ field: rule.field, code: 'choice' });
    }
  }
  return issues.length ? { status: 'invalid', issues } : undefined;
}

export async function inspectPolicy(
  tx: Transaction,
  current: RecordRights,
  candidate: RecordRights,
  row: RecordData,
  before?: RecordData,
  approval?: ApprovalAuthority
): Promise<RecordResult | undefined> {
  if (!current.schema.scope) return;
  const move =
    !!before && current.scopeKey(row.id) !== candidate.scopeKey(row.id);
  if (move) {
    const original = evaluate(current, current, row, before, false, approval);
    if (original) return original;
  }
  const problem = evaluate(
    candidate,
    current,
    row,
    before,
    !before || move,
    approval
  );
  if (problem || !move || !policies(candidate, row.id)) return problem;
  // Moving a container changes its descendants' policy without touching
  // their row revisions. Check the destination as entry, not an ordinary edit.
  const children =
    candidate.access.scopes?.affected.filter(id => id !== row.id) ?? [];
  if (!children.length) return;
  const scope = scopeOf({ ...current.identity, type: row.type });
  const rows = await tx.$queryRaw<
    { id: string; version: string; values: RecordValues }[]
  >`
    SELECT record_id AS id,revision AS version,fields AS values FROM extension_records
    WHERE ${scope} AND record_id IN (${Prisma.join(children.map(id => Prisma.sql`${id}::uuid`))}) FOR SHARE`;
  if (rows.length !== children.length) return forbidden;
  for (const child of rows) {
    const descendant = { ...row, ...child };
    if (evaluate(candidate, current, descendant, descendant, true))
      return forbidden;
  }
  return;
}
