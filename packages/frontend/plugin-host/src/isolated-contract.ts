import { z } from 'zod';

import { PluginError } from './errors';
import type { Manifest } from './manifest';

export const programFile = 'dist/program.json' as const;
export const maxProgramBytes = 32 * 1024;
const invalid = () => new PluginError('invalid', 'Invalid isolated program');
const key = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/);
export const isolatedScalar = z.union([
  z
    .string()
    .max(512)
    .refine(
      value => !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(value)
    ),
  z.number().int().safe(),
  z.boolean(),
]);
const input = z.union([isolatedScalar, z.object({ from: key }).strict()]);
const step = z.discriminatedUnion('op', [
  z.object({ op: z.literal('platform'), as: key }).strict(),
  z
    .object({
      op: z.literal('feature'),
      as: key,
      name: z
        .string()
        .max(64)
        .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
    })
    .strict(),
  z
    .object({ op: z.literal('read'), as: key, key, fallback: isolatedScalar })
    .strict(),
  z
    .object({ op: z.literal('add'), as: key, left: input, right: input })
    .strict(),
  z
    .object({
      op: z.literal('text'),
      as: key,
      parts: z.array(input).min(1).max(16),
    })
    .strict(),
  z
    .object({
      op: z.literal('choose'),
      as: key,
      when: input,
      yes: input,
      no: input,
    })
    .strict(),
]);
const command = z
  .object({
    id: z.string().min(1).max(200),
    steps: z.array(step).min(1).max(16),
    result: input,
    save: z.object({ key, value: input }).strict().optional(),
  })
  .strict();
const program = z
  .object({ version: z.literal(1), commands: z.array(command).min(1).max(16) })
  .strict();
export type IsolatedProgram = z.infer<typeof program>;
export type IsolatedCommand = z.infer<typeof command>;
export type IsolatedValue = z.infer<typeof isolatedScalar>;
export type IsolatedInput = z.infer<typeof input>;

export function validateIsolatedProgram(
  manifest: Manifest,
  raw: unknown
): IsolatedProgram {
  const parsed = program.safeParse(raw);
  if (!parsed.success || manifest.tier !== 'isolated') throw invalid();
  const ids = new Set(manifest.contributes.commands.map(command => command.id));
  const storage = manifest.capabilities.includes('storage');
  let reads = false;
  for (const item of parsed.data.commands) {
    if (!ids.delete(item.id)) throw invalid();
    const seen = new Set<string>();
    const keys = new Set<string>();
    const check = (input: IsolatedInput) => {
      if (typeof input === 'object' && !seen.has(input.from)) throw invalid();
    };
    for (const instruction of item.steps) {
      if (seen.has(instruction.as)) throw invalid();
      switch (instruction.op) {
        case 'read':
          keys.add(instruction.key);
          reads = true;
          break;
        case 'add':
          check(instruction.left);
          check(instruction.right);
          break;
        case 'text':
          instruction.parts.forEach(check);
          break;
        case 'choose':
          check(instruction.when);
          check(instruction.yes);
          check(instruction.no);
          break;
      }
      seen.add(instruction.as);
    }
    check(item.result);
    if (item.save) {
      if (!keys.has(item.save.key)) throw invalid();
      check(item.save.value);
    }
  }
  if (ids.size || reads !== storage) throw invalid();
  return parsed.data;
}

export async function readIsolatedProgram(manifest: Manifest, blob: Blob) {
  if (blob.size > maxProgramBytes)
    throw new PluginError('limit', 'Isolated program too large');
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(
      await blob.arrayBuffer()
    );
    return validateIsolatedProgram(manifest, JSON.parse(text));
  } catch {
    throw invalid();
  }
}
