import { z } from 'zod';

import type { AccessContext } from './access-session';
import { completionMatcher } from './completion';
import type { GetNote } from './doc-edit';
import {
  type Edit,
  editingTargets,
  type Field,
  replaceable,
} from './editing-fields';
import { parse } from './errors';
import { endingHere, lineBefore } from './input-rules';
import { abortable, assertSynchronous, bounded } from './lifetime';

const safe = (value: string) =>
  !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value);
const label = (max: number) =>
  z
    .string()
    .max(max)
    .refine(v => !!v.trim() && safe(v));
const replacement = z.string().min(1).max(2048).refine(safe);
const choices = z
  .array(z.object({ title: label(128), text: replacement.optional() }).strict())
  .max(6);
type Validator = (input: {
  field: Field;
  text: string;
  offset: number;
}) => unknown;
type Rule = (match: RegExpExecArray, field: Field) => unknown;
type Provider = (
  query: string,
  request: { field: Field; signal: AbortSignal }
) => unknown;
const pattern = z.instanceof(RegExp).refine(re => re.source.length <= 256);
const schema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    targets: z
      .array(z.enum(editingTargets))
      .min(1)
      .max(editingTargets.length)
      .refine(values => new Set(values).size === values.length),
    validate: z.custom<Validator>(fn => typeof fn === 'function').optional(),
    rule: z
      .object({
        match: pattern,
        replace: z.custom<Rule>(fn => typeof fn === 'function'),
      })
      .strict()
      .optional(),
    completion: z
      .object({
        trigger: z.union([label(20), pattern]),
        provide: z.custom<Provider>(fn => typeof fn === 'function'),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(value => !!(value.validate || value.rule || value.completion));

export function editingSource(
  context: AccessContext,
  raw: unknown,
  get: GetNote
) {
  const { entry, check } = context;
  check('editor.fields');
  check('notes.read');
  const { id, targets, validate, rule, completion } = parse(schema, raw);
  const required =
    rule || completion
      ? (['editor.fields', 'notes.read', 'workspace.write'] as const)
      : (['editor.fields', 'notes.read'] as const);
  if (rule || completion) check('workspace.write');
  const find = completion && completionMatcher(completion.trigger);
  const match = rule && endingHere(rule.match);
  const allowed = match && completionMatcher(match);
  const checkText =
    validate && entry.lifetime.timed('editor:fields.validate', validate);
  const replace =
    rule && entry.lifetime.timed('editor:fields.rule', rule.replace);
  const provide =
    completion &&
    entry.lifetime.timed('editor:fields.completion', completion.provide);
  return {
    key: JSON.stringify([entry.manifest.id, id]),
    targets,
    context,
    get,
    required,
    validate:
      checkText &&
      (({ field, before, offset }: Edit) => {
        const result = checkText({ field: { ...field }, text: before, offset });
        assertSynchronous(result, 'Editing validators');
        if (result !== undefined) return parse(label(256), result);
        return;
      }),
    rule:
      match &&
      allowed &&
      replace &&
      ((edit: Edit) => {
        const { line, start } = currentLine(edit);
        const found = match.exec(line);
        if (!found?.[0] || !allowed(line)) return;
        const at = start + found.index;
        if (!replaceable(edit, at)) return;
        const result = replace(found, { ...edit.field });
        assertSynchronous(result, 'Editing rules');
        if (result === undefined) return;
        const text = parse(replacement, result);
        if (
          text !== edit.before.slice(at, edit.offset) &&
          replaceable(edit, at, text)
        )
          return { start: at, text };
        return;
      }),
    complete:
      find &&
      provide &&
      (async (edit: Edit, signal: AbortSignal) => {
        const { line, start } = currentLine(edit);
        const hit = find(line);
        if (!hit || hit.query.length > 100 || !safe(hit.query)) return [];
        const at = start + hit.start;
        if (!replaceable(edit, at)) return [];
        const timer = new AbortController();
        const pending = AbortSignal.any([signal, timer.signal]);
        const result = await bounded(
          () =>
            abortable(
              pending,
              Promise.resolve(
                provide(hit.query, {
                  field: { ...edit.field },
                  signal: pending,
                })
              )
            ),
          3000
        ).catch(error => {
          timer.abort();
          throw error;
        });
        signal.throwIfAborted();
        return parse(choices, result).flatMap(({ title, text = title }) =>
          replaceable(edit, at, text)
            ? [{ item: { title, text }, start: at }]
            : []
        );
      }),
  };
}
export type Source = ReturnType<typeof editingSource>;

/** Bound the input to extension expressions. Long lines can still be validated. */
function currentLine({ before, offset }: Edit) {
  const { line, start } = lineBefore(before, offset);
  return { line: line.length <= 512 ? line : '', start };
}
