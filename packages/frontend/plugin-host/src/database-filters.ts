import { z } from 'zod';

import type { Column } from './database-columns';
import { parse, PluginError } from './errors';

const operators = {
  empty: 'isEmpty',
  notEmpty: 'isNotEmpty',
  checked: 'isChecked',
  unchecked: 'isUnchecked',
  is: 'is',
  isNot: 'isNot',
  contains: 'contains',
  doesNotContain: 'doesNoContains',
  startsWith: 'startsWith',
  endsWith: 'endsWith',
  equal: 'equal',
  notEqual: 'notEqual',
  greaterThan: 'greatThan',
  lessThan: 'lessThan',
  greaterOrEqual: 'greatThanOrEqual',
  lessOrEqual: 'lessThanOrEqual',
  before: 'before',
  after: 'after',
  oneOf: 'isOneOf',
  notOneOf: 'isNotOneOf',
  containsAny: 'containsOneOf',
  containsNone: 'doesNotContainOneOf',
  containsAll: 'containsAll',
  missingAny: 'doesNotContainAll',
} as const;
type Operator = keyof typeof operators;
const reverse = new Map<string, Operator>(
  (Object.keys(operators) as Operator[]).map(k => [operators[k], k])
);
type Value = number | string | string[] | { daysFromToday: number };
type Group = { mode: 'all' | 'any'; conditions: (Condition | Group)[] };

const id = z.string().min(1).max(256);
const leaf = z.discriminatedUnion('operator', [
  z
    .object({
      columnId: id,
      operator: z.enum(['empty', 'notEmpty', 'checked', 'unchecked']),
      value: z.never().optional(),
    })
    .strict(),
  z
    .object({
      columnId: id,
      operator: z.enum([
        'is',
        'isNot',
        'contains',
        'doesNotContain',
        'startsWith',
        'endsWith',
      ]),
      value: z.string().max(4096),
    })
    .strict(),
  z
    .object({
      columnId: id,
      operator: z.enum([
        'equal',
        'notEqual',
        'greaterThan',
        'lessThan',
        'greaterOrEqual',
        'lessOrEqual',
      ]),
      value: z.number().finite(),
    })
    .strict(),
  z
    .object({
      columnId: id,
      operator: z.enum(['before', 'after']),
      value: z.union([
        z.number().finite(),
        z
          .object({ daysFromToday: z.number().int().min(-36500).max(36500) })
          .strict(),
      ]),
    })
    .strict(),
  z
    .object({
      columnId: id,
      operator: z.enum([
        'oneOf',
        'notOneOf',
        'containsAny',
        'containsNone',
        'containsAll',
        'missingAny',
      ]),
      value: z.array(id).min(1).max(256),
    })
    .strict(),
]);
type Condition = z.infer<typeof leaf>;
const group = z
  .object({
    mode: z.enum(['all', 'any']),
    conditions: z.array(z.unknown()).max(100),
  })
  .strict();
const nativeGroup = z.object({
  type: z.literal('group'),
  op: z.enum(['and', 'or']),
  conditions: z.array(z.unknown()).max(100),
});
const saved = z.object({
  type: z.literal('filter'),
  left: z.object({ type: z.literal('ref'), name: id }),
  function: z.string(),
  args: z
    .array(
      z.object({
        type: z.literal('literal'),
        value: z.unknown(),
        relativeDays: z.number().int().min(-36500).max(36500).optional(),
      })
    )
    .max(1),
});
const invalid = () => new PluginError('invalid', 'Invalid database filter');
const large = () =>
  new PluginError(
    'limit',
    'A filter can have 100 conditions and eight group levels'
  );
const accepts = (operators: Operator[], operator: Operator) =>
  operators.includes(operator);

/** Reject incomplete conditions. The native evaluator ignores bad values,
 * which could otherwise make a restrictive filter appear to work. */
