import { createHash, randomUUID } from 'node:crypto';

import {
  type SubmissionApply,
  submissionApply,
  submissionConfig,
  submissionLimit,
  type SubmissionReply,
  type SubmissionRequest,
  submissionRequest,
} from '@affine/realtime/record-submissions';
import { recordType, sameDefinition } from '@affine/realtime/records';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { RealtimeRegistry } from '../realtime/registry';
import {
  ExtensionAuthority,
  identityOf,
  scopeFor,
  type Transaction,
} from './authority';
import {
  forbidden,
  limit,
  type RecordRights,
  stale,
  unavailable,
  version,
} from './permissions';
import { scopeOf } from './record-store';
import {
  auditSubmission,
  auditTrail,
  mayUpdate,
  publishLease,
  retained,
  schemaBinding,
} from './record-submission-renewal';
import {
  endpointSummary,
  invitationDigest,
  mayAdministerSubmissions,
  mayEnableSubmission,
  type StoredSubmission,
  storedSubmission,
  submissionColumns,
} from './record-submission-store';

type Result = SubmissionReply['result'];
const invalid = { status: 'error', code: 'invalid' } as const;

@Injectable()
export class WorkspaceRecordSubmissions implements OnModuleInit {
  constructor(
    private readonly authority: ExtensionAuthority,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.records.submissions',
      input: submissionRequest,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.records.submissions.apply',
      input: submissionApply,
      handle: (user, input, ctx) => this.run(user.id, input, ctx?.connectionId),
    });
  }
  async run(
    actor: string,
    request: SubmissionRequest | SubmissionApply,
    connection?: string
  ): Promise<SubmissionReply> {
    const { type, version, authority } = request;
    const result = await this.authority.run<Result>(
      actor,
      request,
      connection,
      (tx, rights) =>
        connection
          ? this.manage(tx, rights, request, connection)
          : Promise.resolve(forbidden)
    );
    return { ...identityOf(request), authority, type, version, result };
  }
  private async manage(
    tx: Transaction,
    rights: RecordRights,
    request: SubmissionRequest | SubmissionApply,
    connection: string
  ): Promise<Result> {
    const { workspaceId: w, extensionId: e, type, task } = request;
    const scope = scopeOf(request);
    const writing = task.action === 'submission-apply';
    if (!rights.can('administer') || !rights.can('view') || rights.access.guest)
      return forbidden;
    const [current] = await tx.$queryRaw<{ definition: unknown }[]>`
     SELECT definition FROM extension_record_types WHERE ${scope}
     ${writing ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
    if (!current) return { status: 'error', code: 'not_found' };
    const schema = recordType.safeParse(current.definition);
    if (!schema.success || !sameDefinition(schema.data, rights.schema))
      return version;
    if (task.action === 'submission-audit') return auditTrail(tx, rights);
    if (task.action === 'submission-list') {
      const rows = await tx.$queryRaw<unknown[]>`SELECT ${submissionColumns}
         FROM extension_submission_endpoints WHERE ${scope} AND ${retained}
         ORDER BY endpoint_id LIMIT ${submissionLimit + 1}`;
      if (rows.length > submissionLimit) return limit;
      return {
        status: 'list',
        items: rows.map(row =>
          endpointSummary(storedSubmission.parse(row), rights)
        ),
      };
    }
    const { change } = task;
    let previous: StoredSubmission | undefined;
    let before = null;
    if (change.action === 'enable') {
      if (!mayAdministerSubmissions(rights)) return forbidden;
      if (
        change.draft.type !== type ||
        !mayEnableSubmission(rights, change.draft)
      )
        return invalid;
      const [count] = await tx.$queryRaw<
        { used: bigint }[]
      >`SELECT count(*) AS used
       FROM extension_submission_endpoints WHERE workspace_id=${w} AND extension_id=${e}`;
      if (count.used >= BigInt(submissionLimit)) return limit;
    } else {
      const [raw] = await tx.$queryRaw<unknown[]>`SELECT ${submissionColumns}
       FROM extension_submission_endpoints WHERE ${scope} AND endpoint_id=${change.endpoint}::uuid
       AND revision=${change.version}::uuid AND ${retained}
       ${writing ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
      if (!raw) return stale;
      previous = storedSubmission.parse(raw);
      before = endpointSummary(previous, rights);
      if (change.action !== 'revoke') {
        const problem = mayUpdate(rights, previous, change);
        if (problem) return problem;
      }
    }
    const bound = scopeFor(rights);
    const digest = createHash('sha256')
      .update(JSON.stringify(['submission', bound, change]))
      .digest('hex');
    if (task.action === 'submission-plan') {
      const until = Math.min(
        rights.until,
        Date.now() + 120000,
        'draft' in change
          ? change.draft.expiresAt
          : change.action === 'rotate'
            ? (previous?.config.expiresAt ?? 0)
            : Infinity
      );
      const review = this.authority.reserve(
        connection,
        rights.access.generation,
        digest,
        until
      );
      if (!review) return limit;
      return {
        status: 'review',
        before,
        validFor: Math.max(0, until - Date.now()),
        review,
      };
    }
    if (!('review' in request)) return forbidden;
    const until = this.authority.consume(
      connection,
      rights.access.generation,
      digest,
      request.review
    );
    if (!until) return stale;
    if (change.action === 'revoke') {
      const count =
        await tx.$executeRaw`DELETE FROM extension_submission_endpoints
        WHERE ${scope} AND endpoint_id=${change.endpoint}::uuid AND revision=${change.version}::uuid`;
      if (count !== 1) return stale;
      await auditSubmission(
        tx,
        rights,
        change.endpoint,
        'revoke',
        previous?.accepted ?? 0
      );
      this.authority.checkDeadline(until);
      return { status: 'revoked', endpoint: change.endpoint };
    }
    if (change.action !== 'enable') {
      if (!previous) return stale;
      const response = await publishLease(tx, rights, change, previous);
      this.authority.checkDeadline(until);
      return response;
    }
    const endpoint = randomUUID(),
      revision = randomUUID();
    const {
      fields,
      fixed,
      audience,
      limit: quota,
      expiresAt,
      inviteEmail,
    } = change.draft;
    const config = submissionConfig.parse({
      fields,
      fixed,
      audience,
      limit: quota,
      expiresAt,
      ...(change.draft.persistent ? { persistent: true } : {}),
    });
    const invite = inviteEmail ? invitationDigest(endpoint, inviteEmail) : null;
    const binding = config.persistent
      ? schemaBinding(rights.schema, config)
      : null;
    const [raw] = await tx.$queryRaw<
      unknown[]
    >`INSERT INTO extension_submission_endpoints
     (workspace_id,extension_id,type_id,endpoint_id,revision,scope,config,invite_digest,expires_at,credential_digest,schema_digest)
     VALUES(${w},${e},${type},${endpoint}::uuid,${revision}::uuid,${JSON.stringify(bound)}::jsonb,
       ${JSON.stringify(config)}::jsonb,${invite},${new Date(expiresAt)},${change.verifier ?? null},${binding})
     RETURNING ${submissionColumns}`;
    if (!raw) return unavailable;
    await auditSubmission(tx, rights, endpoint, 'enable', 0);
    this.authority.checkDeadline(until);
    return {
      status: 'enabled',
      item: endpointSummary(storedSubmission.parse(raw), rights),
    };
  }
}
