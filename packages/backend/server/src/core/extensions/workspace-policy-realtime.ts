import { randomUUID } from 'node:crypto';

import {
  type PolicyCommit,
  policyCommit,
  type PolicyEdit,
  policyEdit,
  type PolicyTarget,
  policyTarget,
  type WorkspacePolicyReply,
} from '@affine/realtime/extension-policy';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';

import { OnEvent, SpaceAccessDenied } from '../../base';
import { PermissionAccess, WorkspaceRole } from '../permission';
import { RealtimePublisher } from '../realtime/publisher';
import { RealtimeRegistry } from '../realtime/registry';
import { realtimeWorkspaceRoom } from '../realtime/rooms';
import { storedWorkspacePolicy } from './workspace-policy';

type Decision = {
  connection: string;
  generation: bigint;
  signature: string;
  expires: number;
};
type Outcome = WorkspacePolicyReply['result'];
const room = (id: string) => realtimeWorkspaceRoom(id, 'extensions');
const expired = new Error('Review ended before publication');

@Injectable()
export class WorkspaceExtensionPolicy implements OnModuleInit {
  private readonly pending = new Map<string, Decision>();

  constructor(
    private readonly ac: PermissionAccess,
    private readonly prisma: PrismaClient,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.extensions.get',
      input: policyTarget,
      handle: (user, input) => this.execute(user.id, input),
    });
    this.registry?.registerRequest({
      name: 'workspace.extensions.review',
      input: policyEdit,
      handle: (user, input, ctx) =>
        this.execute(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerRequest({
      name: 'workspace.extensions.apply',
      input: policyCommit,
      handle: (user, input, ctx) =>
        this.execute(user.id, input, ctx?.connectionId),
    });
    this.registry?.registerTopic({
      name: 'workspace.extensions.changed',
      input: policyTarget.pick({ workspaceId: true }),
      authorize: (user, { workspaceId }) =>
        this.ac.user(user.id).workspace(workspaceId).assert('Workspace.Sync'),
      room: (_, { workspaceId }) => room(workspaceId),
    });
  }

  @OnEvent('realtime.connection.disconnected', { suppressError: true })
  onDisconnect({ connectionId }: Events['realtime.connection.disconnected']) {
    for (const [id, decision] of this.pending)
      if (decision.connection === connectionId) this.pending.delete(id);
  }

  /** An ordinary member can see the same rules that the official host enforces.
   * Neither rules nor recommendations install packages or grant native rights. */
  private async execute(
    actor: string,
    input: PolicyTarget | PolicyEdit | PolicyCommit,
    connection?: string
  ): Promise<WorkspacePolicyReply> {
    const { workspaceId, accountId } = input;
    if (accountId !== actor)
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    const access = this.ac.user(actor).workspace(workspaceId);
    await access.assert('Workspace.Sync');
    const edit = 'policy' in input ? input : undefined;
    const commit = 'review' in input ? input : undefined;
    const reply = (result: Outcome): WorkspacePolicyReply => ({
      workspaceId,
      accountId,
      result,
    });
    const signature =
      edit && JSON.stringify([actor, workspaceId, edit.expected, edit.policy]);
    const decision = commit && this.pending.get(commit.review.reviewId);
    if (
      commit &&
      (!connection ||
        !decision ||
        commit.review.connectionId !== connection ||
        decision.connection !== connection ||
        decision.signature !== signature ||
        decision.expires <= Date.now())
    )
      return reply({ status: 'stale' });
    // The trigger in the policy migration updates the same permission generation
    // held by record dispatch. Serialize writes before reading that generation.
    try {
      const result = await this.prisma.$transaction<Outcome>(async tx => {
        const [root] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM workspaces WHERE id=${workspaceId}
          ${commit ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`}`;
        if (!root) return { status: 'denied' };
        await tx.$executeRaw`
          INSERT INTO workspace_sync_permission_generations(workspace_id)
          VALUES (${workspaceId}) ON CONFLICT DO NOTHING`;
        const [guard] = await tx.$queryRaw<{ generation: bigint }[]>`
          SELECT generation FROM workspace_sync_permission_generations WHERE workspace_id=${workspaceId}
          ${commit ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`}`;
        const { role, permissions: p } = await access.permissions();
        if (!guard || !p['Workspace.Read'] || !p['Workspace.Sync'])
          return { status: 'denied' };
        const canManage =
          (role === WorkspaceRole.Admin || role === WorkspaceRole.Owner) &&
          p['Workspace.Users.Manage'] === true;
        if (edit && (!canManage || !connection)) return { status: 'denied' };
        const row = await storedWorkspacePolicy(tx, workspaceId);
        if (!row) return { status: 'unavailable' };
        if (!edit || !signature || !connection)
          return { status: 'current', ...row, canManage };
        if (row.revision !== edit.expected) return { status: 'stale' };
        if (!commit) {
          const now = Date.now();
          for (const [id, old] of this.pending) {
            if (old.expires > now) break;
            this.pending.delete(id);
          }
          if (this.pending.size >= 1024) return { status: 'limit' };
          const reviewId = randomUUID();
          const expiresAt = now + 120000;
          this.pending.set(reviewId, {
            connection,
            generation: guard.generation,
            signature,
            expires: expiresAt,
          });
          return {
            status: 'review',
            ...row,
            canManage,
            review: { reviewId, connectionId: connection },
            expiresAt,
            proposed: edit.policy,
          };
        }
        const check = () => {
          if (
            !decision ||
            decision.generation !== guard.generation ||
            decision.expires <= Date.now() ||
            this.pending.get(commit.review.reviewId) !== decision
          )
            throw expired;
        };
        check();
        const revision = randomUUID();
        await tx.$executeRaw`
          INSERT INTO workspace_extension_policies(workspace_id,revision,policy,updated_by)
          VALUES (${workspaceId},${revision}::uuid,${JSON.stringify(commit.policy)}::jsonb,${actor})
          ON CONFLICT (workspace_id) DO UPDATE SET revision=EXCLUDED.revision,
            policy=EXCLUDED.policy,updated_by=EXCLUDED.updated_by,updated_at=now()`;
        check();
        this.pending.delete(commit.review.reviewId);
        return {
          status: 'applied',
          revision,
          policy: commit.policy,
          canManage,
        };
      });
      if (result.status === 'applied')
        this.publisher?.publishChanged(
          'workspace.extensions.changed',
          { workspaceId },
          'policy-updated',
          { room: room(workspaceId) }
        );
      return reply(result);
    } catch (error) {
      if (error === expired) return reply({ status: 'stale' });
      throw error;
    }
  }
}
