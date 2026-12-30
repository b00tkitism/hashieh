import { z } from 'zod';

export const typedProperties = [
  'person',
  'select',
  'multiSelect',
  'dateRange',
  'duration',
  'url',
] as const;
export type TypedProperty = (typeof typedProperties)[number];
export const isTypedProperty = (type: string): type is TypedProperty =>
  typedProperties.some(key => key === type);

export const propertyLabel = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    text => !/[\p{Cc}\p{Bidi_Control}\u2028\u2029\ud800-\udfff]/u.test(text)
  );
export const optionId = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);
export const option = z.object({ id: optionId, name: propertyLabel }).strict();
export const choices = z
  .array(option)
  .min(1)
  .max(64)
  .refine(items => new Set(items.map(item => item.id)).size === items.length);
export const personId = z
  .string()
  .min(1)
  .max(100)
  .refine(text => !/[\s,\p{Cc}\p{Bidi_Control}\ud800-\udfff]/u.test(text));
export const propertyDate = z
  .string()
  .regex(/^\d{4}-\d\d-\d\d$/)
  .refine(
    value =>
      value >= '0001-01-01' &&
      new Date(value + 'T00:00:00Z').toJSON()?.slice(0, 10) === value
  );
export const propertyRange = z
  .object({ start: propertyDate, end: propertyDate })
  .strict()
  .refine(dates => dates.start <= dates.end);
export const duration = z.number().int().safe().nonnegative();
export const link = z
  .string()
  .max(2048)
  .regex(/^https?:\/\/[^/\\\s]/i)
  .refine(value => {
    if (/[\s\\\p{Cc}\p{Bidi_Control}\ud800-\udfff]/u.test(value)) return false;
    try {
      const url = new URL(value);
      return !!url.hostname && !url.username && !url.password;
    } catch {
      return false;
    }
  });
export const typedValues = {
  person: z.object({ personId }).strict(),
  select: z.object({ optionId }).strict(),
  multiSelect: z
    .object({
      optionIds: z
        .array(optionId)
        .min(1)
        .max(64)
        .refine(ids => new Set(ids).size === ids.length),
    })
    .strict(),
  dateRange: propertyRange,
  duration: z.object({ milliseconds: duration }).strict(),
  url: z.object({ url: link }).strict(),
} as const;
export type PropertyChoice = z.infer<typeof option>;
export type TypedValue = z.infer<(typeof typedValues)[TypedProperty]>;
export const hasChoices = (type: string) =>
  type === 'select' || type === 'multiSelect';
export const optionKey = (id: string) => 'option-label:' + id;

/** Initial choices are immutable. Store each later rename in its own field
 * so simultaneous changes to different choices merge across devices. */
export function propertyChoices(info: {
  additionalData?: unknown;
}): PropertyChoice[] {
  const data = info.additionalData as { options?: unknown } | null;
  if (!Array.isArray(data?.options) || data.options.length > 64) return [];
  const parsed = choices.safeParse(data.options);
  if (!parsed.success) return [];
  const row = info as Record<string, unknown>;
  return parsed.data.map(({ id, name }) => ({
    id,
    name: propertyLabel.safeParse(row[optionKey(id)]).data ?? name,
  }));
}

export function asTypedValue(
  type: TypedProperty,
  value: unknown,
  options: readonly PropertyChoice[]
): TypedValue | undefined {
  if (
    type === 'multiSelect' &&
    Array.isArray((value as { optionIds?: unknown })?.optionIds) &&
    (value as { optionIds: unknown[] }).optionIds.length > 64
  )
    return;
  const parsed = typedValues[type].safeParse(value);
  if (!parsed.success) return;
  const item = parsed.data;
  if ('optionId' in item && !options.some(o => o.id === item.optionId)) return;
  if ('optionIds' in item) {
    const ids = new Set(item.optionIds);
    const selected = options.filter(o => ids.has(o.id)).map(o => o.id);
    return selected.length === ids.size ? { optionIds: selected } : undefined;
  }
  return item;
}

