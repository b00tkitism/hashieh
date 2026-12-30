import { createHash, randomUUID } from 'node:crypto';

import { fileTransferMs } from '@affine/realtime/record-files';
import {
  migrationPlan,
  migrationPublishMs,
  migrationReviewMs,
} from '@affine/realtime/record-migration';
import {
  type Enrollment,
  enrollment,
  extendsRegistration,
  type PolicyReply,
  type PolicyRequest,
  recordId,
  type RecordIdentity,
  recordIdentity,
  type RecordRequest,
  type RecordReview,
  recordScope,
  recordType,
  sameDefinition,
  sameRegistration,
} from '@affine/realtime/records';
import { Injectable, type OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { z } from 'zod';

import { OnEvent, SpaceAccessDenied } from '../../base';
import { PermissionAccess, WorkspaceRole } from '../permission';
import { RealtimePublisher } from '../realtime/publisher';
import { realtimeWorkspaceRoom } from '../realtime/rooms';
import {
  forbidden,
  limit,
  RecordRights,
  stale,
  unavailable,
  version,
  type WorkspaceAccess,
} from './permissions';
import {
  carriedClaim,
  carryAuthorizations,
} from './record-authorization-carry';
import { planChoiceSets, saveChoiceSets } from './record-choices';
import { checkMigrationLedger } from './record-migration-ledger';
import {
  allowsQuota,
  applyQuota,
  ceiling,
  reviewRetention,
} from './record-quota';
import { advanceRetention, initializeRetention } from './record-retention';
import { ParsedEnrollments } from './record-scope-cache';
import { planScope, scopeTask, withinScopeQuota } from './record-scope-policy';
import { ScopeDirectory, type ScopeSelection } from './record-scopes';
import { scopeOf } from './record-store';
import { permitsWorkspaceExtension } from './workspace-policy';

export type Transaction = Prisma.TransactionClient;

// Persist only the authorization facts resolved by the server. No browser
// session or single-use interactive ticket is stored with background work.
export const durableScope = z
  .object({
    identity: recordIdentity,
    enrollmentId: recordId,
    policyVersion: recordId,
    generation: z.string().regex(/^[0-9]{1,20}$/),
    type: recordScope.shape.type,
    version: recordScope.shape.version,
  })
  .strict();
export type DurableScope = z.infer<typeof durableScope>;

export function scopeFor(rights: RecordRights): DurableScope {
  const { identity, enrollment, access, schema } = rights;
  return {
    identity: identityOf(identity),
    enrollmentId: enrollment.enrollmentId,
    policyVersion: enrollment.policyVersion,
    generation: access.generation.toString(),
    type: schema.type,
    version: schema.version,
  };
}
type Lease = {
  identity: RecordIdentity;
  connection: string;
  type: string;
  generation: bigint;
  expires: number;
  revision: string;
  enrollment: string;
};
type PolicyResult = PolicyReply['result'];
const expired = new Error('Extension permission expired before commit');

export function identifies(identity: RecordIdentity, request: RecordIdentity) {
  return (
    identity.workspaceId === request.workspaceId &&
    identity.accountId === request.accountId &&
    identity.extensionId === request.extensionId &&
    identity.packageVersion === request.packageVersion &&
    identity.packageDigest === request.packageDigest &&
    identity.protocol === request.protocol
  );
}

export const identityOf = (request: RecordIdentity): RecordIdentity => ({
  protocol: 1,
  workspaceId: request.workspaceId,
  accountId: request.accountId,
  extensionId: request.extensionId,
  packageDigest: request.packageDigest,
  packageVersion: request.packageVersion,
});

@Injectable()
export class ExtensionAuthority implements OnModuleInit {
  // A socket belongs to one API process. No lease survives a disconnect or
  // restart. Every use rechecks both the native grant and stored policy.
  private readonly leases = new Map<string, Lease>();
  private readonly parsedEnrollments = new ParsedEnrollments();
  private readonly decisions = new Map<
    string,
    { connection: string; generation: bigint; request: string; expires: number }
  >();
  constructor(
    private readonly ac: PermissionAccess,
    private readonly prisma: PrismaClient,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  async onModuleInit() {
    await this.prisma.$transaction(tx => initializeRetention(tx, ceiling), {
      timeout: 60000,
    });
  }

  @OnEvent('realtime.connection.disconnected', { suppressError: true })
  onDisconnect({ connectionId }: Events['realtime.connection.disconnected']) {
    for (const [id, d] of this.decisions)
      if (d.connection === connectionId) this.decisions.delete(id);
    for (const [id, lease] of this.leases)
      if (lease.connection === connectionId) this.leases.delete(id);
  }

  private async native(
    { workspaceId: w, accountId }: RecordIdentity,
    generation: bigint
  ): Promise<WorkspaceAccess | undefined> {
    const access = this.ac.user(accountId).workspace(w);
    const { permissions: p, role } = await access.permissions();
    if (
      !p['Workspace.Read'] ||
      !p['Workspace.Sync'] ||
      !p['Workspace.Properties.Read']
    )
      return;
    const canWrite = await access.doc(w).can('Doc.Update');
    return {
      role: !canWrite
        ? 'viewer'
        : p['Workspace.Properties.Update'] &&
            p['Workspace.Settings.Update'] &&
            p['Workspace.Users.Manage']
          ? 'admin'
          : 'editor',
      generation,
      guest: role === null || role === WorkspaceRole.External,
    };
  }

  /** Resolve a participant against the same locked membership generation,
   * package, policy and schema. The caller must enforce their specific action
   * and the earliest expiry of every participant before committing. */
  async asAccount(tx: Transaction, rights: RecordRights, accountId: string) {
    const identity = { ...rights.identity, accountId };
    const [guard] = await tx.$queryRaw<
      { generation: bigint }[]
    >`SELECT generation FROM workspace_sync_permission_generations WHERE workspace_id=${identity.workspaceId} FOR SHARE`;
    if (guard?.generation !== rights.access.generation) return;
    const native = await this.native(identity, guard.generation);
    if (!native) return;
    const target = new RecordRights(
      identity,
      {
        ...native,
        scopes: rights.access.scopes,
        background: rights.access.background,
      },
      rights.enrollment,
      rights.schema
    );
    return target.can('view') ? target : undefined;
  }

  private async locked<T>(
    actor: string,
    identity: RecordIdentity,
    exclusive: boolean,
    work: (
      tx: Transaction,
      native: WorkspaceAccess,
      current: Enrollment | null
    ) => Promise<T>,
    write = false,
    background = false,
    needRows: boolean | ScopeSelection = false,
    timeout?: number
  ): Promise<T | typeof forbidden | typeof unavailable> {
    const { workspaceId: w, extensionId: e } = identity;
    if (actor !== identity.accountId)
      throw new SpaceAccessDenied({ spaceId: w });
    if (!background)
      await this.ac.user(actor).workspace(w).assert('Workspace.Sync');
    try {
      let directory: ScopeDirectory | undefined;
      const result = await this.prisma.$transaction(
        async tx => {
          // Use the native membership mutation order. The generation trigger
          // covers workspace and document policies and direct grants as well.
          const root = await tx.$queryRaw<
            { id: string }[]
          >`SELECT id FROM workspaces WHERE id=${w}
          ${exclusive ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`}`;
          if (!root.length) return forbidden;
          await tx.$executeRaw`INSERT INTO workspace_sync_permission_generations(workspace_id)
          SELECT id FROM workspaces WHERE id=${w} ON CONFLICT DO NOTHING`;
          const [guard] = await tx.$queryRaw<{ generation: bigint }[]>`
          SELECT generation FROM workspace_sync_permission_generations WHERE workspace_id=${w} FOR SHARE`;
          if (!guard) return forbidden;
          if (!(await permitsWorkspaceExtension(tx, identity)))
            return forbidden;
          const native = await this.native(identity, guard.generation);
          if (!native) return forbidden;
          const [stored] = await tx.$queryRaw<
            unknown[]
          >`SELECT enrollment_id AS "enrollmentId", revision AS "policyVersion",
          package_version AS "packageVersion",package_digest AS "packageDigest",policy,definitions,
          approved_by AS "approvedBy", floor(extract(epoch from approved_at)*1000)::float8 AS "approvedAt"
          FROM extension_authorizations WHERE workspace_id=${w} AND extension_id=${e}
          ${exclusive || write ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
          const current = this.parsedEnrollments.read(w, e, stored);
          if (current === undefined) return unavailable;
          if (needRows && current?.definitions.some(d => d.scope)) {
            directory = await ScopeDirectory.load(
              tx,
              identity,
              current,
              needRows === true ? undefined : needRows
            );
            native.scopes = directory;
          }
          if (background) native.background = true;
          return work(tx, native, current);
        },
        timeout ? { timeout } : undefined
      );
      if (directory?.moved) {
        this.publisher?.publishChanged(
          'workspace.records.policy.changed',
          { workspaceId: w },
          'record-policy-updated',
          { room: realtimeWorkspaceRoom(w, 'record-policy') }
        );
      }
      return result;
    } catch (error) {
      if (error === expired) return forbidden;
      throw error;
    }
  }

  async policy(
    actor: string,
    request: PolicyRequest,
    connection?: string,
    review?: RecordReview
  ): Promise<PolicyReply> {
    const { task: input, ...identity } = request;
    const {
      workspaceId: w,
      extensionId: e,
      packageVersion: build,
      packageDigest: digest,
    } = identity;
    const result = await this.locked<PolicyResult>(
      actor,
      identity,
      review !== undefined,
      async (tx, native, current) => {
        if (input.action === 'connect' || input.action === 'fields') {
          const task = input;
          if (
            !connection ||
            !current ||
            !current.policy.enabled ||
            current.packageDigest !== digest ||
            current.packageVersion !== build
          )
            return forbidden;
          const spec = current.definitions.find(
            d => d.type === task.schema.type
          );
          if (!spec) return forbidden;
          const rights = new RecordRights(identity, native, current, spec);
          if (!rights.can('view')) return forbidden;
          if (task.action === 'fields') {
            if (!extendsRegistration(task.schema, spec)) return version;
            if (
              spec.fields.some(
                field =>
                  field.custom && !rights.can('view', undefined, field.key)
              )
            ) {
              return forbidden;
            }
            return { status: 'fields', definition: spec };
          }
          if (!sameDefinition(spec, task.schema)) return version;
          const now = Date.now();
          // Ordered by creation. Drop expired handles even when no ordinary
          // requests were made. Never evict live operations to create capacity.
          for (const [key, lease] of this.leases) {
            if (lease.expires > now) break;
            this.leases.delete(key);
          }
          if (this.leases.size >= 4096) return limit;
          const leaseId = randomUUID();
          const { enrollmentId, policyVersion } = current;
          this.leases.set(leaseId, {
            identity,
            connection,
            type: spec.type,
            generation: native.generation,
            expires: now + 30000,
            revision: policyVersion,
            enrollment: enrollmentId,
          });
          return {
            status: 'connected',
            authority: { leaseId, enrollmentId, policyVersion },
          };
        }
        // Resolve only the requested scope. The narrow replacement below is
        // rebuilt under the write lock at apply, never trusted from a caller.
        const resolved = scopeTask(input)
          ? await planScope(identity, current, native, input, accountId =>
              this.native({ ...identity, accountId }, native.generation)
            )
          : { status: 'direct' as const, task: input };
        if (resolved.status !== 'direct' && resolved.status !== 'scope-plan')
          return resolved;
        const scoped = resolved.status === 'scope-plan' ? resolved : undefined;
        const { task } = resolved;
        // Only native administrators may inspect or replace full policies.
        if (!scoped && (native.role !== 'admin' || native.guest))
          return forbidden;
        if (task.action === 'inspect') return { status: 'policy', current };
        if (task.action === 'policy-revision') {
          const [row] = await tx.$queryRaw<
            { snapshot: unknown; previous: string | null }[]
          >`
            SELECT s.snapshot,a.previous FROM extension_access_audit a
            JOIN extension_policy_snapshots s USING(revision)
            WHERE a.workspace_id=${w} AND a.extension_id=${e} AND a.revision=${task.revision}::uuid`;
          const snapshot = row ? enrollment.parse(row.snapshot) : null;
          return {
            status: 'revision',
            current: snapshot,
            previous: row?.previous ?? null,
          };
        }
        if ((current?.policyVersion ?? null) !== task.expected) return stale;
        if (
          (task.policy.enabled &&
            !allowsQuota(task.policy.limits, current?.policy.limits)) ||
          !withinScopeQuota(task.policy, current?.policy)
        )
          return limit;
        const previousDays = applyQuota(current?.policy.limits).historyDays;
        const days = applyQuota(task.policy.limits).historyDays;
        const choices =
          scoped && scoped.update.change.kind !== 'choices'
            ? []
            : await planChoiceSets(tx, identity, task, scoped?.update.scope);
        if (!choices) return version;
        // A release may omit a type and later declare it again. The stored
        // interpretation of membership must still govern incoming references
        // before any migration can run, including during an upgrade.
        if (task.policy.enabled) {
          const prepared = await tx.$queryRaw<{ definition: unknown }[]>`
            SELECT definition FROM extension_record_types
            WHERE workspace_id=${w} AND extension_id=${e} FOR SHARE`;
          for (const item of prepared) {
            const previous = recordType.safeParse(item.definition);
            if (!previous.success) return version;
            const old = previous.data;
            const next = task.definitions.find(d => d.type === old.type);
            if (!next) continue;
            if (
              (old.customizable || next.customizable) &&
              !sameDefinition(old, next)
            ) {
              if (old.version === next.version) return version;
              // Compare the registration with the approved release. Its
              // prepared table may still be on the previous package.
              const prior = current?.definitions.find(d => d.type === old.type);
              if (
                prior &&
                current?.packageDigest === digest &&
                current.packageVersion === build &&
                !sameRegistration(prior, next)
              )
                return version;
              // Package upgrades can supply renames at migration review.
              // Version history is binding even before those names are known.
              const plan = sameRegistration(old, next)
                ? migrationPlan(old, next, {
                    direction:
                      old.version > next.version ? 'rollback' : 'upgrade',
                    fromVersion: old.version,
                    renames: [],
                  })
                : { source: old, target: next };
              if (!plan) return version;
              const result = await checkMigrationLedger(
                tx,
                scopeOf({ ...identity, type: old.type }),
                plan
              );
              if ('status' in result) return result;
            }
            if (
              JSON.stringify(old.scope) !== JSON.stringify(next.scope) ||
              old.fields.some(
                f =>
                  f.runtimeChoices &&
                  !next.fields.some(
                    g =>
                      g.key === f.key &&
                      g.runtimeChoices &&
                      f.options?.every(id => g.options?.includes(id))
                  )
              ) ||
              (old.scope?.inherit &&
                old.hierarchy?.parent !== next.hierarchy?.parent)
            )
              return version;
          }
        }
        if (!connection) return forbidden;
        const payload = createHash('sha256')
          .update(JSON.stringify(request))
          .digest('hex');
        const now = Date.now();
        if (!review) {
          for (const [key, d] of this.decisions) {
            if (d.expires > now) break;
            this.decisions.delete(key);
          }
          if (this.decisions.size >= 2048) return limit;
          const decisionId = randomUUID();
          this.decisions.set(decisionId, {
            connection,
            generation: native.generation,
            request: payload,
            expires: now + 120000,
          });
          if (scoped)
            return {
              status: 'scope-review',
              preview: scoped.preview,
              review: { decisionId, connectionId: connection },
            };
          return {
            status: 'review',
            review: { decisionId, connectionId: connection },
            current,
            ...(current && days < previousDays
              ? {
                  retention: await reviewRetention(
                    tx,
                    identity,
                    native,
                    current,
                    previousDays,
                    days
                  ),
                }
              : {}),
          };
        }
        const ticket = this.decisions.get(review.decisionId);
        if (
          !ticket ||
          review.connectionId !== connection ||
          ticket.connection !== connection
        )
          return stale;
        this.decisions.delete(review.decisionId);
        if (
          ticket.request !== payload ||
          ticket.generation !== native.generation ||
          ticket.expires <= now
        )
          return stale;
        if (!current) {
          const [count] = await tx.$queryRaw<
            { total: bigint }[]
          >`SELECT count(*) AS total FROM extension_authorizations
          WHERE workspace_id=${w}`;
          if (count.total >= 64n) return limit;
        }
        const enrollmentId = current?.enrollmentId ?? randomUUID(),
          policyVersion = randomUUID();
        const approvedAt = Date.now();
        await tx.$executeRaw`INSERT INTO extension_authorizations
        (workspace_id,extension_id,enrollment_id,revision,package_version,package_digest,policy,definitions,approved_by,approved_at)
        VALUES(${w},${e},${enrollmentId}::uuid,${policyVersion}::uuid,${build},${digest},${JSON.stringify(task.policy)}::jsonb,
          ${JSON.stringify(task.definitions)}::jsonb,${actor},${new Date(approvedAt)})
        ON CONFLICT(workspace_id,extension_id) DO UPDATE SET revision=EXCLUDED.revision,package_version=EXCLUDED.package_version,
          package_digest=EXCLUDED.package_digest,policy=EXCLUDED.policy,definitions=EXCLUDED.definitions,
          approved_by=EXCLUDED.approved_by,approved_at=EXCLUDED.approved_at`;
        await tx.$executeRaw`INSERT INTO extension_access_audit(workspace_id,extension_id,revision,account_id,previous,enabled,package_version,package_digest,scope_key,scope_grant,scope_operation)
        VALUES(${w},${e},${policyVersion}::uuid,${actor},${task.expected}::uuid,${task.policy.enabled},${build},${digest},
          ${scoped?.update.scope ?? null},${scoped?.preview.grant ?? null},${scoped?.update.change.kind ?? null})`;
        if (current && !scoped)
          await advanceRetention(tx, identity, previousDays, days);
        await saveChoiceSets(tx, identity, policyVersion, choices);
        const snapshot = {
          enrollmentId,
          policyVersion,
          policy: task.policy,
          definitions: task.definitions,
          packageVersion: build,
          packageDigest: digest,
          approvedBy: actor,
          approvedAt,
        };
        if (current)
          await carryAuthorizations(
            tx,
            identity,
            current,
            snapshot,
            native.generation
          );
        // Preserve the last pre-upgrade policy on first publication too.
        if (current)
          await tx.$executeRaw`INSERT INTO extension_policy_snapshots(revision,snapshot)
            SELECT revision,${JSON.stringify(current)}::jsonb FROM extension_access_audit
            WHERE revision=${current.policyVersion}::uuid AND workspace_id=${w} AND extension_id=${e}
            ON CONFLICT DO NOTHING`;
        await tx.$executeRaw`INSERT INTO extension_policy_snapshots(revision,snapshot)
          VALUES(${policyVersion}::uuid,${JSON.stringify(snapshot)}::jsonb)`;
        await tx.$executeRaw`DELETE FROM extension_policy_snapshots WHERE revision IN (
          SELECT revision FROM extension_access_audit JOIN extension_policy_snapshots USING(revision)
          WHERE workspace_id=${w} AND extension_id=${e}
          ORDER BY recorded_at DESC,revision DESC OFFSET 16)`;
        if (ticket.expires <= Date.now()) throw expired;
        if (scoped) {
          this.checkDeadline(scoped.deadline);
          return {
            status: 'scope-saved',
            receipt: { scope: scoped.update.scope, policyVersion },
          };
        }
        return { status: 'policy', current: snapshot };
      }
    );
    if (
      review &&
      ((result.status === 'policy' && input.action === 'authorize') ||
        (result.status === 'scope-saved' && input.action === 'scope-update'))
    ) {
      this.publisher?.publishChanged(
        'workspace.records.policy.changed',
        { workspaceId: w },
        'record-policy-updated',
        { room: realtimeWorkspaceRoom(w, 'record-policy') }
      );
    }
    return { ...identity, result };
  }

  async authorizeObserver(user: string, workspaceId: string) {
    await this.ac.user(user).workspace(workspaceId).assert('Workspace.Sync');
  }

  checkDeadline(until: number) {
    if (until <= Date.now()) throw expired;
  }

  // Bind a reviewed record operation to a live authenticated socket.
  // A new connection or generation requires a new review.
  reserve(
    connection: string,
    generation: bigint,
    request: string,
    expires: number
  ) {
    for (const [key, d] of this.decisions) {
      if (d.expires <= Date.now()) this.decisions.delete(key);
    }
    if (this.decisions.size >= 2048) return;
    const decisionId = randomUUID();
    this.decisions.set(decisionId, {
      connection,
      generation,
      request,
      expires,
    });
    return { decisionId, connectionId: connection };
  }

  consume(
    connection: string,
    generation: bigint,
    request: string,
    review: RecordReview
  ) {
    const d = this.decisions.get(review.decisionId);
    if (!d || d.connection !== connection || review.connectionId !== connection)
      return;
    this.decisions.delete(review.decisionId);
    if (
      d.request !== request ||
      d.generation !== generation ||
      d.expires <= Date.now()
    )
      return;
    return d.expires;
  }

  /** Only for a server-owned, reviewed object. Its caller locks that object,
   * checks revocation and each operation-specific right inside work().
   * A missing permission service is retryable. A real denial never is. */
  async background<T>(
    stored: DurableScope,
    work: (tx: Transaction, rights: RecordRights) => Promise<T>,
    resource?: Parameters<typeof carriedClaim>[3]
  ) {
    const checked = durableScope.safeParse(stored);
    if (!checked.success) return forbidden;
    const {
      identity,
      type,
      version: expected,
      enrollmentId,
      policyVersion,
      generation,
    } = checked.data;
    return this.locked<T | typeof forbidden | typeof version>(
      identity.accountId,
      identity,
      false,
      async (tx, native, current) => {
        if (
          !current?.policy.enabled ||
          current.packageDigest !== identity.packageDigest ||
          current.packageVersion !== identity.packageVersion ||
          current.enrollmentId !== enrollmentId ||
          native.generation.toString() !== generation ||
          (current.policyVersion !== policyVersion &&
            !(await carriedClaim(
              tx,
              checked.data,
              current.policyVersion,
              resource
            )))
        )
          return forbidden;
        const schema = current.definitions.find(d => d.type === type);
        if (!schema || schema.version !== expected) return version;
        const rights = new RecordRights(identity, native, current, schema);
        if (!rights.can('view')) return forbidden;
        const outcome = await work(tx, rights);
        this.checkDeadline(rights.until);
        return outcome;
      },
      true,
      true,
      true
    );
  }

  async run<T>(
    actor: string,
    request: Omit<RecordRequest, 'task'> & {
      task: { action: string };
      review?: RecordReview;
    },
    connection: string | undefined,
    work: (tx: Transaction, rights: RecordRights) => Promise<T>,
    scopes:
      | 'all'
      | 'query'
      | { kind: 'file' | 'record'; id: string; readOnly: boolean } = 'all'
  ) {
    const {
      authority: { leaseId, enrollmentId, policyVersion },
    } = request;
    const lease = this.leases.get(leaseId);
    if (
      actor !== request.accountId ||
      !lease ||
      lease.connection !== connection ||
      lease.type !== request.type ||
      !identifies(lease.identity, request) ||
      lease.revision !== policyVersion ||
      lease.enrollment !== enrollmentId
    )
      return forbidden;
    this.leases.delete(leaseId);
    if (lease.expires <= Date.now()) return stale;
    const migration = request.task.action === 'migration-step';
    // The driver starts before the ledger is read. Only a longer review
    // issued by this server on this connection can extend its timeout.
    // The step still consumes and verifies the decision under the lock.
    const decision =
      migration && request.review
        ? this.decisions.get(request.review.decisionId)
        : undefined;
    const publishing =
      decision &&
      decision.connection === connection &&
      decision.expires > Date.now() + migrationReviewMs;
    const file = typeof scopes === 'object' && scopes.kind === 'file';
    let rows: boolean | ScopeSelection = request.task.action !== 'prepare';
    if (typeof scopes === 'object')
      rows = { type: request.type, id: scopes.id, readOnly: scopes.readOnly };
    else if (scopes === 'query') {
      if (request.task.action === 'query') rows = false;
      if (request.task.action === 'quotas') rows = 'usage';
    }
    const reservation =
      file && ['stage', 'begin'].includes(request.task.action);
    return this.locked<T | typeof forbidden | typeof version | typeof stale>(
      actor,
      identityOf(request),
      reservation ||
        request.task.action === 'prepare' ||
        request.task.action === 'job-apply' ||
        request.task.action === 'submission-apply',
      async (tx, native, current) => {
        if (
          !current ||
          !current.policy.enabled ||
          current.enrollmentId !== enrollmentId ||
          current.policyVersion !== policyVersion ||
          current.packageDigest !== request.packageDigest ||
          current.packageVersion !== request.packageVersion ||
          native.generation !== lease.generation
        )
          return forbidden;
        if (lease.expires <= Date.now()) return stale;
        const schema = current.definitions.find(d => d.type === request.type);
        if (!schema) return forbidden;
        if (request.version !== schema.version) return version;
        const rights = new RecordRights(
          lease.identity,
          native,
          current,
          schema
        );
        if (!rights.can('view')) return forbidden;
        const outcome = await work(tx, rights);
        // A migration step still consumes a fresh lease at admission. Its
        // own reviewed ticket is checked again after the atomic publish.
        this.checkDeadline(
          migration ? rights.until : Math.min(rights.until, lease.expires)
        );
        return outcome;
      },
      [
        'save',
        'plan',
        'commit',
        'migration-step',
        'remove',
        'remove-plan',
        'sync-plan',
        'sync-apply',
        'approval-plan',
        'approval-apply',
        'delivery-plan',
        'delivery-apply',
        'job-plan',
        'job-apply',
        'connection-plan',
        'connection-apply',
        'submission-plan',
        'submission-apply',
      ].includes(request.task.action),
      false,
      rows,
      migration
        ? (publishing ? migrationPublishMs : migrationReviewMs) - 10_000
        : file && !reservation
          ? fileTransferMs - 5000
          : undefined
    );
  }
}
