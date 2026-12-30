import { createHash, randomUUID } from 'node:crypto';

import {
  fitsSubmission,
  generatedSubmissionFields,
  type SubmissionConfig,
  submissionConfig,
  type SubmissionEndpoint,
  submissionEndpoint,
} from '@affine/realtime/record-submissions';
import { recordId, type RecordValues } from '@affine/realtime/records';
import { Prisma } from '@prisma/client';
import { z } from 'zod';

import { durableScope } from './authority';
import type { RecordRights } from './permissions';

export const submissionColumns = Prisma.sql`endpoint_id AS endpoint,revision AS version,scope,config,
  invite_digest AS invite,accepted,expires_at AS expires,credential_digest AS credential,
  schema_digest AS binding,suspended`;
export const storedSubmission = z
  .object({
    endpoint: recordId,
    version: recordId,
    credential: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    binding: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    suspended: z.boolean().optional(),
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
      !!row.config.persistent === !!row.credential &&
      !!row.config.persistent === !!row.binding &&
      (!row.suspended || !!row.config.persistent) &&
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
  // The submitter must never choose the authorization scope.
  const scope = rights.schema.scope;
  const fixed = config.fixed ?? {};
  if (
    scope &&
    (config.fields.includes(scope.field) || !Object.hasOwn(fixed, scope.field))
  )
    return false;

  // Match intake's write check against the proposed scope, including fields
  // filled by the owner or server. A role held elsewhere cannot authorize it.
  return mayWriteSubmission(rights, randomUUID(), fixed, [
    ...config.fields,
    ...Object.keys(fixed),
    ...generatedSubmissionFields(rights.schema),
  ]);
}

export function mayWriteSubmission(
  rights: RecordRights,
  id: string,
  values: RecordValues,
  keys: string[] = Object.keys(values)
) {
  const candidate = rights.proposed({ id, values });
  return (
    !!candidate?.writable('create', id, keys) &&
    candidate.can('automate', id) &&
    keys.every(key => candidate.can('automate', id, key))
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
    ...(config.persistent
      ? { persistent: true, suspended: !!row.suspended }
      : {}),
    active:
      !row.suspended &&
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
