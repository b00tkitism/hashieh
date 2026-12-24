import assert from 'node:assert/strict';
import { test } from 'node:test';

import { loadModule } from './load-module.mjs';

const { copyAIJson, compileAIToolSchema } = await loadModule(
  '../src/ai-schema.ts'
);
const search = () => ({
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1, maxLength: 40 },
    take: { type: 'integer', minimum: 1, maximum: 10 },
  },
  required: ['query'],
  additionalProperties: false,
});

test('AI tool schemas enforce bounded nested JSON and reject extra fields', () => {
  const { validate } = compileAIToolSchema(search());
  assert(validate({ query: 'سلام', take: 3 }));
  for (const value of [
    {},
    { query: '' },
    { query: 'x', take: 1.5 },
    { query: 'x', take: 11 },
    { query: 'x', extra: true },
    { query: 'x'.repeat(41) },
  ]) {
    assert.equal(validate(value), false);
  }
  const list = compileAIToolSchema({
    type: 'array',
    maxItems: 2,
    items: search(),
  });
  assert(list.validate([{ query: 'a' }, { query: 'b' }]));
  assert.equal(
    list.validate([{ query: 'a' }, { query: 'b' }, { query: 'c' }]),
    false
  );
});

test('AI tool schemas reject unbounded, recursive, executable and unsupported schema forms', () => {
  for (const schema of [
    { type: 'string' },
    { type: 'array', items: search() },
    { ...search(), additionalProperties: true },
    { ...search(), required: ['absent'] },
    { ...search(), required: ['query', 'query'] },
    { type: 'string', maxLength: 10, pattern: '(a+)+' },
    { $ref: 'https://example.test/schema' },
    { type: 'number', minimum: 5, maximum: 4 },
    { type: 'string', minLength: 3, maxLength: 2 },
    { type: 'string', maxLength: 2, enum: ['long'] },
    {
      type: 'object',
      properties: { constructor: { type: 'null' } },
      required: [],
      additionalProperties: false,
    },
  ]) {
    assert.throws(() => compileAIToolSchema(schema), { name: 'AIError' });
  }
  const recursive = { type: 'array', maxItems: 1 };
  recursive.items = recursive;
  assert.throws(() => compileAIToolSchema(recursive), { name: 'AIError' });
});

test('AI JSON copying is detached, bounded in bytes and does not execute accessors or serializers', () => {
  const original = { nested: ['سلام', true, null, 2] };
  const copy = copyAIJson(original, 100);
  original.nested[0] = 'changed';
  assert.equal(copy.nested[0], 'سلام');
  const sparse = [];
  sparse.length = 2;
  for (const value of [
    undefined,
    NaN,
    Infinity,
    () => {},
    new Date(),
    sparse,
    {
      toJSON() {
        assert.fail();
      },
    },
    {
      get secret() {
        throw new Error('Accessors must not execute');
      },
    },
  ]) {
    assert.throws(() => copyAIJson(value, 100), { name: 'AIError' });
  }
  assert.throws(() => copyAIJson('سلام'.repeat(20), 100), {
    code: 'limit_exceeded',
  });
  assert.throws(
    () => copyAIJson(JSON.parse('{"__proto__":{"polluted":true}}'), 100),
    { code: 'invalid_request' }
  );
  assert.equal({}.polluted, undefined);
});

test('AI JSON copying leaves out undefined properties and nothing else', () => {
  const copy = copyAIJson({ a: undefined, b: [{ c: undefined, d: null }] }, 24);
  assert.deepEqual(copy, { b: [{ d: null }] });
  assert.deepEqual(Object.keys(copy), ['b']);
  for (const value of [
    [undefined],
    { a: () => {} },
    { constructor: undefined },
  ]) {
    assert.throws(() => copyAIJson(value, 100), { code: 'invalid_request' });
  }
});

test('AI schemas count Unicode characters and remain immutable relative to author objects', () => {
  const input = { type: 'string', maxLength: 1, enum: ['😀'] };
  const compiled = compileAIToolSchema(input);
  input.enum[0] = 'a';
  assert(compiled.validate('😀'));
  assert.equal(compiled.validate('a'), false);
  assert.equal(compiled.validate('😀😀'), false);
});

test('bounded schema alternatives require exactly one matching branch', () => {
  const schema = compileAIToolSchema({
    oneOf: [search(), { type: 'string', maxLength: 20 }],
  });
  assert(schema.validate({ query: 'hello' }));
  assert(schema.validate('hello'));
  assert.equal(schema.validate(null), false);
  const ambiguous = compileAIToolSchema({ oneOf: [search(), search()] });
  assert.equal(ambiguous.validate({ query: 'hello' }), false);
  for (const input of [
    { oneOf: [] },
    { oneOf: [search()] },
    { oneOf: Array.from({ length: 5 }, search) },
    { oneOf: [search(), search()], type: 'object' },
  ]) {
    assert.throws(() => compileAIToolSchema(input), { name: 'AIError' });
  }
  let deep = { type: 'null' };
  for (let index = 0; index < 9; index++)
    deep = { oneOf: [deep, { type: 'boolean' }] };
  assert.throws(() => compileAIToolSchema(deep), { name: 'AIError' });
});

test('schema wrapper depth is separate from semantic nesting and value limits', () => {
  const object = properties => ({
    type: 'object',
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  });
  const reference = {
    oneOf: [
      object({ key: { type: 'string', maxLength: 64 } }),
      object({ id: { type: 'string', maxLength: 256 } }),
    ],
  };
  const schema = object({
    operations: {
      type: 'array',
      maxItems: 32,
      items: {
        oneOf: [
          object({ source: reference }),
          object({ text: { type: 'string', maxLength: 2048 } }),
        ],
      },
    },
  });
  const compiled = compileAIToolSchema(schema);
  assert(compiled.validate({ operations: [{ source: { key: 'first' } }] }));
  assert.equal(
    compiled.validate({
      operations: [{ source: { key: 'first', id: 'existing' } }],
    }),
    false
  );
  let value = null;
  for (let index = 0; index < 14; index++) value = { child: value };
  assert.throws(() => copyAIJson(value, 4096), { code: 'limit_exceeded' });
  assert.throws(() => copyAIJson(value, 4096, 33), { code: 'invalid_request' });
});

test('only the bytes of a value limit how many parts it has', () => {
  const list = Array.from({ length: 20_000 }, () => 1);
  const object = Object.fromEntries(list.map((value, i) => [`k${i}`, value]));
  for (const value of [list, object, [list, [object]]]) {
    const bytes = JSON.stringify(value).length;
    assert.deepEqual(copyAIJson(value, bytes), value);
    assert.throws(() => copyAIJson(value, bytes - 1), {
      code: 'limit_exceeded',
    });
  }
});
