import {
  WORKSPACE_MEMBERS_REQUEST_TAKE_MAX,
  type WorkspaceAccessSnapshot,
  type WorkspaceConfigSnapshot,
  type WorkspaceInviteLinkSnapshot,
  type WorkspaceMemberSnapshot,
} from '@affine/realtime';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { z } from 'zod';

import {
  OnEvent,
  QueryTooLong,
  SpaceAccessDenied,
  URLHelper,
} from '../../base';
import { Models } from '../../models';
import { workspaceRoleFromNew } from '../../models/permission-write';
import type { WorkspaceUserCompat } from '../../models/workspace-user-compat';
import type { CurrentUser } from '../auth';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import type { RuntimeInvalidation } from '../backend-runtime/provider';
import {
  mapPermissionsToGraphqlPermissions,
  PermissionAccess,
  WorkspaceRole,
} from '../permission';
import { registerRealtimeLiveQuery } from '../realtime/provider';
import { RealtimePublisher } from '../realtime/publisher';
import { RealtimeRegistry } from '../realtime/registry';
import {
  realtimePersonalAccessRoom,
  realtimeWorkspaceAccessRoom,
  realtimeWorkspaceConfigRoom,
  realtimeWorkspaceInviteLinkRoom,
  realtimeWorkspaceMembersRoom,
} from '../realtime/rooms';
import { WorkspaceInvitationLinks } from './invitation-links';

const workspaceInput = z.object({ workspaceId: z.string() }).strict();

function serializeWorkspaceMember(
  row: WorkspaceUserCompat
): WorkspaceMemberSnapshot {
  if (!row.user) {
    throw new Error('Workspace member user is required');
  }
  const role = WorkspaceRole[row.type as WorkspaceRole];
  return {
    ...row.user,
    avatarUrl: row.user.avatarUrl ?? null,
    permission: role,
    role,
    inviteId: row.user.id,
    emailVerified: null,
    status: row.status,
  };
}

@Injectable()
export class WorkspaceAccessRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  onModuleInit() {
    if (!this.registry) return;

    const noteId = z
      .string()
      .regex(/^[A-Za-z0-9._~-]{1,512}$/)
      .refine(id => id !== '.' && id !== '..');
    this.registry.registerRequest({
      name: 'workspace.documents.page',
      input: z
        .object({
          workspaceId: z.string().min(1).max(512),
          accountId: z.string().min(1).max(512),
          after: noteId.optional(),
          only: z
            .array(noteId)
            .min(1)
            .max(100)
            .refine(ids => new Set(ids).size === ids.length)
            .optional(),
          limit: z.number().int().min(1).max(100),
        })
        .strict(),
      handle: async (user, { workspaceId, accountId, after, only, limit }) => {
        if (user.id !== accountId)
          throw new SpaceAccessDenied({ spaceId: workspaceId });
        await this.ac
          .user(user.id)
          .workspace(workspaceId)
          .assert('Workspace.Sync');
        try {
          const result = await this.runtime.executeDomainCommandV1({
            command: 'document_catalog',
            actorUserId: user.id,
            workspaceId,
            after,
            only,
            limit,
          });
          const { ids, hasMore } = z
            .object({ ids: z.array(noteId).max(limit), hasMore: z.boolean() })
            .parse(result);
          return { workspaceId, accountId, ids, hasMore };
        } catch (error) {
          switch (backendRuntimeErrorCode(error)) {
            case 'domain_permission_denied':
            case 'workspace_not_found':
            case 'workspace_readonly':
              throw new SpaceAccessDenied({ spaceId: workspaceId });
            default:
              throw error;
          }
        }
      },
    });

