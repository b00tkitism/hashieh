import type {
  InvitationAction,
  InvitationDays,
  InvitationReview,
} from '@affine/realtime';
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import {
  BadRequest,
  Cache,
  EventBus,
  SpaceAccessDenied,
  URLHelper,
} from '../../base';
import { DEFAULT_WORKSPACE_NAME } from '../../models';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { DocReader } from '../doc';
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime/registry';
import {
  assertInvitationLinkAllowed,
  checkInvitationName,
} from './invitation-policy';
import { id } from './reviewed-note';

const workspace = z.object({ workspaceId: id }).strict();
const actionSchema = z.enum(['generate', 'renew', 'revoke', 'copy']);
const daysSchema = z.union([
  z.literal(1),
  z.literal(3),
  z.literal(7),
  z.literal(30),
]);
const time = z.number().int().positive().max(8640000000000000);
const proposal = workspace
  .extend({ action: actionSchema, days: daysSchema.nullable() })
  .strict();
const nativeReview = proposal
  .extend({
    workspaceName: z.string().max(65536).nullable(),
    accountId: id,
    expiresAt: time.nullable(),
    reviewedAt: time,
    permissionGeneration: z.string().regex(/^(0|[1-9]\d{0,18})$/),
    revision: z.string().max(64),
  })
  .strict();
const decision = nativeReview.extend({ connectionId: id }).strict();
const result = workspace
  .extend({
    accountId: id,
    action: z.enum([
      'generate',
      'renew',
      'revoke',
      'copy',
      'ensure',
      'disable',
    ]),
    expiresAt: time.nullable(),
    changed: z.boolean(),
    inviteId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,128}$/)
      .optional(),
  })
  .strict();
const day = 86400000;

@Injectable()
export class WorkspaceInvitationLinks implements OnModuleInit {
  private readonly logger = new Logger(WorkspaceInvitationLinks.name);

  constructor(
    private readonly ac: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly doc: DocReader,
    private readonly events: EventBus,
    private readonly url: URLHelper,
    private readonly cache: Cache,
    @Optional() private readonly registry?: RealtimeRegistry
  ) {}

  onModuleInit() {
    this.registry?.registerRequest({
      name: 'workspace.invitation.status',
      input: workspace,
      handle: async ({ id: accountId }, { workspaceId }) => {
        await this.access(accountId, workspaceId);
        const link = await this.current(workspaceId);
        await this.access(accountId, workspaceId);
        return { accountId, workspaceId, expiresAt: link?.expiresAtMs ?? null };
      },
    });
    this.registry?.registerRequest({
      name: 'workspace.invitation.review',
      input: proposal,
      handle: async ({ id: actor }, { workspaceId, action, days }, context) => {
        if (!context?.connectionId) throw new BadRequest('Missing connection');
        const output = await this.checked(actor, workspaceId, action, days);
        if (!output) return { review: null };
        return {
          review: {
            ...nativeReview.parse(output.review),
            connectionId: context.connectionId,
          },
        };
      },
    });
    this.registry?.registerRequest({
      name: 'workspace.invitation.apply',
      input: z.object({ review: decision }).strict(),
      handle: async ({ id: actor }, { review }, context) => {
        if (actor !== review.accountId)
          throw new BadRequest('Invalid invitation review');
        const { connectionId, ...expected } = review;
        if (context?.connectionId !== connectionId) return { stale: true };
        const { workspaceId, action, days } = expected;
        const output = await this.checked(
          actor,
          workspaceId,
          action,
          days,
          expected
        );
        if (!output) return { stale: true };
        const { expiresAt, inviteId, changed } = result.parse(output);
        if (changed) this.publish(workspaceId, action === 'revoke');
        return {
          stale: false,
          accountId: actor,
          workspaceId,
          action,
          expiresAt,
          ...(action === 'copy' ? { url: this.address(inviteId) } : {}),
        };
      },
    });
  }

  async current(workspaceId: string) {
    const active = await this.runtime.getWorkspaceInviteLink(workspaceId);
    if (active) return active;
    await this.adopt(workspaceId);
    // Another reader may have completed migration and removed both cache
    // entries since our first lookup. Always check the database again.
    return this.runtime.getWorkspaceInviteLink(workspaceId);
  }
  async resolve(inviteId: string) {
    const current = await this.runtime.getWorkspaceInviteLinkById(inviteId);
    if (current) return current;
    // Membership invitations also use this path. Only an exact, unexpired
    // pair written by the old link service can trigger a migration.
    const reverse = await this.cache.expiring(
      `workspace:inviteLinkId:${inviteId}`
    );
    const match = z.object({ workspaceId: id }).safeParse(reverse?.value);
    if (match.success) await this.adopt(match.data.workspaceId, inviteId);
    return this.runtime.getWorkspaceInviteLinkById(inviteId);
  }

