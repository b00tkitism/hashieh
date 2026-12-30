import type { MembershipReview } from '@affine/realtime';
import {
  Args,
  Context,
  Mutation,
  Parent,
  Query,
  ResolveField,
  Resolver,
} from '@nestjs/graphql';
import { WorkspaceMemberStatus } from '@prisma/client';

import {
  ActionForbidden,
  AlreadyInSpace,
  Config,
  EventBus,
  getRequestTrackerId,
  InvalidInvitation,
  InvitationAccountMismatch,
  mapAnyError,
  MemberNotFoundInSpace,
  NoMoreSeat,
  Throttle,
  TooManyRequest,
  URLHelper,
  UserNotFound,
} from '../../../base';
import type { GraphqlContext } from '../../../base/graphql';
import { Models, type WorkspaceUserCompat } from '../../../models';
import { CurrentUser } from '../../auth';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../../backend-runtime';
import { PermissionAccess } from '../../permission';
import { UserType } from '../../user';
import { validators } from '../../utils/validators';
import { getAbuseRequestSource, InviteQuotaAssertService } from '../abuse';
import { WorkspaceInvitationLinks } from '../invitation-links';
import { checkInvitationName } from '../invitation-policy';
import { WorkspaceService } from '../service';
import {
  InvitationType,
  InviteLink,
  InviteResult,
  WorkspaceInviteLinkExpireTime,
  WorkspaceType,
} from '../types';

type InviteCandidate = {
  index: number;
  email: string;
  normalizedEmail: string;
  domain: string;
};

function emailDomain(email: string) {
  const parts = email.split('@');
  return parts.length === 2 ? parts[1] : '';
}

function aggregateTargetDomains(
  candidates: InviteCandidate[],
  reserved = candidates
) {
  const domains = new Map(reserved.map(({ domain }) => [domain, 0]));
  for (const candidate of candidates) {
    domains.set(candidate.domain, (domains.get(candidate.domain) ?? 0) + 1);
  }
  return Array.from(domains, ([domain, count]) => ({ domain, count }));
}

function seatUpdateError(error: unknown, workspaceId: string) {
  switch (backendRuntimeErrorCode(error)) {
    case 'workspace_invitation_invalid':
      return new InvalidInvitation();
    case 'seat_limit':
      return new NoMoreSeat({ spaceId: workspaceId });
    case 'seat_payment_pending':
      return new ActionForbidden(
        'Complete the payment in billing, then try again.'
      );
    case 'license_seats_not_confirmed':
      return new ActionForbidden(
        'Wait for the updated license, then try again.'
      );
    default:
      return error;
  }
}

@Resolver(() => WorkspaceType)
export class WorkspaceInvitationResolver {
  constructor(
    private readonly links: WorkspaceInvitationLinks,
    private readonly event: EventBus,
    private readonly url: URLHelper,
    private readonly ac: PermissionAccess,
    private readonly models: Models,
    private readonly workspaceService: WorkspaceService,
    private readonly config: Config,
    private readonly inviteQuota: InviteQuotaAssertService,
    private readonly runtime: BackendRuntimeProvider
  ) {}

  private async assertWorkspaceNameCanInvite(workspaceId: string) {
    return checkInvitationName(
      await this.workspaceService.getWorkspaceName(workspaceId)
    );
  }

  @Mutation(() => [InviteResult])
  async inviteMembers(
    @CurrentUser() me: CurrentUser,
    @Context() context: GraphqlContext,
    @Args('workspaceId') workspaceId: string,
    @Args({ name: 'emails', type: () => [String] }) emails: string[]
  ): Promise<InviteResult[]> {
    return this.sendInvitations(me, context.req, workspaceId, emails);
  }

