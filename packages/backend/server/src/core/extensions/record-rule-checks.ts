import { isDeepStrictEqual } from 'node:util';

import type {
  ApprovalDraft,
  ApprovalEffects,
} from '@affine/realtime/record-approval';
import type { EdgeDraft } from '@affine/realtime/record-edges';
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

import type { Transaction } from './authority';
import { forbidden, type RecordRights } from './permissions';
import { inDirectory } from './record-approval-effects';
import { checkChoices } from './record-choices';
import {
  filled,
  type Guard,
  guardedFields,
  policies,
  satisfies,
} from './record-guard-fields';
import { guardedTransfers } from './record-guard-links';
import { uuidSet } from './record-query-plan';
import { scopeOf } from './record-store';

// An in-process proof supplied only by the H10 vote path or its rolled-back
// preview. Never accept decisions, row IDs or reviewer identities from a write.
export type ApprovalAuthority = {
  requester: RecordRights;
  reviewers: readonly RecordRights[];
  draft: ApprovalDraft;
  effects: ApprovalEffects | null;
};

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
function approvedBy(
  guard: Guard,
  approval: ApprovalAuthority | undefined,
  placement: RecordRights,
  id: string,
  keys: string[]
) {
  return (
    !!approval &&
    approval.draft.required >= guard.required &&
    approval.reviewers.length >= guard.required &&
    approval.reviewers.every(access => {
      const rights = inDirectory(access, placement.access.scopes);
      const allowed = (role?: string) =>
        rights.can('approve', id, undefined, role) &&
        keys.every(
          key =>
            rights.can('view', id, key) && rights.can('approve', id, key, role)
        );
      return guard.reviewers ? guard.reviewers.some(allowed) : allowed();
    })
  );
}

// Relationship rules are unconditional and owned by the declaring type.
// Check every concrete owner endpoint in the original and the final scopes.
// The caller has already matched the complete in-process transaction against
// the immutable draft. Ordinary writes can never supply an approval.
export function allowedRelationship(
  owner: RecordRights,
  edge: EdgeDraft,
  approval?: ApprovalAuthority
) {
  if (!owner.schema.scope) return true;
  for (const end of [edge.from, edge.to]) {
    if (end.kind !== 'record' || end.type !== owner.schema.type) continue;
    const guards = policies(owner, end.id);
    for (const rule of guards ?? []) {
      if (
        rule.kind === 'approval' &&
        rule.relationships?.includes(edge.key) &&
        (approval?.requester !== owner ||
          !approvedBy(rule, approval, owner, end.id, []))
      )
        return false;
    }
  }
  return true;
}

function permitted(
  guard: Guard,
  approval: ApprovalAuthority | undefined,
  current: RecordRights,
  rights: RecordRights,
  next: RecordData,
  before: RecordData | undefined,
  fields: string[],
  descendant: boolean
) {
  if (!approval || approval.requester !== current) return false;
  const { id } = next;
  // A transferred descendant is checked as an inherited placement change.
  // Its own explicit edits, if present, are separately checked as writes.
  if (descendant) {
    return (
      !!approval.effects?.records.some(
        r => r.type === next.type && r.id === id && r.inherited
      ) && approvedBy(guard, approval, rights, id, fields)
    );
  }
  const item = approval.draft.updates.find(i => i.id === id);
  if (!item || item.version !== (before?.version ?? null)) return false;
  const proposed = { ...before?.values };
  for (const [key, value] of Object.entries(item.values)) {
    if (value === null) delete proposed[key];
    else proposed[key] = value;
  }
  return (
    isDeepStrictEqual(proposed, next.values) &&
    approvedBy(guard, approval, rights, id, [
      ...Object.keys(item.values),
      ...fields,
    ])
  );
}

function evaluate(
  rights: RecordRights,
  current: RecordRights,
  row: RecordData,
  before: RecordData | undefined,
  entry: boolean,
  approval?: ApprovalAuthority,
  transfer = false,
  descendant = false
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
    if (
      !match(rule.when) &&
      !(rule.kind === 'approval' && before && match(rule.when, before.values))
    )
      continue;
    if (rule.kind === 'check') {
      if (!satisfies(rule.test, values))
        issues.push({ field: rule.test.field, code: 'condition' });
    } else if (rule.kind === 'approval') {
      const fields = guardedFields(
        rule,
        rights,
        values,
        before?.values,
        entry,
        transfer
      );
      if (
        fields.length &&
        !permitted(
          rule,
          approval,
          current,
          rights,
          row,
          before,
          fields,
          descendant
        )
      )
        issues.push({ field: fields[0], code: 'approval' });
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
    const original = evaluate(
      current,
      current,
      row,
      before,
      false,
      approval,
      true
    );
    if (original) return original;
  }
  const choices = checkChoices(candidate, row, before, !before || move);
  if (choices) return choices;
  const problem = evaluate(
    candidate,
    current,
    row,
    before,
    !before || move,
    approval,
    move
  );
  if (problem || !move) return problem;
  const affected = candidate.access.scopes?.affected ?? [row.id];
  const transfers = await guardedTransfers(tx, current, candidate, affected);
  if (!transfers) return forbidden;
  if (transfers.length) {
    if (approval?.requester !== current) return forbidden;
    const moved = new Set(affected);
    for (const edge of transfers) {
      if (!approval.effects?.links?.some(link => isDeepStrictEqual(link, edge)))
        return forbidden;
      for (const end of [edge.from, edge.to]) {
        if (end.type !== row.type || !moved.has(end.id)) continue;
        for (const access of [current, candidate]) {
          for (const rule of policies(access, end.id) ?? []) {
            if (
              rule.kind === 'approval' &&
              rule.relationships?.includes(edge.key) &&
              !approvedBy(rule, approval, access, end.id, [])
            )
              return forbidden;
          }
        }
      }
    }
  }
  // Moving a container changes its descendants' policy without touching
  // their row revisions. Check the destination as entry, not an ordinary edit.
  const children =
    candidate.access.scopes?.affected.filter(id => id !== row.id) ?? [];
  if (!children.length) return;
  const scope = scopeOf({ ...current.identity, type: row.type });
  // Validate under the same lock in bounded pages even when the operator
  // has raised the live-row quota. Each page uses a single JSON parameter.
  const pageSize = 256;
  for (let offset = 0; offset < children.length; offset += pageSize) {
    const page = children.slice(offset, offset + pageSize);
    const rows = await tx.$queryRaw<
      { id: string; version: string; values: RecordValues }[]
    >`
    SELECT record_id AS id,revision AS version,fields AS values FROM extension_records
    WHERE ${scope} AND record_id IN (${uuidSet(page)}) FOR SHARE`;
    if (rows.length !== page.length) return forbidden;
    for (const child of rows) {
      const descendant = { ...row, ...child };
      if (
        checkChoices(candidate, descendant, descendant, true) ||
        evaluate(
          current,
          current,
          descendant,
          descendant,
          false,
          approval,
          true,
          true
        ) ||
        evaluate(
          candidate,
          current,
          descendant,
          descendant,
          true,
          approval,
          true,
          true
        )
      )
        return forbidden;
    }
  }
  return;
}
