import { createHash } from 'node:crypto';

import { createRetryKey } from '@affine/realtime/record-commit';
import { recordKey } from '@affine/realtime/records';
import { z } from 'zod';

// Operator vocabulary only. No interpolation, arbitrary header values,
// executable expressions, prototype traversal or unchecked destination URLs.
const token = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,47}$/)
  .refine(key => !Object.hasOwn(Object.prototype, key) && key !== 'prototype');
const path = z.array(token).min(1).max(6);
const header = z
  .string()
  .regex(/^x-[a-z][a-z0-9-]{0,47}$/)
  .refine(
    key =>
      !/^x-(?:forwarded|http|method|rewrite|original|real-|affine-|csrf|api-|auth|request-)/.test(
        key
      )
  );
export const signatureShape = z
  .object({
    algorithm: z.enum(['sha256', 'sha512']),
    encoding: z.enum(['hex', 'base64url']),
    revision: header,
    timestamp: header,
    signature: header,
  })
  .strict()
  .refine(m => new Set([m.revision, m.timestamp, m.signature]).size === 3);
export const nativeSignature = {
  algorithm: 'sha256',
  encoding: 'hex',
  revision: 'x-affine-connection-revision',
  timestamp: 'x-affine-timestamp',
  signature: 'x-affine-signature',
} as const;
const shape = z
  .object({
    signature: signatureShape,
    eventId: path,
    fields: z
      .array(z.object({ field: recordKey, path }).strict())
      .min(1)
      .max(32),
    binding: path.optional(),
  })
  .strict();
function disjoint(map: z.infer<typeof shape>, more: (string[] | undefined)[]) {
  const keys = map.fields.map(f => f.field);
  if (new Set(keys).size !== keys.length) return false;
  const paths = [
    map.eventId,
    map.binding,
    ...map.fields.map(f => f.path),
    ...more,
  ].filter((v): v is string[] => !!v);
  return paths.every(
    (p, i) => !paths.some((q, j) => i !== j && p.every((v, k) => q[k] === v))
  );
}
const response = z
  .object({
    status: token,
    next: token,
    accepted: z.union([z.literal(200), z.literal(201), z.literal(202)]),
  })
  .strict()
  .refine(r => r.status !== r.next);
export type AdapterResponse = z.infer<typeof response>;
export const receiveMapping = shape
  .extend({
    sequence: path,
    issuedAt: path.optional(),
    response: response.optional(),
  })
  .refine(m => disjoint(m, [m.sequence, m.issuedAt]));
export const sendMapping = shape
  .extend({
    id: path,
    action: path,
    at: path,
  })
  .refine(m => disjoint(m, [m.id, m.action, m.at]));

export function mapsFields(direction?: {
  fields: string[];
  adapter?: z.infer<typeof shape>;
}) {
  if (!direction?.adapter) return true;
  return (
    direction.adapter.fields.length === direction.fields.length &&
    direction.adapter.fields.every(m => direction.fields.includes(m.field))
  );
}

function at(input: unknown, path: string[]) {
  let value = input;
  for (const key of path) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      !Object.hasOwn(value, key)
    )
      return;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

// For a service with non-UUID event IDs use its signed creation time and
// stable identity. Advancing the signature timestamp cannot renew an event.
function identity(id: unknown, at: unknown) {
  if (
    typeof id !== 'string' ||
    !/^[A-Za-z0-9._~-]{1,192}$/.test(id) ||
    typeof at !== 'number' ||
    !Number.isSafeInteger(at) ||
    at < 1 ||
    at > Date.now() + 300000
  )
    return;
  const hash = createHash('sha256').update(id).digest('hex');
  return (
    createRetryKey(at).slice(0, 15) +
    hash.slice(0, 3) +
    '-8' +
    hash.slice(3, 6) +
    '-' +
    hash.slice(6, 18)
  );
}

export function mapIncoming(
  input: unknown,
  map: z.infer<typeof receiveMapping>
) {
  const id = at(input, map.eventId);
  const eventId = map.issuedAt ? identity(id, at(input, map.issuedAt)) : id;
  const sequence = at(input, map.sequence);
  const values: Record<string, unknown> = Object.create(null);
  for (const source of map.fields) {
    const value = at(input, source.path);
    if (value !== undefined) values[source.field] = value;
  }
  return {
    eventId,
    sequence,
    values,
    ...(map.binding ? { binding: at(input, map.binding) } : {}),
  };
}

function assign(
  target: Record<string, unknown>,
  path: string[],
  value: unknown
) {
  let current = target;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    if (!Object.hasOwn(current, key)) current[key] = Object.create(null);
    current = current[key] as Record<string, unknown>;
  }
  current[path[path.length - 1]] = value;
}

export function mapOutgoing(
  input: {
    id: string;
    action: string;
    eventId: string;
    at: number;
    values: Record<string, unknown>;
    binding?: unknown;
  },
  map: z.infer<typeof sendMapping>
) {
  const result: Record<string, unknown> = Object.create(null);
  for (const key of ['eventId', 'action', 'id', 'at'] as const)
    assign(result, map[key], input[key]);
  for (const target of map.fields)
    if (Object.hasOwn(input.values, target.field))
      assign(result, target.path, input.values[target.field]);
  if (map.binding && input.binding) assign(result, map.binding, input.binding);
  return result;
}
