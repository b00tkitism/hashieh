import type { MembershipResponse, MembershipReview } from '@affine/realtime';
import {
  Body,
  Controller,
  Header,
  HttpCode,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import {
  ActionForbidden,
  EventBus,
  NoMoreSeat,
  SpaceAccessDenied,
} from '../../base';
import { CurrentUser } from '../auth';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { PermissionAccess } from '../permission';
import { checkInvitationName } from './invitation-policy';
import {
  WorkspaceInvitationResolver,
  WorkspaceMemberResolver,
} from './resolvers';
import { id, sharedTitle } from './reviewed-note';
import { WorkspaceService } from './service';

const role = z.enum(['member', 'admin']);
const address = z.string().email().max(254);
const change = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('invite'),
      email: address.refine(s => s === s.trim().toLowerCase()),
    })
    .strict(),
  z.object({ action: z.literal('approve'), userId: id }).strict(),
  z.object({ action: z.literal('role'), userId: id, role }).strict(),
  z
    .object({ action: z.literal('remove'), userId: id, pending: z.boolean() })
    .strict(),
]);
const state = z.enum(['pending', 'waiting_review', 'waiting_seat']);
const source = z.enum(['link', 'email']);
const time = z.number().int().positive().max(8640000000000000);
const person = z.object({ userId: id, name: z.string().max(65536), role });
const scope = z.object({ accountId: id, workspaceId: id });
const page = scope
  .extend({
    items: z
      .array(person.extend({ state, source, createdAt: time }).strict())
      .max(50),
    more: z.boolean(),
  })
  .strict();
const reviewed = scope
  .extend({
    workspaceName: sharedTitle,
    change,
    target: person
      .extend({
        state: z.union([state, z.literal('active')]),
        source: source.nullable(),
        email: address.nullable(),
        revision: z.string().regex(/^\d{1,10}:\d{1,10}$/),
      })
      .strict()
      .nullable(),
    permissionGeneration: z.string().regex(/^(0|[1-9]\d{0,18})$/),
    invitationGeneration: z
      .string()
      .regex(/^(0|[1-9]\d{0,18})$/)
      .nullable(),
    reviewedAt: time,
  })
  .strict();
const request = z.discriminatedUnion('op', [
  z
    .object({
      accountId: id,
      op: z.literal('list'),
      after: id.optional(),
      limit: z.number().int().min(1).max(50),
    })
    .strict(),
  z.object({ accountId: id, op: z.literal('review'), change }).strict(),
  z
    .object({ accountId: id, op: z.literal('apply'), review: reviewed })
    .strict(),
]);

// Keep administration on authenticated HTTP. Invitation quotas and abuse
// checks need the original request, including the actual session and source.
@Controller('/api/workspaces')
export class MembershipController {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly invitations: WorkspaceInvitationResolver,
    private readonly members: WorkspaceMemberResolver,
    private readonly workspace: WorkspaceService,
    private readonly event: EventBus
  ) {}

  @Post('/:id/membership')
  @Header('Cache-Control', 'private, no-store')
  @HttpCode(200)
  async membership(
    @CurrentUser() user: CurrentUser,
    @Param('id') workspaceId: string,
    @Req() req: Request,
    @Body() body: unknown
  ): Promise<MembershipResponse> {
    const input = request.safeParse(body);
    if (
      !req.is('application/json') ||
      !input.success ||
      !id.safeParse(workspaceId).success
    )
      return { error: 'invalid' };
    const data = input.data;
    const actorUserId = user.id;
    if (actorUserId !== data.accountId) return { error: 'permission_denied' };
    try {
      await this.ac
        .user(actorUserId)
        .workspace(workspaceId)
        .assert('Workspace.Users.Manage');
      if (data.op === 'list') {
        return page.parse(
          await this.runtime.executeDomainCommandV1({
            command: 'read_pending_memberships',
            actorUserId,
            workspaceId,
            limit: data.limit,
            after: data.after,
          })
        );
      }
      if (data.op === 'review') {
        const name =
          data.change.action === 'invite'
            ? checkInvitationName(
                await this.workspace.getWorkspaceName(workspaceId)
              )
            : undefined;
        const result = await this.runtime.executeDomainCommandV1({
          command: 'reviewed_membership',
          actorUserId,
          workspaceId,
          change: data.change,
        });
        const review = reviewed.parse(result.review);
        if (
          name !== undefined &&
          review.workspaceName !== null &&
          review.workspaceName !== name
        )
          return { error: 'stale' };
        return { review };
      }
      if (
        data.review.workspaceId !== workspaceId ||
        data.review.accountId !== actorUserId
      )
        return { error: 'permission_denied' };
      return await this.apply(req, user, data.review);
    } catch (error) {
      const code = backendRuntimeErrorCode(error);
      if (code === 'workspace_membership_changed') return { error: 'stale' };
      if (error instanceof NoMoreSeat) return { error: 'limit' };
      if (
        error instanceof SpaceAccessDenied ||
        error instanceof ActionForbidden ||
        code === 'domain_permission_denied' ||
        code === 'workspace_not_found' ||
        code === 'workspace_readonly' ||
        code === 'workspace_users_manage_forbidden'
      )
        return { error: 'permission_denied' };
      throw error;
    }
  }

  private async apply(
    req: Request,
    user: CurrentUser,
    review: MembershipReview
  ): Promise<MembershipResponse> {
    const { workspaceId, accountId, change } = review;
    switch (change.action) {
      case 'invite': {
        const [result] = await this.invitations.sendInvitations(
          user,
          req,
          workspaceId,
          [change.email],
          review
        );
        if (!result?.inviteId) return { error: 'stale' };
        break;
      }
      case 'approve':
        if (
          !(await this.invitations.approveRequest(
            user,
            workspaceId,
            change.userId,
            review
          ))
        )
          return { error: 'stale' };
        break;
      case 'role':
      case 'remove': {
        const result = await this.runtime.executeDomainCommandV1({
          command: 'reviewed_membership',
          actorUserId: accountId,
          workspaceId,
          change,
          expected: review,
        });
        if (change.action === 'remove') {
          await this.members.finishRemoval(
            user,
            workspaceId,
            change.userId,
            String(result.previousState)
          );
        } else {
          this.event.emit('workspace.members.updated', {
            workspaceId,
            affectedUserId: change.userId,
          });
        }
        break;
      }
    }
    return { accountId, workspaceId, applied: change.action };
  }
}