    registerRealtimeLiveQuery(this.registry, {
      request: {
        name: 'workspace.access.get',
        input: workspaceInput,
        handle: async (user, input) => ({
          accountId: user.id,
          workspaceId: input.workspaceId,
          access: await this.getAccess(user, input.workspaceId),
          extensionPolicy: 1,
          personalAccessEvents: 1,
        }),
      },
      topic: {
        name: 'workspace.access.changed',
        input: workspaceInput.extend({ self: z.literal(true).optional() }),
        authorize: async (user, input) => {
          await this.ac
            .user(user.id)
            .workspace(input.workspaceId)
            .assert('Workspace.Read');
        },
        room: (user, input) => {
          if (!input.self)
            return realtimeWorkspaceAccessRoom(input.workspaceId);
          if (!user)
            throw new SpaceAccessDenied({ spaceId: input.workspaceId });
          return realtimePersonalAccessRoom(input.workspaceId, user.id);
        },
      },
    });
  }

  @OnEvent('workspace.members.updated', { suppressError: true })
  onMembersUpdated({
    workspaceId,
    affectedUserId,
  }: Events['workspace.members.updated']) {
    this.publish(workspaceId, 'members-updated', affectedUserId);
  }

  @OnEvent('workspace.members.roleChanged', { suppressError: true })
  onMemberRoleChanged({
    workspaceId,
    userId,
  }: Events['workspace.members.roleChanged']) {
    this.publish(workspaceId, 'member-role-changed', userId);
  }

  @OnEvent('workspace.owner.changed', { suppressError: true })
  onWorkspaceOwnerChanged({ workspaceId }: Events['workspace.owner.changed']) {
    this.publish(workspaceId, 'owner-changed');
  }

  @OnEvent('backendRuntime.invalidation', { suppressError: true })
  onRuntimeInvalidation(invalidation: RuntimeInvalidation) {
    const workspaceId = runtimeInvalidationWorkspace(invalidation);
    if (workspaceId) this.publish(workspaceId, 'quota-state-changed');
  }

  private async getAccess(
    user: CurrentUser,
    workspaceId: string
  ): Promise<WorkspaceAccessSnapshot> {
    const { role, permissions } = await this.ac
      .user(user.id)
      .workspace(workspaceId)
      .permissions();
    if (permissions['Workspace.Read'] !== true) {
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    }

    return {
      role: role ? WorkspaceRole[role] : WorkspaceRole[WorkspaceRole.External],
      permissions: mapPermissionsToGraphqlPermissions(permissions),
      team: await this.isTeamWorkspace(workspaceId),
    };
  }

  private async isTeamWorkspace(workspaceId: string) {
    const state = await this.runtime.getWorkspaceQuotaStateV1(workspaceId);
    return !state.usesOwnerQuota;
  }

  private publish(
    workspaceId: string,
    reason: string,
    affectedUserId?: string | null
  ) {
    // Refresh the roster for everybody. The affected account also loses its
    // policy binding. Never put its identity in a public invalidation.
    if (affectedUserId !== undefined) {
      if (affectedUserId !== null) {
        this.publisher?.publishChanged(
          'workspace.access.changed',
          { workspaceId, self: true },
          reason,
          { room: realtimePersonalAccessRoom(workspaceId, affectedUserId) }
        );
      }
      this.publisher?.publish(
        'workspace.access.changed',
        { workspaceId },
        { changed: true, reason, personalAccessEvents: true },
        { room: realtimeWorkspaceAccessRoom(workspaceId) }
      );
      return;
    }
    this.publisher?.publishChanged(
      'workspace.access.changed',
      { workspaceId },
      reason,
      { room: realtimeWorkspaceAccessRoom(workspaceId) }
    );
  }
}

function runtimeInvalidationWorkspace(invalidation: RuntimeInvalidation) {
  if (
    invalidation.kind === 'quotaOwnerMapping' ||
    invalidation.kind === 'quotaSeatUsage'
  ) {
    return invalidation.workspaceId;
  }
  if (
    (invalidation.kind === 'quotaEntitlement' ||
      invalidation.kind === 'quotaStorageUsage') &&
    invalidation.subject.startsWith('workspace:')
  ) {
    return invalidation.subject.slice('workspace:'.length);
  }
  return undefined;
}

