import { createHash } from 'node:crypto';

import {
  fitsSubmission,
  generatedSubmissionFields,
  type SubmissionConfig,
  submissionConfig,
  type SubmissionEndpoint,
  submissionEndpoint,
} from '@affine/realtime/record-submissions';
import { recordId } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { durableScope } from './authority';
import type { RecordRights } from './permissions';

export const submissionColumns = Prisma.sql`endpoint_id AS endpoint,revision AS version,scope,config,
  invite_digest AS invite,accepted,expires_at AS expires`;
export const storedSubmission = z
  .object({
    endpoint: recordId,
    version: recordId,
    scope: durableScope,
    config: submissionConfig,
    invite: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    accepted: z.number().int().min(0).max(1000),
    expires: z.date(),
  })
  .strict()
  .refine(
    row =>
      row.config.expiresAt === row.expires.getTime() &&
      (row.config.audience === 'invited') === !!row.invite &&
      row.accepted <= row.config.limit
  );
export type StoredSubmission = z.infer<typeof storedSubmission>;

export function invitationDigest(endpoint: string, email: string) {
  return createHash('sha256')
    .update(JSON.stringify([endpoint, email.trim().toLowerCase()]))
    .digest('hex');
}
export function mayAdministerSubmissions(rights: RecordRights) {
  return (
    rights.can('administer') &&
    rights.can('view') &&
    rights.can('create') &&
    rights.can('automate') &&
    !rights.access.guest
  );
}
export function mayEnableSubmission(
  rights: RecordRights,
  config: SubmissionConfig
) {
  if (
    !mayAdministerSubmissions(rights) ||
    !fitsSubmission(rights.schema, config)
  )
    return false;
  const protectedField = (field: string) =>
    rights.enrollment.policy.restrictions.some(
      rule =>
        rule.type === rights.schema.type && rule.field === field && !rule.record
    );
  if (config.fields.some(protectedField)) return false;
  return [
    ...config.fields,
    ...Object.keys(config.fixed ?? {}),
    ...generatedSubmissionFields(rights.schema),
  ].every(
    key =>
      rights.can('view', undefined, key) &&
      rights.can('create', undefined, key) &&
      rights.can('automate', undefined, key)
  );
}

export function endpointSummary(
  row: StoredSubmission,
  rights: RecordRights
): SubmissionEndpoint {
  const { scope, config } = row;
  const { identity } = scope;
  if (
    identity.workspaceId !== rights.identity.workspaceId ||
    identity.extensionId !== rights.identity.extensionId ||
    scope.type !== rights.schema.type
  )
    throw new Error('Invalid submission scope');
  return submissionEndpoint.parse({
    endpoint: row.endpoint,
    version: row.version,
    type: scope.type,
    fields: config.fields,
    audience: config.audience,
    limit: config.limit,
    accepted: row.accepted,
    expiresAt: config.expiresAt,
    active:
      config.expiresAt > Date.now() &&
      row.accepted < config.limit &&
      scope.policyVersion === rights.enrollment.policyVersion &&
      scope.enrollmentId === rights.enrollment.enrollmentId &&
      scope.version === rights.schema.version &&
      identity.packageDigest === rights.identity.packageDigest &&
      identity.packageVersion === rights.identity.packageVersion &&
      scope.generation === rights.access.generation.toString(),
  });
}