export function readTypedValue(
  type: TypedProperty,
  raw: unknown,
  options: readonly PropertyChoice[]
): TypedValue | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 8192) return;
  try {
    return asTypedValue(type, JSON.parse(raw), options);
  } catch {
    return;
  }
}

export type TypedRule = { method: string; value?: string };
/** Native filter menus pass the previous operand to the newly selected method. */
export function switchTypedMethod<T extends TypedRule>(
  type: TypedProperty,
  rule: T
): T {
  if (rule.method === 'is-empty' || rule.method === 'is-not-empty') {
    const next = { ...rule };
    delete next.value;
    return next;
  }
  if (type !== 'dateRange' || !rule.value) return rule;
  const [start, end] = rule.value.split(',');
  if (rule.method === 'between')
    return { ...rule, value: [start || end, end || start].join(',') };
  return {
    ...rule,
    value: rule.method === 'before' ? start || end : end || start,
  };
}
export function validTypedRule(
  type: TypedProperty,
  rule: TypedRule,
  options: readonly PropertyChoice[]
) {
  const { method, value } = rule;
  if (method === 'is-empty' || method === 'is-not-empty')
    return value === undefined || value === '';
  if (typeof value !== 'string' || !value || value.length > 4096) return false;
  const parts = value.split(',');
  switch (type) {
    case 'person':
      return (
        method === 'include' &&
        parts.length <= 32 &&
        parts.every(id => personId.safeParse(id).success)
      );
    case 'select':
      return (
        (method === 'is' || method === 'is-not') &&
        options.some(o => o.id === value)
      );
    case 'multiSelect':
      return (
        [
          'include-all',
          'include-any-of',
          'not-include-all',
          'not-include-any-of',
        ].includes(method) &&
        parts.length <= 64 &&
        parts.every(id => options.some(o => o.id === id))
      );
    case 'duration':
      return (
        ['=', '≠', '>', '<', '≥', '≤'].includes(method) &&
        /^\d+$/.test(value) &&
        duration.safeParse(Number(value)).success
      );
    case 'dateRange':
      return method === 'between'
        ? parts.length === 2 &&
            propertyRange.safeParse({ start: parts[0], end: parts[1] }).success
        : (method === 'before' || method === 'after') &&
            propertyDate.safeParse(value).success;
    case 'url':
      return (
        (method === 'is' || method === 'is-not') &&
        link.safeParse(value).success
      );
  }
}

/** Comparisons exclude unset and damaged fields, including negative tests.
 * Only is-empty includes genuinely unset values. Dates use inclusive days. */
export function typedRuleMatcher(
  type: TypedProperty,
  rule: TypedRule,
  options: readonly PropertyChoice[]
) {
  if (!validTypedRule(type, rule, options)) return () => false;
  const { method, value = '' } = rule;
  const keys = value.split(',');
  return (raw: unknown) => {
    if (method === 'is-empty') return raw == null || raw === '';
    const item = readTypedValue(type, raw, options);
    if (!item) return false;
    if (method === 'is-not-empty') return true;
    if ('personId' in item) return keys.includes(item.personId);
    if ('optionIds' in item) {
      const contains = (id: string) => item.optionIds.includes(id);
      const match = method.endsWith('all')
        ? keys.every(contains)
        : keys.some(contains);
      return method.startsWith('not-') ? !match : match;
    }
    if ('start' in item)
      return method === 'between'
        ? item.start <= keys[1] && item.end >= keys[0]
        : method === 'before'
          ? item.end < value
          : item.start > value;
    if ('milliseconds' in item) {
      const a = item.milliseconds,
        b = Number(value);
      switch (method) {
        case '=':
          return a === b;
        case '≠':
          return a !== b;
        case '>':
          return a > b;
        case '<':
          return a < b;
        case '≥':
          return a >= b;
        case '≤':
          return a <= b;
        default:
          return false;
      }
    }
    const matches = ('url' in item ? item.url : item.optionId) === value;
    return method === 'is' ? matches : !matches;
  };
}