@Injectable()
export class WorkspaceConfigRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly ac: PermissionAccess,
    private readonly models: Models,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  onModuleInit() {
    if (!this.registry) return;

    registerRealtimeLiveQuery(this.registry, {
      request: {
        name: 'workspace.config.get',
        input: workspaceInput,
        handle: async (user, input) => ({
          accountId: user.id,
          workspaceId: input.workspaceId,
          config: await this.getConfig(user, input.workspaceId),
        }),
      },
      topic: {
        name: 'workspace.config.changed',
        input: workspaceInput,
        authorize: async (user, input) => {
          await this.assertRead(user.id, input.workspaceId);
        },
        room: (_user, input) => realtimeWorkspaceConfigRoom(input.workspaceId),
      },
    });
  }

  @OnEvent('workspace.updated', { suppressError: true })
  onWorkspaceUpdated(workspace: Events['workspace.updated']) {
    this.publisher?.publishChanged(
      'workspace.config.changed',
      { workspaceId: workspace.id },
      'workspace-updated',
      { room: realtimeWorkspaceConfigRoom(workspace.id) }
    );
  }

  private async getConfig(
    user: CurrentUser,
    workspaceId: string
  ): Promise<WorkspaceConfigSnapshot> {
    await this.assertRead(user.id, workspaceId);
    const workspace = await this.models.workspace.get(workspaceId);
    return {
      enableAi: Boolean(workspace?.enableAi),
      enableSharing: Boolean(workspace?.enableSharing),
      enableUrlPreview: Boolean(workspace?.enableUrlPreview),
      enableDocEmbedding: Boolean(workspace?.enableDocEmbedding),
    };
  }

  private async assertRead(userId: string, workspaceId: string) {
    await this.ac
      .user(userId)
      .workspace(workspaceId)
      .assert('Workspace.Settings.Read');
  }
}