  async sendInvitations(
    me: CurrentUser,
    req: GraphqlContext['req'],
    workspaceId: string,
    emails: string[],
    membershipReview?: MembershipReview
  ): Promise<InviteResult[]> {
    await this.ac
      .user(me.id)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');
    const name = await this.assertWorkspaceNameCanInvite(workspaceId);
    if (
      membershipReview &&
      membershipReview.workspaceName !== null &&
      membershipReview.workspaceName !== name
    )
      return [];

    if (emails.length > 512) {
      throw new TooManyRequest();
    }

    const results: InviteResult[] = emails.map(email => ({ email }));
    const candidates: InviteCandidate[] = [];
    const seen = new Set<string>();
    for (const [index, email] of emails.entries()) {
      try {
        const normalizedEmail = email.trim().toLowerCase();
        validators.assertValidEmail(normalizedEmail);
        if (seen.has(normalizedEmail)) {
          throw new ActionForbidden('Duplicate invite email.');
        }
        seen.add(normalizedEmail);

        const target = await this.models.user.getUserByEmail(normalizedEmail);
        if (target) {
          const originRecord = await this.models.workspaceUser.get(
            workspaceId,
            target.id
          );
          if (originRecord) {
            throw new AlreadyInSpace({ spaceId: workspaceId });
          }
        }

        candidates.push({
          index,
          email,
          normalizedEmail,
          domain: emailDomain(normalizedEmail),
        });
      } catch (error) {
        results[index] = {
          email,
          error: mapAnyError(error),
        };
      }
    }

    if (candidates.length === 0) {
      return results;
    }

    const admission = await this.inviteQuota.assertWorkspaceInviteQuota({
      actorUserId: me.id,
      workspaceId,
      requestId: getRequestTrackerId(req),
      targetCount: candidates.length,
      targetDomains: aggregateTargetDomains(candidates),
      source: getAbuseRequestSource(req, this.config),
    });
    const successfulCandidates: InviteCandidate[] = [];
    let reservationSettled = false;

    try {
      const seatDecision = await this.runtime.reserveWorkspaceSeatsV1({
        ...(membershipReview && { membershipReview }),
        workspaceId,
        actorUserId: me.id,
        targets: candidates.map(candidate => ({
          email: candidate.normalizedEmail,
        })),
      });
      if (!seatDecision.allowed) {
        throw new NoMoreSeat({ spaceId: workspaceId });
      }
      const reservations = new Map(
        seatDecision.reservations.map(reservation => [
          reservation.email,
          reservation,
        ])
      );
      for (const candidate of candidates) {
        const reservation = reservations.get(candidate.normalizedEmail);
        if (!reservation) {
          results[candidate.index] = {
            email: candidate.email,
            error: mapAnyError(new AlreadyInSpace({ spaceId: workspaceId })),
          };
          continue;
        }
        results[candidate.index] = {
          email: candidate.email,
          inviteId: reservation.invitationId,
        };
        successfulCandidates.push(candidate);
        this.event.emit('workspace.members.invite', {
          inviteId: reservation.invitationId,
          inviterId: me.id,
        });
      }

      if (successfulCandidates.length > 0) {
        await this.inviteQuota.commitWorkspaceInviteQuota(
          admission.reservationId,
          {
            targetCount: successfulCandidates.length,
            targetDomains: aggregateTargetDomains(
              successfulCandidates,
              candidates
            ),
          }
        );
      } else {
        await this.inviteQuota.releaseWorkspaceInviteQuota(
          admission.reservationId
        );
      }
      reservationSettled = true;
    } catch (error) {
      throw seatUpdateError(error, workspaceId);
    } finally {
      if (!reservationSettled) {
        await this.inviteQuota.releaseWorkspaceInviteQuota(
          admission.reservationId
        );
      }
    }

    this.event.emit('workspace.members.updated', {
      workspaceId,
      affectedUserId: null,
    });

    return results;
  }

  @ResolveField(() => InviteLink, {
    description: 'invite link for workspace',
    nullable: true,
  })
  async inviteLink(
    @Parent() workspace: WorkspaceType,
    @CurrentUser() user: CurrentUser
  ) {
    await this.ac
      .user(user.id)
      .workspace(workspace.id)
      .assert('Workspace.Users.Manage');

    const invite = await this.links.current(workspace.id);
    await this.ac
      .user(user.id)
      .workspace(workspace.id)
      .assert('Workspace.Users.Manage');
    return (
      invite && {
        link: this.url.link(`/invite/${invite.inviteId}`),
        expireTime: new Date(invite.expiresAtMs),
      }
    );
  }

  @Mutation(() => InviteLink)
  async createInviteLink(
    @CurrentUser() user: CurrentUser,
    @Args('workspaceId') workspaceId: string,
    @Args('expireTime', { type: () => WorkspaceInviteLinkExpireTime })
    expireTime: WorkspaceInviteLinkExpireTime
  ): Promise<InviteLink> {
    await this.ac
      .user(user.id)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');
    await this.inviteQuota.assertWorkspaceInviteLinkAllowed({
      actorUserId: user.id,
      workspaceId,
    });
    const name = await this.assertWorkspaceNameCanInvite(workspaceId);
    return this.links.ensure(user.id, workspaceId, expireTime, name);
  }

  @Mutation(() => Boolean)
  async revokeInviteLink(
    @CurrentUser() user: CurrentUser,
    @Args('workspaceId') workspaceId: string
  ) {
    await this.ac
      .user(user.id)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');

    return this.links.disable(user.id, workspaceId);
  }

  @Mutation(() => Boolean)
  async approveMember(
    @CurrentUser() me: CurrentUser,
    @Args('workspaceId') workspaceId: string,
    @Args('userId') userId: string
  ) {
    return this.approveRequest(me, workspaceId, userId);
  }

