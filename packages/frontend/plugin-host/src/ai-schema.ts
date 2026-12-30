import { AIError } from './ai-error';

export type AIJson =
  | null
  | boolean
  | number
  | string
  | AIJson[]
  | { [key: string]: AIJson };

type BaseSchema = { description?: string };
export type AIToolSchema = BaseSchema &
  (
    | { oneOf: readonly AIToolSchema[] }
    | {
        type: 'string';
        maxLength: number;
        minLength?: number;
        enum?: readonly string[];
      }
    | { type: 'number' | 'integer'; minimum?: number; maximum?: number }
    | { type: 'boolean' | 'null' }
    | {
        type: 'array';
        items: AIToolSchema;
        maxItems: number;
        minItems?: number;
      }
    | {
        type: 'object';
        properties: Record<string, AIToolSchema>;
        required: readonly string[];
        additionalProperties: false;
      }
  );

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Leaves out undefined properties, which TypeScript allows as optional ones.
 * Besides the depth, only the bytes are limited, as authors are told.
 */
export function copyAIJson(
  input: unknown,
  maximumBytes: number,
  maximumDepth = 12
): AIJson {
  if (
    !Number.isSafeInteger(maximumBytes) ||
    maximumBytes < 1 ||
    maximumBytes > 1_048_576 ||
    !Number.isSafeInteger(maximumDepth) ||
    maximumDepth < 1 ||
    maximumDepth > 32
  ) {
    throw new AIError('invalid_request');
  }
  const seen = new Set<object>();
  // Never more than the real size, but known before all of it is copied.
  let bytes = 0;
  const spend = (length: number) => {
    bytes += length;
    if (bytes > maximumBytes) {
      throw new AIError('limit_exceeded');
    }
  };
  const visit = (value: unknown, depth: number): AIJson => {
    if (depth > maximumDepth) {
      throw new AIError('limit_exceeded');
    }
    // The shortest value takes one byte.
    spend(1);
    if (value === null || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      spend(value.length);
      return value;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) {
      throw new AIError('invalid_request');
    }
    const prototype = Object.getPrototypeOf(value);
    if (
      !Array.isArray(value) &&
      prototype !== Object.prototype &&
      prototype !== null
    ) {
      throw new AIError('invalid_request');
    }
    if (Object.getOwnPropertySymbols(value).length) {
      throw new AIError('invalid_request');
    }
    seen.add(value);
    try {
      const descriptors = Object.getOwnPropertyDescriptors(value);
      if (Array.isArray(value)) {
        if (
          value.length > maximumBytes ||
          Object.keys(descriptors).length !== value.length + 1
        ) {
          throw new AIError('limit_exceeded');
        }
        const result: AIJson[] = [];
        for (let index = 0; index < value.length; index++) {
          const descriptor = descriptors[index];
          if (!descriptor || !('value' in descriptor)) {
            throw new AIError('invalid_request');
          }
          result.push(visit(descriptor.value, depth + 1));
        }
        return result;
      }
      const result: { [key: string]: AIJson } = {};
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (
          forbidden.has(key) ||
          !descriptor.enumerable ||
          !('value' in descriptor)
        ) {
          throw new AIError('invalid_request');
        }
        if (descriptor.value === undefined) {
          continue;
        }
        spend(key.length);
        result[key] = visit(descriptor.value, depth + 1);
      }
      return result;
    } finally {
      seen.delete(value);
    }
  };
  const result = visit(input, 0);
  if (
    new TextEncoder().encode(JSON.stringify(result)).byteLength > maximumBytes
  ) {
    throw new AIError('limit_exceeded');
  }
  return result;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown, maximum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= maximum
  );
}

/** What is wrong with a value and where, such as `nodes[2].key: too long`. */
type Problem = {
  path: string;
  text: string;
  /** Another value of an enum, which tells the variants of a type apart. */
  isChoice?: boolean;
  isMissing?: boolean;
};
type Check = (value: AIJson, path: string) => Problem | undefined;

const maxProblem = 300;

/**
 * Compiles the part of JSON Schema that tools may use. `explain` names the
 * first problem without quoting the value. It can quote the names of unknown
 * properties.
 */