@Injectable()
export class WorkspaceMembersRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly links: WorkspaceInvitationLinks,
    private readonly url: URLHelper,
    private readonly ac: PermissionAccess,
    private readonly models: Models,
    @Optional() private readonly registry?: RealtimeRegistry,
    @Optional() private readonly publisher?: RealtimePublisher
  ) {}

  onModuleInit() {
    if (!this.registry) return;

    // The administration view also includes invitations and email addresses.
    // Read a separate, bounded page so even offsets cannot reveal pending users.
    this.registry.registerRequest({
      name: 'workspace.member-roles.get',
      input: z
        .object({
          workspaceId: z.string().min(1),
          skip: z.number().int().nonnegative().max(2147483647),
          take: z.number().int().min(1).max(WORKSPACE_MEMBERS_REQUEST_TAKE_MAX),
        })
        .strict(),
      handle: async (user, { workspaceId, skip, take }) => {
        await this.assertMembersRead(user.id, workspaceId);
        const rows = await this.models.workspaceUser.memberRoles(
          workspaceId,
          skip,
          take + 1
        );
        await this.assertMembersRead(user.id, workspaceId);
        return {
          accountId: user.id,
          workspaceId,
          members: rows
            .slice(0, take)
            .map(({ role, user: { id, name, avatarUrl } }) => {
              if (role !== 'owner' && role !== 'admin' && role !== 'member')
                throw new Error('Unsupported member role');
              return {
                id,
                name,
                avatarUrl,
                role: WorkspaceRole[workspaceRoleFromNew(role)],
              };
            }),
          hasMore: rows.length > take,
        };
      },
    });

    const personId = z.string().regex(/^[A-Za-z0-9._~-]{1,512}$/);
    const workspaceId = z.string().min(1);
    this.registry.registerRequest({
      name: 'workspace.people.get',
      input: z.union([
        z.object({ workspaceId, memberId: personId }).strict(),
        z
          .object({
            workspaceId,
            query: z
              .string()
              .max(128)
              .refine(value => !value.includes('\0')),
            after: personId.optional(),
            take: z.number().int().min(1).max(50),
          })
          .strict(),
      ]),
      handle: async (user, { workspaceId, ...query }) => {
        await this.assertMembersRead(user.id, workspaceId);
        const members = await this.models.workspaceUser.activePeople(
          workspaceId,
          query
        );
        await this.assertMembersRead(user.id, workspaceId);
        const take = 'take' in query ? query.take : 1;
        return {
          workspaceId,
          accountId: user.id,
          members: members.slice(0, take),
          hasMore: members.length > take,
        };
      },
    });

    registerRealtimeLiveQuery(this.registry, {
      request: {
        name: 'workspace.members.get',
        input: z
          .object({
            workspaceId: z.string(),
            skip: z.number().int().nonnegative().optional(),
            take: z.number().int().nonnegative().optional(),
            query: z.string().optional(),
          })
          .strict(),
        handle: async (user, input) => this.getMembers(user, input),
      },
      topic: {
        name: 'workspace.members.changed',
        input: workspaceInput,
        authorize: async (user, input) => {
          await this.assertMembersRead(user.id, input.workspaceId);
        },
        room: (_user, input) => realtimeWorkspaceMembersRoom(input.workspaceId),
      },
    });

    registerRealtimeLiveQuery(this.registry, {
      request: {
        name: 'workspace.invite-link.get',
        input: workspaceInput,
        handle: async (user, input) => ({
          inviteLink: await this.getInviteLink(user, input.workspaceId),
        }),
      },
      topic: {
        name: 'workspace.invite-link.changed',
        input: workspaceInput,
        authorize: async (user, input) => {
          await this.assertInviteManage(user.id, input.workspaceId);
        },
        room: (_user, input) =>
          realtimeWorkspaceInviteLinkRoom(input.workspaceId),
      },
    });
  }

  @OnEvent('workspace.members.updated', { suppressError: true })
  onMembersUpdated({ workspaceId }: Events['workspace.members.updated']) {
    this.publishMembers(workspaceId, 'members-updated');
  }

  @OnEvent('workspace.members.roleChanged', { suppressError: true })
  onMemberRoleChanged({
    workspaceId,
  }: Events['workspace.members.roleChanged']) {
    this.publishMembers(workspaceId, 'member-role-changed');
  }

  @OnEvent('workspace.owner.changed', { suppressError: true })
  onWorkspaceOwnerChanged({ workspaceId }: Events['workspace.owner.changed']) {
    this.publishMembers(workspaceId, 'owner-changed');
  }

  @OnEvent('workspace.invite_link.created', { suppressError: true })
  onInviteLinkCreated({
    workspaceId,
  }: Events['workspace.invite_link.created']) {
    this.publishInviteLink(workspaceId, 'invite-link-created');
  }

  @OnEvent('workspace.invite_link.revoked', { suppressError: true })
  onInviteLinkRevoked({
    workspaceId,
  }: Events['workspace.invite_link.revoked']) {
    this.publishInviteLink(workspaceId, 'invite-link-revoked');
  }

  @OnEvent('user.updated', { suppressError: true })
  async onUserUpdated(user: Events['user.updated']) {
    const workspaceIds = await this.models.workspaceUser.getUserWorkspaceIds(
      user.id
    );
    for (const workspaceId of workspaceIds) {
      this.publishMembers(workspaceId, 'user-updated');
    }
  }

  private async getMembers(
    user: CurrentUser,
    input: {
      workspaceId: string;
      skip?: number;
      take?: number;
      query?: string;
    }
  ) {
    await this.assertMembersRead(user.id, input.workspaceId);

    const pagination = {
      offset: Math.max(input.skip ?? 0, 0),
      first: Math.min(
        Math.max(input.take ?? 8, 1),
        WORKSPACE_MEMBERS_REQUEST_TAKE_MAX
      ),
    };

    if (input.query) {
      if (input.query.length > 255) {
        throw new QueryTooLong({ max: 255 });
      }
      const members = await this.models.workspaceUser.search(
        input.workspaceId,
        input.query,
        pagination
      );
      return {
        members: members.map(serializeWorkspaceMember),
        memberCount: await this.models.workspaceUser.count(input.workspaceId),
      };
    }

    const [members, memberCount] = await this.models.workspaceUser.paginate(
      input.workspaceId,
      pagination
    );
    return {
      members: members.map(serializeWorkspaceMember),
      memberCount,
    };
  }

  private async getInviteLink(
    user: CurrentUser,
    workspaceId: string
  ): Promise<WorkspaceInviteLinkSnapshot | null> {
    await this.assertInviteManage(user.id, workspaceId);

    const invite = await this.links.current(workspaceId);
    await this.assertInviteManage(user.id, workspaceId);
    return (
      invite && {
        link: this.url.link(`/invite/${invite.inviteId}`),
        expireTime: new Date(invite.expiresAtMs).toISOString(),
      }
    );
  }

  private async assertMembersRead(userId: string, workspaceId: string) {
    await this.ac
      .user(userId)
      .workspace(workspaceId)
      .assert('Workspace.Users.Read');
  }

  private async assertInviteManage(userId: string, workspaceId: string) {
    await this.ac
      .user(userId)
      .workspace(workspaceId)
      .assert('Workspace.Users.Manage');
  }

  private publishMembers(workspaceId: string, reason: string) {
    this.publisher?.publishChanged(
      'workspace.members.changed',
      { workspaceId },
      reason,
      { room: realtimeWorkspaceMembersRoom(workspaceId) }
    );
  }

  private publishInviteLink(workspaceId: string, reason: string) {
    this.publisher?.publishChanged(
      'workspace.invite-link.changed',
      { workspaceId },
      reason,
      { room: realtimeWorkspaceInviteLinkRoom(workspaceId) }
    );
  }
}
