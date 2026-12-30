import { isDeepStrictEqual } from 'node:util';

import type {
  PolicyCondition,
  RuntimeRule,
} from '@affine/realtime/record-policy-rules';
import type { RecordValues } from '@affine/realtime/records';

import type { RecordRights } from './permissions';

export function filled(value: unknown) {
  return (
    value !== undefined && (typeof value !== 'string' || value.trim() !== '')
  );
}
export function satisfies(test: PolicyCondition, values: RecordValues) {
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
export function policies(rights: RecordRights, id: string) {
  return rights
    .scopeForRecord(id)
    ?.policies?.find(p => p.type === rights.schema.type)?.rules;
}
export type Guard = Extract<RuntimeRule, { kind: 'approval' }>;
export function guardedFields(
  rule: Guard,
  rights: RecordRights,
  values: RecordValues,
  before: RecordValues | undefined,
  entry: boolean,
  transfer: boolean
) {
  const match = (data: RecordValues) =>
    !rule.when || rule.when.every(test => satisfies(test, data));
  const active = before && match(before);
  if (!active && !match(values)) return [];
  // A prerequisite alone can make a protected value effective.
  const entered = entry || !active;
  return rule.fields.filter(
    key =>
      (key === rights.schema.scope?.field && (entry || transfer)) ||
      (entered
        ? values[key] !== undefined
        : !isDeepStrictEqual(values[key], before?.[key]))
  );
}
