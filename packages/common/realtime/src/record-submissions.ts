import { z } from 'zod';

import {
  boundedValues,
  recordErrorCode,
  recordId,
  recordKey,
  recordReview,
  recordScope,
  type RecordType,
  type RecordValues,
  recordValues,
  validateRecord,
} from './records';

export const submissionBytes = 16 * 1024;
export const submissionLife = 30 * 24 * 60 * 60 * 1000;
export const submissionLimit = 16;
const fields = z
  .array(recordKey)
  .min(1)
  .max(16)
  .refine(items => new Set(items).size === items.length);
const payload = z.custom<RecordValues>(boundedValues).pipe(recordValues);
const audience = z.enum(['signed-in', 'invited', 'anonymous']);
const expiry = z.number().int().positive().safe();
const limit = z.number().int().min(1).max(1000);
const bytes = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value)).length;
export const submissionConfig = z
  .object({
    fields,
    fixed: payload.optional(),
    persistent: z.literal(true).optional(),
    audience,
    expiresAt: expiry,
    limit,
  })
  .strict();
export type SubmissionConfig = z.infer<typeof submissionConfig>;
export const submissionDraft = submissionConfig
  .extend({
    type: recordKey,
    inviteEmail: z.string().trim().max(254).email().optional(),
  })
  .refine(data => (data.audience === 'invited') === !!data.inviteEmail);
export type SubmissionDraft = z.infer<typeof submissionDraft>;
export const submissionEndpoint = z
  .object({
    type: recordKey,
    endpoint: recordId,
    version: recordId,
    fields,
    audience,
    expiresAt: expiry,
    limit,
    accepted: z.number().int().min(0).max(1000),
    active: z.boolean(),
    persistent: z.literal(true).optional(),
    suspended: z.boolean().optional(),
  })
  .strict()
  .refine(
    value =>
      !!value.persistent === (value.suspended !== undefined) &&
      (!value.suspended || !value.active) &&
      value.accepted <= value.limit &&
      (!value.active || value.accepted < value.limit)
  );
export type SubmissionEndpoint = z.infer<typeof submissionEndpoint>;
const target = { endpoint: recordId, version: recordId };
const verifier = z.string().regex(/^[a-f0-9]{64}$/);
export const submissionChange = z
  .discriminatedUnion('action', [
    z
      .object({
        action: z.literal('enable'),
        draft: submissionDraft,
        verifier: verifier.optional(),
      })
      .strict(),
    z
      .object({
        action: z.literal('renew'),
        ...target,
        draft: submissionDraft,
        verifier,
      })
      .strict(),
    z.object({ action: z.literal('rotate'), ...target, verifier }).strict(),
    z.object({ action: z.literal('suspend'), ...target }).strict(),
    z.object({ action: z.literal('revoke'), ...target }).strict(),
  ])
  .refine(change =>
    change.action === 'enable'
      ? !!change.draft.persistent === !!change.verifier
      : change.action !== 'renew' || !!change.draft.persistent
  );
export const submissionAudit = z
  .object({
    endpoint: recordId,
    action: z.enum(['enable', 'renew', 'rotate', 'suspend', 'revoke']),
    at: expiry,
    byYou: z.boolean(),
    accepted: z.number().int().min(0).max(1000),
  })
  .strict();
export type SubmissionAudit = z.infer<typeof submissionAudit>;
export type SubmissionChange = z.infer<typeof submissionChange>;
export const submissionRequest = recordScope.extend({
  task: z.discriminatedUnion('action', [
    z.object({ action: z.literal('submission-list') }).strict(),
    z.object({ action: z.literal('submission-audit') }).strict(),
    z
      .object({
        action: z.literal('submission-plan'),
        change: submissionChange,
      })
      .strict(),
  ]),
});
export const submissionApply = recordScope.extend({
  task: z
    .object({ action: z.literal('submission-apply'), change: submissionChange })
    .strict(),
  review: recordReview,
});
export const submissionReply = recordScope.extend({
  result: z.discriminatedUnion('status', [
    z.object({ status: z.literal('error'), code: recordErrorCode }).strict(),
    z
      .object({
        status: z.literal('list'),
        items: z.array(submissionEndpoint).max(submissionLimit),
      })
      .strict(),
    z
      .object({
        status: z.literal('review'),
        review: recordReview,
        before: submissionEndpoint.nullable(),
        validFor: z.number().int().min(0).max(120000),
      })
      .strict(),
    z
      .object({ status: z.literal('enabled'), item: submissionEndpoint })
      .strict(),
    z.object({ status: z.literal('revoked'), endpoint: recordId }).strict(),
    z
      .object({ status: z.literal('updated'), item: submissionEndpoint })
      .strict(),
    z
      .object({
        status: z.literal('audit'),
        items: z.array(submissionAudit).max(64),
      })
      .strict(),
  ]),
});
export type SubmissionRequest = z.infer<typeof submissionRequest>;
export type SubmissionApply = z.infer<typeof submissionApply>;
export type SubmissionReply = z.infer<typeof submissionReply>;

/** The public operation accepts neither an owner nor a destination address.
 * Field validation is independent of extension-supplied code. */
export const submissionBody = z
  .object({
    endpoint: recordId,
    deliveryId: recordId,
    fields: payload,
    credential: verifier.optional(),
  })
  .strict()
  .refine(
    value =>
      Object.keys(value.fields).length > 0 && bytes(value) <= submissionBytes
  );
export type SubmissionBody = z.infer<typeof submissionBody>;

export function generatedSubmissionFields(spec: RecordType) {
  return spec.fields
    .filter(field => field.required && field.unique && field.kind === 'text')
    .map(field => field.key);
}
export function fitsSubmission(
  spec: RecordType,
  config: SubmissionConfig,
  now = Date.now()
) {
  if (config.expiresAt <= now || config.expiresAt > now + submissionLife)
    return false;
  const fixed = config.fixed ?? {};
  if (bytes(fixed) > 4096) return false;
  const generated = new Set(generatedSubmissionFields(spec));
  const offered = new Set(config.fields);
  for (const key of [...config.fields, ...Object.keys(fixed)]) {
    const field = spec.fields.find(f => f.key === key);
    if (
      !field ||
      field.unique ||
      field.kind === 'reference' ||
      field.kind === 'attachment'
    )
      return false;
    if (
      offered.has(key) &&
      (Object.hasOwn(fixed, key) ||
        (field.write ?? spec.write) === 'admin' ||
        (field.read ?? spec.read) === 'admin')
    )
      return false;
  }
  for (const field of spec.fields) {
    if (
      field.required &&
      !generated.has(field.key) &&
      !Object.hasOwn(fixed, field.key) &&
      !offered.has(field.key)
    )
      return false;
  }
  for (const rule of spec.checks?.rules ?? []) {
    if (
      rule.kind === 'transition' &&
      Object.hasOwn(fixed, rule.field) &&
      !rule.initial.includes(String(fixed[rule.field]))
    )
      return false;
    if (
      rule.kind === 'requiredIf' &&
      fixed[rule.when] === rule.equals &&
      !Object.hasOwn(fixed, rule.field) &&
      !offered.has(rule.field)
    )
      return false;
  }
  return !validateRecord(spec, fixed).issues.some(
    issue => issue.code !== 'required' || Object.hasOwn(fixed, issue.field)
  );
}