  private async adopt(workspaceId: string, requested?: string) {
    const key = `workspace:inviteLink:${workspaceId}`;
    const forward = await this.cache.expiring(key);
    if (!forward) return;
    const link = z
      .object({ inviteId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/) })
      .strict()
      .safeParse(forward.value);
    if (
      !link.success ||
      (requested !== undefined && requested !== link.data.inviteId)
    )
      return;
    const { inviteId } = link.data;
    const lookup = `workspace:inviteLinkId:${inviteId}`;
    const reverse = await this.cache.expiring(lookup);
    if (!reverse) return;
    const owner = z
      .object({ workspaceId: id, inviterUserId: id })
      .strict()
      .safeParse(reverse.value);
    if (!owner.success || owner.data.workspaceId !== workspaceId) return;
    await this.runtime.executeDomainCommandV1({
      command: 'adopt_invitation_link',
      workspaceId,
      inviteId,
      inviterUserId: owner.data.inviterUserId,
      expiresAt: Math.min(forward.expiresAt, reverse.expiresAt),
    });
    // The durable tombstone prevents re-import if either cleanup fails.
    await Promise.all([
      this.cache.deleteMatching(key, forward.value),
      this.cache.deleteMatching(lookup, reverse.value),
    ]);
  }

  /** Keep normal app generation idempotent. Explicit renewal uses the
   * separate reviewed operation and always replaces the previous address. */
  async ensure(
    actorUserId: string,
    workspaceId: string,
    ttl: number,
    checkedName: string
  ) {
    await this.current(workspaceId);
    const value = result.parse(
      await this.runtime.executeDomainCommandV1({
        command: 'workspace_invitation_link',
        actorUserId,
        workspaceId,
        operation: {
          action: 'ensure',
          days: daysSchema.parse(ttl / day),
          checkedName,
        },
      })
    );
    if (value.changed) this.publish(workspaceId, false);
    return {
      link: this.address(value.inviteId),
      expireTime: new Date(time.parse(value.expiresAt)),
    };
  }
  async disable(actorUserId: string, workspaceId: string) {
    await this.current(workspaceId);
    const value = result.parse(
      await this.runtime.executeDomainCommandV1({
        command: 'workspace_invitation_link',
        actorUserId,
        workspaceId,
        operation: { action: 'disable', days: null },
      })
    );
    if (value.changed) this.publish(workspaceId, true);
    return value.changed;
  }

  private address(inviteId: string | undefined) {
    if (!inviteId) throw new Error('Missing invitation address');
    return this.url.link(`/invite/${inviteId}`);
  }
  private publish(workspaceId: string, revoked: boolean) {
    if (revoked)
      this.events.emit('workspace.invite_link.revoked', { workspaceId });
    else this.events.emit('workspace.invite_link.created', { workspaceId });
  }
  private async access(actor: string, workspaceId: string) {
    await this.ac
      .user(actor)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');
  }

  private async checked(
    actorUserId: string,
    workspaceId: string,
    action: InvitationAction,
    days: InvitationDays | null,
    expected?: Omit<InvitationReview, 'connectionId'>
  ) {
    const creates = action === 'generate' || action === 'renew';
    if (creates !== (days !== null))
      throw new BadRequest('Invalid invitation duration');
    await this.access(actorUserId, workspaceId);
    if (!expected) await this.current(workspaceId);
    let checkedName: string | undefined;
    if (creates) {
      await assertInvitationLinkAllowed(this.runtime, this.logger, {
        actorUserId,
        workspaceId,
      });
      const content = await this.doc.getWorkspaceContent(workspaceId);
      checkedName = checkInvitationName(
        content?.name ?? DEFAULT_WORKSPACE_NAME
      );
    }
    try {
      return await this.runtime.executeDomainCommandV1({
        command: 'workspace_invitation_link',
        actorUserId,
        workspaceId,
        operation: { action, days, checkedName, expected },
      });
    } catch (error) {
      const code = backendRuntimeErrorCode(error);
      if (code === 'invitation_link_changed') return null;
      if (
        code === 'domain_permission_denied' ||
        code === 'workspace_not_found' ||
        code === 'workspace_readonly'
      )
        throw new SpaceAccessDenied({ spaceId: workspaceId });
      throw error;
    }
  }
}