export function compileAIToolSchema(input: unknown) {
  const schema = copyAIJson(input, 16_384, 32);
  let nodes = 0;
  const compile = (definition: unknown, depth: number, at: string): Check => {
    const assert = (valid: boolean, reason: string) => {
      if (!valid) {
        throw new AIError('invalid_schema', `${at || 'Schema'}: ${reason}`);
      }
    };
    const invalid = (reason: string) => {
      assert(false, reason);
      return () => undefined;
    };
    const inside = (key: string | number) => (at ? `${at}.${key}` : `${key}`);
    nodes++;
    if (!record(definition)) {
      return invalid('expected an object');
    }
    assert(nodes <= 128, 'more than 128 nodes');
    assert(depth <= 8, 'more than eight levels');
    const { description } = definition;
    assert(
      description === undefined ||
        (typeof description === 'string' && description.length <= 400),
      'expected a description of up to 400 characters'
    );
    const only = (...allowed: string[]) => {
      for (const key of Object.keys(definition)) {
        assert(
          key === 'description' || allowed.includes(key),
          `unsupported keyword ${key}`
        );
      }
    };
    const expect =
      (test: (value: AIJson) => boolean, text: string): Check =>
      (value, path) =>
        test(value) ? undefined : { path, text };
    if (Object.hasOwn(definition, 'oneOf')) {
      only('oneOf');
      const { oneOf } = definition;
      if (!Array.isArray(oneOf) || oneOf.length < 2 || oneOf.length > 4) {
        return invalid('expected two to four alternatives in oneOf');
      }
      const branches = oneOf.map((branch, index) =>
        compile(branch, depth + 1, inside(`oneOf[${index}]`))
      );
      return (value, path) => {
        const problems = branches.flatMap(branch => branch(value, path) ?? []);
        const matches = branches.length - problems.length;
        if (matches === 1) {
          return undefined;
        }
        if (matches) {
          return { path, text: 'fits more than one alternative' };
        }
        // Explain the variant that was meant. It fails deepest inside.
        const rank = ({ path, isMissing }: Problem) =>
          path.split(/[.[]/).length + (isMissing ? 0 : 0.5);
        const [best] = problems
          .filter(({ isChoice }) => !isChoice)
          .sort((a, b) => rank(b) - rank(a));
        return !best || best.path === path
          ? { path, text: 'fits none of the alternatives' }
          : best;
      };
    }
    switch (definition.type) {
      case 'string': {
        only('type', 'maxLength', 'minLength', 'enum');
        const { maxLength, minLength = 0, enum: choices } = definition;
        if (!count(maxLength, 16_384) || !count(minLength, maxLength)) {
          return invalid(
            'expected maxLength up to 16384, and no less than minLength'
          );
        }
        const fits = (value: unknown): value is string => {
          if (typeof value !== 'string') {
            return false;
          }
          const { length } = Array.from(value);
          return length >= minLength && length <= maxLength;
        };
        if (choices !== undefined) {
          if (
            !Array.isArray(choices) ||
            !choices.length ||
            choices.length > 32 ||
            !choices.every(fits)
          ) {
            return invalid(
              'expected 1 to 32 strings of a valid length in enum'
            );
          }
          const names = choices.map(choice => JSON.stringify(choice));
          const text = `expected ${names.join(' or ')}`;
          return (value, path) =>
            fits(value) && choices.includes(value)
              ? undefined
              : { path, text, isChoice: true };
        }
        return (value, path) => {
          if (fits(value)) {
            return undefined;
          }
          const text =
            typeof value !== 'string'
              ? 'expected a string'
              : Array.from(value).length > maxLength
                ? `too long, at most ${maxLength} characters`
                : `too short, at least ${minLength} characters`;
          return { path, text };
        };
      }
      case 'number':
      case 'integer': {
        only('type', 'minimum', 'maximum');
        const { minimum = -Infinity, maximum = Infinity, type } = definition;
        const isBound = (value: unknown, open: number): value is number =>
          typeof value === 'number' &&
          (Number.isFinite(value) || value === open);
        if (
          !isBound(minimum, -Infinity) ||
          !isBound(maximum, Infinity) ||
          minimum > maximum
        ) {
          return invalid('expected minimum and maximum in order');
        }
        return (value, path) => {
          const text =
            typeof value !== 'number' || !Number.isFinite(value)
              ? 'expected a number'
              : type === 'integer' && !Number.isSafeInteger(value)
                ? 'expected a whole number'
                : value < minimum
                  ? `expected at least ${minimum}`
                  : value > maximum
                    ? `expected at most ${maximum}`
                    : undefined;
          return text === undefined ? undefined : { path, text };
        };
      }
      case 'boolean':
        only('type');
        return expect(
          value => typeof value === 'boolean',
          'expected a boolean'
        );
      case 'null':
        only('type');
        return expect(value => value === null, 'expected null');
      case 'array': {
        only('type', 'items', 'maxItems', 'minItems');
        const { maxItems, minItems = 0 } = definition;
        if (!count(maxItems, 100) || !count(minItems, maxItems)) {
          return invalid(
            'expected maxItems up to 100, and no less than minItems'
          );
        }
        const child = compile(definition.items, depth + 1, inside('items'));
        return (value, path) => {
          if (!Array.isArray(value)) {
            return { path, text: 'expected an array' };
          }
          if (value.length < minItems) {
            return { path, text: `expected at least ${minItems} items` };
          }
          if (value.length > maxItems) {
            return { path, text: `expected at most ${maxItems} items` };
          }
          for (const [index, item] of value.entries()) {
            const problem = child(item, `${path}[${index}]`);
            if (problem) {
              return problem;
            }
          }
          return undefined;
        };
      }
      case 'object': {
        only('type', 'properties', 'required', 'additionalProperties');
        const { properties, required, additionalProperties } = definition;
        if (!record(properties) || Object.keys(properties).length > 32) {
          return invalid('expected up to 32 properties');
        }
        if (
          !Array.isArray(required) ||
          new Set(required).size !== required.length ||
          !required.every(
            (key): key is string =>
              typeof key === 'string' && Object.hasOwn(properties, key)
          )
        ) {
          return invalid('expected required to list properties once');
        }
        assert(
          additionalProperties === false,
          'expected additionalProperties: false'
        );
        const children = new Map(
          Object.entries(properties).map(([key, child]) => {
            assert(
              !!key && key.length <= 64 && !forbidden.has(key),
              'expected property names of 1 to 64 characters'
            );
            return [key, compile(child, depth + 1, inside(key))];
          })
        );
        return (value, path) => {
          if (!record(value)) {
            return { path, text: 'expected an object' };
          }
          const member = (key: string) => (path ? `${path}.${key}` : key);
          let first: Problem | undefined;
          for (const [key, child] of children) {
            const at = member(key);
            if (Object.hasOwn(value, key)) {
              const problem = child(value[key] as AIJson, at);
              if (problem?.isChoice && problem.path === at) {
                return problem;
              }
              first ??= problem && { ...problem, isChoice: false };
            } else if (required.includes(key)) {
              first ??= { path: at, text: 'missing', isMissing: true };
            }
          }
          const unknown = Object.keys(value).find(key => !children.has(key));
          return (
            first ??
            (unknown === undefined
              ? undefined
              : { path: member(unknown), text: 'unknown property' })
          );
        };
      }
      default:
        return invalid('unknown type');
    }
  };
  const check = compile(schema, 0, '');
  return {
    schema: schema as AIToolSchema,
    validate: (value: AIJson) => !check(value, ''),
    explain(value: AIJson) {
      const problem = check(value, '');
      return (
        problem &&
        plainText(`${problem.path || 'value'}: ${problem.text}`, maxProblem)
      );
    },
  };
}

/** One line, without characters that could reorder or hide what follows. */
export function plainText(value: string, maximum: number) {
  const text = value
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]+/gu, ' ')
    .trim();
  const characters = Array.from(text);
  return characters.length > maximum
    ? characters.slice(0, maximum - 1).join('') + '…'
    : text;
}