  async approveRequest(
    me: CurrentUser,
    workspaceId: string,
    userId: string,
    membershipReview?: MembershipReview
  ) {
    await this.ac
      .user(me.id)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');

    const role = await this.models.workspaceUser.get(workspaceId, userId);

    if (membershipReview && role?.status !== WorkspaceMemberStatus.UnderReview)
      return false;
    if (role) {
      if (role.status === WorkspaceMemberStatus.UnderReview) {
        try {
          await this.runtime.activateWorkspaceSeatV1({
            workspaceId,
            actorUserId: me.id,
            targetUserId: userId,
            requireManagePermission: true,
            ...(membershipReview && { membershipReview }),
          });
        } catch (error) {
          throw seatUpdateError(error, workspaceId);
        }

        this.event.emit('workspace.members.updated', {
          workspaceId,
          affectedUserId: userId,
        });

        await this.workspaceService.sendReviewApprovedNotification(
          role.id,
          me.id
        );
      }
      return true;
    } else {
      throw new MemberNotFoundInSpace({ spaceId: workspaceId });
    }
  }

  @Throttle('strict')
  @Query(() => InvitationType, {
    description: 'get workspace invitation info',
  })
  async getInviteInfo(
    @CurrentUser() user: UserType,
    @Args('inviteId') inviteId: string
  ): Promise<InvitationType> {
    const { workspaceId, inviteeUserId, isLink } =
      await this.workspaceService.getInviteInfo(inviteId);

    if (!isLink && user.id !== inviteeUserId) {
      throw new InvitationAccountMismatch();
    }

    const workspace = await this.workspaceService.getWorkspaceInfo(workspaceId);
    const owner = await this.models.workspaceUser.getOwner(workspaceId);

    const inviteeId = inviteeUserId || user.id;
    const invitee = await this.models.user.getWorkspaceUser(inviteeId);
    if (!invitee) throw new UserNotFound();

    let status: WorkspaceMemberStatus | undefined;
    if (isLink) {
      const invitation = await this.models.workspaceUser.get(
        workspaceId,
        inviteeId
      );
      status = invitation?.status;
    } else {
      const invitation = await this.models.workspaceUser.getById(inviteId);
      status = invitation?.status;
    }

    return { workspace, user: owner, invitee, status };
  }

  @Mutation(() => Boolean)
  async acceptInviteById(
    @CurrentUser() user: CurrentUser,
    @Args('inviteId') inviteId: string,
    @Args('workspaceId', { deprecationReason: 'never used', nullable: true })
    _workspaceId: string,
    @Args('sendAcceptMail', {
      nullable: true,
      deprecationReason: 'never used',
    })
    _sendAcceptMail: boolean
  ) {
    const role = await this.models.workspaceUser.getById(inviteId);
    if (role) {
      if (user.id !== role.userId) {
        throw new InvitationAccountMismatch();
      }
      await this.acceptInvitationByEmail(role);
      return true;
    }

    const invitation = await this.links.resolve(inviteId);
    if (!invitation) {
      throw new InvalidInvitation();
    }

    const { workspaceId, inviterUserId } = invitation;
    const existing = await this.models.workspaceUser.get(workspaceId, user.id);
    if (!existing) {
      await this.acceptInvitationByLink(
        user,
        workspaceId,
        inviterUserId,
        inviteId
      );
    } else if (existing.status === WorkspaceMemberStatus.Pending) {
      await this.acceptInvitationByEmail(existing, inviteId);
    } else {
      throw new AlreadyInSpace({ spaceId: workspaceId });
    }
    return true;
  }

  private async acceptInvitationByEmail(
    role: WorkspaceUserCompat,
    inviteLinkId?: string
  ) {
    await this.runtime
      .activateWorkspaceSeatV1({
        workspaceId: role.workspaceId,
        actorUserId: role.userId,
        targetUserId: role.userId,
        requireManagePermission: false,
        inviteLinkId,
      })
      .catch(error => {
        throw seatUpdateError(error, role.workspaceId);
      });

    this.event.emit('workspace.members.updated', {
      workspaceId: role.workspaceId,
      affectedUserId: role.userId,
    });

    await this.workspaceService.sendInvitationAcceptedNotification(
      role.inviterId ??
        (await this.models.workspaceUser.getOwner(role.workspaceId)).id,
      role.id
    );
  }

  private async acceptInvitationByLink(
    user: CurrentUser,
    workspaceId: string,
    inviterId: string,
    inviteLinkId: string
  ) {
    let inviter = await this.models.user.getPublicUser(inviterId);
    if (!inviter) {
      inviter = await this.models.workspaceUser.getOwner(workspaceId);
    }

    const reserved = await this.runtime
      .reserveWorkspaceReviewSeatV1({
        workspaceId,
        targetUserId: user.id,
        inviterUserId: inviter.id,
        inviteLinkId,
      })
      .catch(error => {
        throw seatUpdateError(error, workspaceId);
      });
    if (!reserved) throw new NoMoreSeat({ spaceId: workspaceId });
    const role = await this.models.workspaceUser.get(workspaceId, user.id);
    if (!role) {
      throw new MemberNotFoundInSpace({ spaceId: workspaceId });
    }

    await this.workspaceService.sendReviewRequestNotification(role.id);
    this.event.emit('workspace.members.updated', {
      workspaceId,
      affectedUserId: user.id,
    });
  }
}