function verify(rule: Condition, columns: Column[]) {
  const column = columns.find(item => item.id === rule.columnId);
  if (!column) throw new PluginError('not_found', 'Unknown filter column');
  const { operator, value } = rule;
  if (accepts(['empty', 'notEmpty'], operator)) {
    if (value !== undefined) throw invalid();
    return;
  }
  switch (column.type) {
    case 'checkbox':
      if (accepts(['checked', 'unchecked'], operator) && value === undefined)
        return;
      break;
    case 'number':
    case 'progress':
      if (
        accepts(
          [
            'equal',
            'notEqual',
            'greaterThan',
            'lessThan',
            'greaterOrEqual',
            'lessOrEqual',
          ],
          operator
        ) &&
        typeof value === 'number'
      )
        return;
      break;
    case 'date':
    case 'created-time':
      if (
        accepts(['before', 'after'], operator) &&
        ((typeof value === 'number' &&
          Number.isSafeInteger(value) &&
          Math.abs(value) <= 8.64e15) ||
          (typeof value === 'object' && !Array.isArray(value)))
      )
        return;
      break;
    case 'title':
    case 'rich-text':
    case 'text':
    case 'link':
      if (
        accepts(
          [
            'is',
            'isNot',
            'contains',
            'doesNotContain',
            'startsWith',
            'endsWith',
          ],
          operator
        ) &&
        typeof value === 'string'
      )
        return;
      break;
    case 'select':
    case 'multi-select': {
      const names: Operator[] =
        column.type === 'select'
          ? ['oneOf', 'notOneOf']
          : ['containsAny', 'containsNone', 'containsAll', 'missingAny'];
      if (
        !accepts(names, operator) ||
        !Array.isArray(value) ||
        new Set(value).size !== value.length
      )
        break;
      const options = new Set(column.options?.map(opt => opt.id));
      if (value.some(key => !options.has(key)))
        throw new PluginError('not_found', 'Unknown filter option');
      return;
    }
  }
  throw invalid();
}

function isGroup(value: unknown, native: boolean) {
  return (
    typeof value === 'object' &&
    value !== null &&
    (native ? 'type' in value && value.type === 'group' : 'mode' in value)
  );
}

/** Parse depth first with a fixed budget. Group shape is checked separately
 * so even a cyclic request cannot cause the schema parser to recurse. */
export function filterTree(input: unknown, native = false): Group {
  let budget = 100;
  const walk = (raw: unknown, level: number): Group => {
    if (level > 8) throw large();
    const props = native ? parse(nativeGroup, raw) : parse(group, raw);
    const mode =
      'op' in props ? (props.op === 'and' ? 'all' : 'any') : props.mode;
    if (level > 1 && !props.conditions.length) throw invalid();
    const conditions = props.conditions.map(
      (test: unknown): Condition | Group => {
        if (--budget < 0) throw large();
        if (isGroup(test, native)) return walk(test, level + 1);
        if (!native) return parse(leaf, test);
        const data = parse(saved, test);
        const operator = reverse.get(data.function);
        if (!operator) throw invalid();
        // Older controls could keep an unused operand after changing
        // to an empty or boolean rule. Match the native evaluator.
        const arg = accepts(
          ['empty', 'notEmpty', 'checked', 'unchecked'],
          operator
        )
          ? undefined
          : data.args[0];
        if (
          arg?.relativeDays !== undefined &&
          (typeof arg.value !== 'number' ||
            !accepts(['before', 'after'], operator))
        )
          throw invalid();
        const value =
          arg?.relativeDays === undefined
            ? arg?.value
            : { daysFromToday: arg.relativeDays };
        if (arg && value === undefined) throw invalid();
        return parse(leaf, {
          columnId: data.left.name,
          operator,
          ...(arg ? { value } : {}),
        });
      }
    );
    return { mode, conditions };
  };
  return walk(input, 1);
}

function checkTree(tree: Group, columns: Column[]) {
  for (const item of tree.conditions) {
    if ('mode' in item) checkTree(item, columns);
    else verify(item, columns);
  }
}

export function readFilter(raw: unknown, columns: Column[]): Group | null {
  if (raw == null) return { mode: 'all', conditions: [] };
  try {
    const tree = filterTree(raw, true);
    checkTree(tree, columns);
    return tree;
  } catch (error) {
    if (error instanceof PluginError) return null;
    throw error;
  }
}

function argument(value: Value) {
  if (typeof value === 'object' && !Array.isArray(value)) {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() + value.daysFromToday);
    return {
      type: 'literal',
      value: start.getTime(),
      relativeDays: value.daysFromToday,
    };
  }
  return { type: 'literal', value };
}

export function saveFilter(tree: Group, columns: Column[]) {
  checkTree(tree, columns);
  function store(data: Group): unknown {
    return {
      type: 'group',
      op: data.mode === 'all' ? 'and' : 'or',
      conditions: data.conditions.map(item =>
        'mode' in item
          ? store(item)
          : {
              type: 'filter',
              left: { type: 'ref', name: item.columnId },
              function: operators[item.operator],
              args: item.value === undefined ? [] : [argument(item.value)],
            }
      ),
    };
  }
  return store(tree);
}
