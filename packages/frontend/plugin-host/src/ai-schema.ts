import { AIError } from './ai';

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
    | { oneOf: AIToolSchema[] }
    | { type: 'string'; maxLength: number; minLength?: number; enum?: string[] }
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
        required: string[];
        additionalProperties: false;
      }
  );

const forbidden = new Set(['__proto__', 'prototype', 'constructor']);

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
  let nodes = 0;
  let characters = 0;
  const countCharacters = (length: number) => {
    characters += length;
    if (characters > maximumBytes) {
      throw new AIError('limit_exceeded');
    }
  };
  const visit = (value: unknown, depth: number): AIJson => {
    nodes++;
    if (depth > maximumDepth || nodes > 4096) {
      throw new AIError('limit_exceeded');
    }
    if (value === null || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      countCharacters(value.length);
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
          value.length > 1024 ||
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
      const entries = Object.entries(descriptors);
      if (entries.length > 128) {
        throw new AIError('limit_exceeded');
      }
      for (const [key, descriptor] of entries) {
        countCharacters(key.length);
        if (
          forbidden.has(key) ||
          !descriptor.enumerable ||
          !('value' in descriptor)
        ) {
          throw new AIError('invalid_request');
        }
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

export function compileAIToolSchema(input: unknown) {
  const schema = copyAIJson(input, 16_384, 32);
  let nodes = 0;
  const compile = (
    definition: unknown,
    depth: number
  ): ((value: AIJson) => boolean) => {
    nodes++;
    if (!record(definition) || nodes > 128 || depth > 8) {
      throw new AIError('invalid_request');
    }
    const keys = new Set(['type', 'description']);
    if (
      definition.description !== undefined &&
      (typeof definition.description !== 'string' ||
        definition.description.length > 400)
    ) {
      throw new AIError('invalid_request');
    }
    if (Object.hasOwn(definition, 'oneOf')) {
      if (
        Object.keys(definition).some(
          key => key !== 'oneOf' && key !== 'description'
        ) ||
        !Array.isArray(definition.oneOf) ||
        definition.oneOf.length < 2 ||
        definition.oneOf.length > 4
      ) {
        throw new AIError('invalid_request');
      }
      const branches = definition.oneOf.map(branch =>
        compile(branch, depth + 1)
      );
      return value => {
        let matches = 0;
        for (const branch of branches) {
          if (branch(value) && ++matches > 1) return false;
        }
        return matches === 1;
      };
    }
    let validate: (value: AIJson) => boolean;
    switch (definition.type) {
      case 'string': {
        for (const key of ['maxLength', 'minLength', 'enum']) {
          keys.add(key);
        }
        const { maxLength, enum: choices } = definition;
        const minLength = definition.minLength ?? 0;
        if (
          !count(maxLength, 16_384) ||
          !count(minLength, maxLength) ||
          (choices !== undefined &&
            (!Array.isArray(choices) ||
              !choices.length ||
              choices.length > 32 ||
              choices.some(
                value =>
                  typeof value !== 'string' ||
                  Array.from(value).length > maxLength ||
                  Array.from(value).length < minLength
              )))
        ) {
          throw new AIError('invalid_request');
        }
        validate = value =>
          typeof value === 'string' &&
          Array.from(value).length >= minLength &&
          Array.from(value).length <= maxLength &&
          (!choices || choices.includes(value));
        break;
      }
      case 'number':
      case 'integer': {
        keys.add('minimum');
        keys.add('maximum');
        const { minimum, maximum, type } = definition;
        if (
          (minimum !== undefined &&
            (typeof minimum !== 'number' || !Number.isFinite(minimum))) ||
          (maximum !== undefined &&
            (typeof maximum !== 'number' || !Number.isFinite(maximum))) ||
          (typeof minimum === 'number' &&
            typeof maximum === 'number' &&
            minimum > maximum)
        ) {
          throw new AIError('invalid_request');
        }
        validate = value =>
          typeof value === 'number' &&
          Number.isFinite(value) &&
          (type !== 'integer' || Number.isSafeInteger(value)) &&
          (minimum === undefined || value >= (minimum as number)) &&
          (maximum === undefined || value <= (maximum as number));
        break;
      }
      case 'boolean':
        validate = value => typeof value === 'boolean';
        break;
      case 'null':
        validate = value => value === null;
        break;
      case 'array': {
        for (const key of ['items', 'maxItems', 'minItems']) {
          keys.add(key);
        }
        const { maxItems } = definition;
        const minItems = definition.minItems ?? 0;
        if (!count(maxItems, 100) || !count(minItems, maxItems)) {
          throw new AIError('invalid_request');
        }
        const child = compile(definition.items, depth + 1);
        validate = value =>
          Array.isArray(value) &&
          value.length >= minItems &&
          value.length <= maxItems &&
          value.every(child);
        break;
      }
      case 'object': {
        for (const key of ['properties', 'required', 'additionalProperties']) {
          keys.add(key);
        }
        const { properties, required, additionalProperties } = definition;
        if (
          !record(properties) ||
          Object.keys(properties).length > 32 ||
          !Array.isArray(required) ||
          new Set(required).size !== required.length ||
          required.some(
            key => typeof key !== 'string' || !Object.hasOwn(properties, key)
          ) ||
          additionalProperties !== false
        ) {
          throw new AIError('invalid_request');
        }
        const children = new Map(
          Object.entries(properties).map(([key, child]) => {
            if (!key || key.length > 64 || forbidden.has(key)) {
              throw new AIError('invalid_request');
            }
            return [key, compile(child, depth + 1)];
          })
        );
        validate = value =>
          record(value) &&
          required.every(key => Object.hasOwn(value, key)) &&
          Object.entries(value).every(
            ([key, item]) => children.get(key)?.(item as AIJson) === true
          );
        break;
      }
      default:
        throw new AIError('invalid_request');
    }
    if (Object.keys(definition).some(key => !keys.has(key))) {
      throw new AIError('invalid_request');
    }
    return validate;
  };
  const validate = compile(schema, 0);
  return { schema: schema as AIToolSchema, validate };
}
