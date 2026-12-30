import { randomUUID } from 'node:crypto';

import {
  acceptInviteByInviteIdMutation,
  approveWorkspaceTeamMemberMutation,
  createInviteLinkMutation,
  getInviteInfoQuery,
  grantWorkspaceTeamMemberMutation,
  inviteByEmailsMutation,
  leaveWorkspaceMutation,
  Permission,
  revokeMemberPermissionMutation,
  WorkspaceInviteLinkExpireTime,
  WorkspaceMemberStatus,
} from '@affine/graphql';
import { getRealtimeInputKey } from '@affine/realtime';
import { faker } from '@faker-js/faker';
import {
  WorkspaceMemberSource,
  WorkspaceMemberStatus as PrismaWorkspaceMemberStatus,
} from '@prisma/client';

import { EntitlementService } from '../../../core/entitlement';
import {
  type InvitationNotification,
  type InvitationReviewDeclinedNotification,
  Models,
  NotificationType,
  WorkspaceRole as ModelWorkspaceRole,
} from '../../../models';
import { SubscriptionPlan } from '../../../plugins/payment/types';
import { Mockers } from '../../mocks';
import { createRealtimeClient, realtimeRequest } from '../realtime';
import { app, e2e } from '../test';

async function createWorkspace() {
  const owner = await app.create(Mockers.User);
  const workspace = await app.create(Mockers.Workspace, {
    owner: { id: owner.id },
  });

  return {
    owner,
    workspace,
  };
}

async function grantTeamPlan(workspaceId: string, quantity: number) {
  await app.get(EntitlementService).upsertAdminGrant({
    targetType: 'workspace',
    targetId: workspaceId,
    plan: SubscriptionPlan.Team,
    quantity,
  });
}

async function revokeTeamPlan(workspaceId: string) {
  await app.get(EntitlementService).revokeAdminGrant('workspace', workspaceId);
}

async function waitForInvitationNotification(userId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const [notification] = await app.models.notification.findManyByUserId(
      userId,
      {
        includeRead: true,
        first: 1,
        offset: 0,
      }
    );
    if (notification?.type === NotificationType.Invitation) {
      return notification as InvitationNotification;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('Invitation notification was not created');
}

e2e('should invite a user', async t => {
  const { owner, workspace } = await createWorkspace();
  const u2 = await app.create(Mockers.User);

  await app.login(owner);
  const result = await app.gql({
    query: inviteByEmailsMutation,
    variables: {
      emails: [u2.email],
      workspaceId: workspace.id,
    },
  });

  t.truthy(result, 'failed to invite user');
  const invitation = await waitForInvitationNotification(u2.id);
  t.is(invitation.type, NotificationType.Invitation);
  t.is(invitation.body.createdByUserId, owner.id);
  t.is(invitation.body.inviteId, result.inviteMembers[0].inviteId!);

  await t.throwsAsync(
    app.gql({
      query: getInviteInfoQuery,
      variables: {
        inviteId: invitation.body.inviteId,
      },
    }),
    { message: 'This invitation belongs to another account.' }
  );
  await t.throwsAsync(
    app.gql({
      query: acceptInviteByInviteIdMutation,
      variables: {
        workspaceId: workspace.id,
        inviteId: invitation.body.inviteId,
      },
    }),
    { message: 'This invitation belongs to another account.' }
  );

  await app.logout();
  await t.throwsAsync(
    app.gql({
      query: getInviteInfoQuery,
      variables: {
        inviteId: invitation.body.inviteId,
      },
    }),
    { message: 'You must sign in first to access this resource.' }
  );
  await t.throwsAsync(
    app.gql({
      query: acceptInviteByInviteIdMutation,
      variables: {
        workspaceId: workspace.id,
        inviteId: invitation.body.inviteId,
      },
    }),
    { message: 'You must sign in first to access this resource.' }
  );

  await app.login(u2);
  // invitation status is pending
  const { getInviteInfo } = await app.gql({
    query: getInviteInfoQuery,
    variables: {
      inviteId: invitation.body.inviteId,
    },
  });
  t.is(getInviteInfo.status, WorkspaceMemberStatus.Pending);

  // u2 accept invite
  await app.gql({
    query: acceptInviteByInviteIdMutation,
    variables: {
      workspaceId: workspace.id,
      inviteId: invitation.body.inviteId,
    },
  });

  // invitation status is accepted
  const { getInviteInfo: getInviteInfo2 } = await app.gql({
    query: getInviteInfoQuery,
    variables: {
      inviteId: invitation.body.inviteId,
    },
  });
  t.is(getInviteInfo2.status, WorkspaceMemberStatus.Accepted);
});

e2e(
  'should remove charged invitations when the team entitlement is revoked',
  async t => {
    const { owner, workspace } = await createWorkspace();
    const member = await app.create(Mockers.User);
    await grantTeamPlan(workspace.id, 12);

    await Promise.all(
      Array.from({ length: 10 }).map(async () => {
        await app.create(Mockers.WorkspaceUser, {
          workspaceId: workspace.id,
          userId: (await app.create(Mockers.User)).id,
        });
      })
    );

    await app.login(owner);
    const invite = await app.gql({
      query: inviteByEmailsMutation,
      variables: {
        emails: [member.email],
        workspaceId: workspace.id,
      },
    });

    await revokeTeamPlan(workspace.id);

    await app.login(member);
    await t.throwsAsync(
      app.gql({
        query: acceptInviteByInviteIdMutation,
        variables: {
          workspaceId: workspace.id,
          inviteId: invite.inviteMembers[0].inviteId!,
        },
      })
    );

    await t.throwsAsync(
      app.gql({
        query: getInviteInfoQuery,
        variables: {
          inviteId: invite.inviteMembers[0].inviteId!,
        },
      }),
      { message: 'Invitation not found' }
    );
  }
);

e2e('should leave a workspace', async t => {
  const { owner, workspace } = await createWorkspace();
  const u2 = await app.create(Mockers.User);
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: u2.id,
  });

  await app.login(u2);
  const { leaveWorkspace } = await app.gql({
    query: leaveWorkspaceMutation,
    variables: {
      workspaceId: workspace.id,
    },
  });

  t.true(leaveWorkspace, 'failed to leave workspace');

  const leaveMail = await app.mails.waitFor('MemberLeave');

  t.is(leaveMail.to, owner.email);
  t.is(leaveMail.props.user.$$userId, u2.id);
});

e2e('should revoke a user', async t => {
  const u2 = await app.signup();
  const owner = await app.signup();

  const workspace = await app.create(Mockers.Workspace, {
    owner: { id: owner.id },
  });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: u2.id,
  });

  const { revokeMember } = await app.gql({
    query: revokeMemberPermissionMutation,
    variables: {
      workspaceId: workspace.id,
      userId: u2.id,
    },
  });
  t.true(revokeMember, 'failed to revoke user');
});

e2e('should map every workspace role transition without fallback', async t => {
  const roles = [
    {
      graphql: Permission.Owner,
      model: ModelWorkspaceRole.Owner,
    },
    {
      graphql: Permission.Admin,
      model: ModelWorkspaceRole.Admin,
    },
    {
      graphql: Permission.Collaborator,
      model: ModelWorkspaceRole.Collaborator,
    },
    {
      graphql: Permission.External,
      model: ModelWorkspaceRole.External,
    },
  ];

  for (const current of roles) {
    for (const next of roles) {
      const actor = await app.create(Mockers.User);
      const target =
        current.model === ModelWorkspaceRole.Owner
          ? actor
          : await app.create(Mockers.User);
      const workspace = await app.create(Mockers.Workspace, {
        owner: { id: actor.id },
      });
      await grantTeamPlan(workspace.id, 2);
      if (
        current.model !== ModelWorkspaceRole.External &&
        current.model !== ModelWorkspaceRole.Owner
      ) {
        await app.create(Mockers.WorkspaceUser, {
          workspaceId: workspace.id,
          userId: target.id,
          type: current.model,
        });
      }
      await app.login(actor);

      const mutation = app.gql({
        query: grantWorkspaceTeamMemberMutation,
        variables: {
          workspaceId: workspace.id,
          userId: target.id,
          permission: next.graphql,
        },
      });
      const allowed =
        current.model === ModelWorkspaceRole.Admin ||
        current.model === ModelWorkspaceRole.Collaborator ||
        (current.model === ModelWorkspaceRole.Owner &&
          next.model === ModelWorkspaceRole.Owner);

      if (!allowed) {
        await t.throwsAsync(mutation);
        continue;
      }

      const { grantMember } = await mutation;
      t.true(grantMember);
      const member = await app
        .get(Models)
        .workspaceUser.get(workspace.id, target.id);
      if (next.model === ModelWorkspaceRole.External) {
        t.falsy(member);
      } else {
        t.is(member?.type, next.model);
      }
    }
  }
});

e2e('should approve a user on under review', async t => {
  const { owner, workspace } = await createWorkspace();
  const user = await app.create(Mockers.User);
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: user.id,
    status: WorkspaceMemberStatus.UnderReview,
    kind: 'link',
  });

  await app.login(owner);
  const { approveMember } = await app.gql({
    query: approveWorkspaceTeamMemberMutation,
    variables: {
      workspaceId: workspace.id,
      userId: user.id,
    },
  });

  t.true(approveMember, 'failed to approve member');

  t.is(
    (await app.get(Models).workspaceUser.get(workspace.id, user.id))?.status,
    WorkspaceMemberStatus.Accepted
  );
});

e2e('should revoke a user on under review', async t => {
  const { owner, workspace } = await createWorkspace();
  const user = await app.create(Mockers.User);
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: user.id,
    status: WorkspaceMemberStatus.UnderReview,
  });

  await app.login(owner);
  const { revokeMember } = await app.gql({
    query: revokeMemberPermissionMutation,
    variables: {
      workspaceId: workspace.id,
      userId: user.id,
    },
  });
  t.true(revokeMember, 'failed to revoke user');
  const [requestDeclinedNotification] =
    await app.models.notification.findManyByUserId(user.id, {
      includeRead: true,
      first: 1,
      offset: 0,
    });
  const declined =
    requestDeclinedNotification as InvitationReviewDeclinedNotification;
  t.is(declined.type, NotificationType.InvitationReviewDeclined);
  t.is(declined.userId, user.id);
  t.is(declined.body.workspaceId, workspace.id);
  t.is(declined.body.createdByUserId, owner.id);
});

e2e('should create user if not exist', async t => {
  const { owner, workspace } = await createWorkspace();

  const email = faker.internet.email();
  await app.login(owner);
  await app.gql({
    query: inviteByEmailsMutation,
    variables: {
      emails: [email],
      workspaceId: workspace.id,
    },
  });

  const u2 = await app.get(Models).user.getUserByEmail(email);
  t.truthy(u2, 'failed to create user');
});

e2e(
  'member role pages exclude invitation rows, private fields and revoked accounts',
  async t => {
    const { owner, workspace } = await createWorkspace();
    const workspaceId = workspace.id;
    const admin = await app.create(Mockers.User);
    const guest = await app.create(Mockers.User);
    const member = await app.create(Mockers.User);
    await app.create(Mockers.WorkspaceUser, {
      workspaceId,
      userId: guest.id,
      status: WorkspaceMemberStatus.Pending,
    });
    await app.create(Mockers.WorkspaceUser, {
      workspaceId,
      userId: admin.id,
      type: ModelWorkspaceRole.Admin,
    });
    await app.create(Mockers.WorkspaceUser, { workspaceId, userId: member.id });
    const sockets = await Promise.all(
      [owner, admin, member, guest].map(user => createRealtimeClient(app, user))
    );
    t.teardown(() => sockets.forEach(socket => socket.disconnect()));
    const page = (index: number, skip = 0, take = 2) =>
      realtimeRequest(sockets[index], 'workspace.member-roles.get', {
        workspaceId,
        skip,
        take,
      });
    for (const [index, account] of [owner, admin, member].entries()) {
      const first = await page(index);
      const second = await page(index, 2);
      t.is(first.accountId, account.id);
      t.is(first.workspaceId, workspaceId);
      for (const op of [
        'workspace.access.get',
        'workspace.config.get',
      ] as const) {
        const current = await realtimeRequest(sockets[index], op, {
          workspaceId,
        });
        t.is(current.accountId, account.id);
        t.is(current.workspaceId, workspaceId);
      }
      t.true(first.hasMore);
      t.false(second.hasMore);
      t.is(first.members.length, 2);
      t.is(second.members.length, 1);
      const entries = [...first.members, ...second.members];
      t.deepEqual(
        Object.fromEntries(entries.map(({ id, role }) => [id, role])),
        {
          [owner.id]: 'Owner',
          [admin.id]: 'Admin',
          [member.id]: 'Collaborator',
        }
      );
      for (const entry of entries)
        t.deepEqual(Object.keys(entry).sort(), [
          'avatarUrl',
          'id',
          'name',
          'role',
        ]);
      t.deepEqual(await page(index, 3), {
        accountId: account.id,
        workspaceId,
        members: [],
        hasMore: false,
      });
    }
    await t.throwsAsync(page(3));
    for (const size of [0, 101, -1, 1.5]) await t.throwsAsync(page(0, 0, size));
    const topic = 'workspace.members.changed';
    const clientVersion = '0.27.5';
    const subscribe = (index: number) =>
      sockets[index].timeout(5000).emitWithAck('realtime:subscribe', {
        topic,
        input: { workspaceId },
        clientVersion,
      });
    t.truthy((await subscribe(3)).error);
    const {
      data: { subscriptionId },
    } = await subscribe(0);
    t.truthy(subscriptionId);
    const change = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Missing member role change event')),
        5000
      );
      sockets[0].once('realtime:event', event => {
        clearTimeout(timer);
        resolve(event);
      });
    });
    await app.models.workspaceUser.set(
      workspaceId,
      admin.id,
      ModelWorkspaceRole.Collaborator
    );
    t.like(await change, {
      topic,
      event: { changed: true, reason: 'member-role-changed' },
    });
    t.deepEqual(
      (
        await sockets[0].timeout(5000).emitWithAck('realtime:unsubscribe', {
          subscriptionId,
          clientVersion,
        })
      ).data,
      { ok: true }
    );
    t.is(
      (await page(0, 0, 3)).members.find(row => row.id === admin.id)?.role,
      'Collaborator'
    );
    // Policy listeners must hear about their own rights immediately. Other
    // people's membership changes refresh the roster without detaching them.
    const mine = { workspaceId, self: true } as const;
    const watch = async (
      index: number,
      input: { workspaceId: string; self?: true }
    ) =>
      sockets[index].timeout(5000).emitWithAck('realtime:subscribe', {
        topic: 'workspace.access.changed',
        input,
        clientVersion,
      });
    const subscribed = sockets.slice(0, 3);
    for (const [index, socket] of subscribed.entries()) {
      const current = await realtimeRequest(socket, 'workspace.access.get', {
        workspaceId,
      });
      t.is(current.personalAccessEvents, 1);
      t.truthy((await watch(index, mine)).data?.subscriptionId);
      t.truthy((await watch(index, { workspaceId })).data?.subscriptionId);
    }
    const forged = { ...mine, accountId: admin.id };
    t.truthy((await watch(0, forged)).error);
    const checkUpdates = async (
      target: number,
      reason: string,
      change: () => Promise<unknown>
    ) => {
      const received = subscribed.map(() => [] as unknown[]);
      const delivered = subscribed.map(
        (socket, index) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('Missing roster update')),
              5000
            );
            socket.on('realtime:event', ({ topic, event, inputKey }) => {
              if (
                topic !== 'workspace.access.changed' ||
                event.reason !== reason
              )
                return;
              received[index].push({ inputKey, event });
              if (event.personalAccessEvents === true) {
                clearTimeout(timer);
                resolve();
              }
            });
          })
      );
      await Promise.all([...delivered, change()]);
      const common = {
        inputKey: getRealtimeInputKey({ workspaceId }),
        event: { changed: true, reason, personalAccessEvents: true },
      };
      const personal = {
        inputKey: getRealtimeInputKey(mine),
        event: { changed: true, reason },
      };
      for (const [index, events] of received.entries()) {
        t.deepEqual(events, index === target ? [personal, common] : [common]);
      }
    };
    await checkUpdates(1, 'member-role-changed', () =>
      app.models.workspaceUser.set(
        workspaceId,
        admin.id,
        ModelWorkspaceRole.Admin
      )
    );
    await app.login(owner);
    await checkUpdates(2, 'members-updated', async () => {
      const { revokeMember } = await app.gql({
        query: revokeMemberPermissionMutation,
        variables: { workspaceId, userId: member.id },
      });
      t.true(revokeMember);
    });
    t.truthy((await watch(2, mine)).error);
    await t.throwsAsync(page(2));
    t.false((await page(0)).hasMore);
  }
);

e2e('active member lookup is scoped, private and paged', async t => {
  const { owner, workspace } = await createWorkspace();
  const workspaceId = workspace.id;
  const member = await app.create(Mockers.User, {
    name: 'سارا Willow@private.example',
    avatarUrl: '/avatars/sara',
  });
  const guest = await app.create(Mockers.User);
  const admin = await app.create(Mockers.User, { name: '\t\n \u00a0' });
  const disabled = await app.create(Mockers.User, { disabled: true });
  const pending = await app.create(Mockers.User, { registered: false });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId,
    userId: guest.id,
    status: WorkspaceMemberStatus.Pending,
  });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId,
    userId: admin.id,
    type: ModelWorkspaceRole.Admin,
  });
  for (const user of [member, disabled, pending])
    await app.create(Mockers.WorkspaceUser, { workspaceId, userId: user.id });
  const sockets = await Promise.all(
    [owner, admin, member, guest].map(user => createRealtimeClient(app, user))
  );
  t.teardown(() => sockets.forEach(socket => socket.disconnect()));
  const search = (index: number, query = '', after?: string, take = 2) =>
    realtimeRequest(sockets[index], 'workspace.people.get', {
      workspaceId,
      query,
      after,
      take,
    });
  const resolve = (index: number, memberId: string) =>
    realtimeRequest(sockets[index], 'workspace.people.get', {
      workspaceId,
      memberId,
    });
  const sara = {
    id: member.id,
    name: 'سارا Willow',
    avatarUrl: '/avatars/sara',
  };
  for (const [index, account] of [owner, admin, member].entries()) {
    const first = await search(index);
    const second = await search(index, '', first.members[1].id);
    t.is(first.accountId, account.id);
    t.is(first.workspaceId, workspaceId);
    t.true(first.hasMore);
    t.false(second.hasMore);
    t.is(first.members.length, 2);
    t.is(second.members.length, 1);
    t.deepEqual(
      [...first.members, ...second.members].map(m => m.id).sort(),
      [admin.id, member.id, owner.id].sort()
    );
    t.deepEqual((await resolve(index, member.id)).members, [sara]);
    const unnamed = [{ id: admin.id, name: admin.id, avatarUrl: null }];
    t.deepEqual((await resolve(index, admin.id)).members, unnamed);
    t.deepEqual((await search(index, admin.id)).members, unnamed);
    for (const query of ['سارا', 'WILLOW'])
      t.deepEqual((await search(index, query)).members, [sara]);
    for (const query of ['private.example', member.email, '%', '_']) {
      const match = await search(index, query);
      t.deepEqual(match.members, []);
      t.false(match.hasMore);
    }
    for (const id of [disabled.id, guest.id, pending.id, randomUUID()])
      t.deepEqual((await resolve(index, id)).members, []);
  }
  await t.throwsAsync(search(3));
  await t.throwsAsync(resolve(3, owner.id));
  for (const size of [0, 51, -1, 1.5])
    await t.throwsAsync(search(0, '', undefined, size));
  await t.throwsAsync(search(0, 'a'.repeat(129)));
  await t.throwsAsync(resolve(0, ''));
  await app.models.workspaceUser.delete(workspaceId, member.id);
  await t.throwsAsync(search(2));
  await t.throwsAsync(resolve(2, owner.id));
  t.deepEqual((await resolve(0, member.id)).members, []);
  t.false((await search(0)).hasMore);
});

e2e('should support pagination for member', async t => {
  const { owner, workspace } = await createWorkspace();
  const u1 = await app.create(Mockers.User);
  const u2 = await app.create(Mockers.User);

  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: u1.id,
  });
  await app.create(Mockers.WorkspaceUser, {
    workspaceId: workspace.id,
    userId: u2.id,
  });

  const socket = await createRealtimeClient(app, owner);
  t.teardown(() => socket.disconnect());
  let result = await realtimeRequest(socket, 'workspace.members.get', {
    workspaceId: workspace.id,
    skip: 0,
    take: 2,
  });
  t.is(result.memberCount, 3);
  t.is(result.members.length, 2);

  result = await realtimeRequest(socket, 'workspace.members.get', {
    workspaceId: workspace.id,
    skip: 2,
    take: 2,
  });
  t.is(result.memberCount, 3);
  t.is(result.members.length, 1);

  result = await realtimeRequest(socket, 'workspace.members.get', {
    workspaceId: workspace.id,
    skip: 3,
    take: 2,
  });
  t.is(result.memberCount, 3);
  t.is(result.members.length, 0);
});

e2e('should limit member count correctly', async t => {
  const { owner, workspace } = await createWorkspace();

  await Promise.all(
    Array.from({ length: 10 }).map(async () => {
      const user = await app.create(Mockers.User);
      await app.create(Mockers.WorkspaceUser, {
        workspaceId: workspace.id,
        userId: user.id,
      });
    })
  );

  const socket = await createRealtimeClient(app, owner);
  t.teardown(() => socket.disconnect());
  const result = await realtimeRequest(socket, 'workspace.members.get', {
    workspaceId: workspace.id,
    skip: 0,
    take: 10,
  });
  t.is(result.memberCount, 11);
  t.is(result.members.length, 10);
});

e2e('should get invite link info with status', async t => {
  const { owner, workspace } = await createWorkspace();

  await app.login(owner);
  const { createInviteLink } = await app.gql({
    query: createInviteLinkMutation,
    variables: {
      workspaceId: workspace.id,
      expireTime: WorkspaceInviteLinkExpireTime.OneDay,
    },
  });
  t.truthy(createInviteLink, 'failed to create invite link');
  const link = createInviteLink.link;
  const inviteId = link.split('/').pop()!;

  // owner/member see accept status
  const { getInviteInfo } = await app.gql({
    query: getInviteInfoQuery,
    variables: {
      inviteId,
    },
  });
  t.truthy(getInviteInfo, 'failed to get invite info');
  t.is(getInviteInfo.status, WorkspaceMemberStatus.Accepted);

  // non-member see null status
  await app.signup();
  const { getInviteInfo: getInviteInfo2 } = await app.gql({
    query: getInviteInfoQuery,
    variables: {
      inviteId,
    },
  });
  t.truthy(getInviteInfo2, 'failed to get invite info');
  t.is(getInviteInfo2.status, null);

  // pending-member see under review status
  await app.signup();
  await app.gql({
    query: acceptInviteByInviteIdMutation,
    variables: {
      workspaceId: workspace.id,
      inviteId,
    },
  });
  const { getInviteInfo: getInviteInfo3 } = await app.gql({
    query: getInviteInfoQuery,
    variables: {
      inviteId,
    },
  });
  t.truthy(getInviteInfo3, 'failed to get invite info');
  t.is(getInviteInfo3.status, WorkspaceMemberStatus.UnderReview);
});

e2e(
  'should accept invitation by link directly if status is pending',
  async t => {
    const { owner, workspace } = await createWorkspace();
    const member = await app.create(Mockers.User);

    await app.login(owner);
    // create a pending invitation
    const invite = await app.gql({
      query: inviteByEmailsMutation,
      variables: {
        emails: [member.email],
        workspaceId: workspace.id,
      },
    });
    t.truthy(invite, 'failed to create invitation');

    const { createInviteLink } = await app.gql({
      query: createInviteLinkMutation,
      variables: {
        workspaceId: workspace.id,
        expireTime: WorkspaceInviteLinkExpireTime.OneDay,
      },
    });
    t.truthy(createInviteLink, 'failed to create invite link');
    const link = createInviteLink.link;
    const inviteLinkId = link.split('/').pop()!;

    // member accept invitation by link
    await app.login(member);
    await app.gql({
      query: acceptInviteByInviteIdMutation,
      variables: {
        inviteId: inviteLinkId,
        workspaceId: workspace.id,
      },
    });

    const { getInviteInfo } = await app.gql({
      query: getInviteInfoQuery,
      variables: {
        inviteId: invite.inviteMembers[0].inviteId!,
      },
    });
    t.is(getInviteInfo.status, WorkspaceMemberStatus.Accepted);
  }
);

e2e(
  'should invite by link and send review request notification below quota limit',
  async t => {
    const { owner, workspace } = await createWorkspace();

    await app.login(owner);
    const { createInviteLink } = await app.gql({
      query: createInviteLinkMutation,
      variables: {
        workspaceId: workspace.id,
        expireTime: WorkspaceInviteLinkExpireTime.OneDay,
      },
    });
    t.truthy(createInviteLink, 'failed to create invite link');
    const link = createInviteLink.link;
    const inviteId = link.split('/').pop()!;

    // accept invite by link
    await app.signup();
    const result = await app.gql({
      query: acceptInviteByInviteIdMutation,
      variables: {
        workspaceId: workspace.id,
        inviteId,
      },
    });
    t.truthy(result, 'failed to accept invite');
    const [notification] = await app.models.notification.findManyByUserId(
      owner.id,
      { includeRead: true, first: 1, offset: 0 }
    );
    const review = notification as InvitationNotification;
    t.is(review.type, NotificationType.InvitationReviewRequest);
    t.is(review.userId, owner.id);
    t.truthy(review.body.inviteId);
  }
);

e2e(
  'should invite by link and send review request notification over quota limit',
  async t => {
    const { owner, workspace } = await createWorkspace();
    await grantTeamPlan(workspace.id, 3);

    await app.login(owner);
    const { createInviteLink } = await app.gql({
      query: createInviteLinkMutation,
      variables: {
        workspaceId: workspace.id,
        expireTime: WorkspaceInviteLinkExpireTime.OneDay,
      },
    });
    t.truthy(createInviteLink, 'failed to create invite link');
    const link = createInviteLink.link;
    const inviteId = link.split('/').pop()!;

    // accept invite by link
    await app.signup();
    const result = await app.gql({
      query: acceptInviteByInviteIdMutation,
      variables: {
        workspaceId: workspace.id,
        inviteId,
      },
    });
    t.truthy(result, 'failed to accept invite');
    const [notification] = await app.models.notification.findManyByUserId(
      owner.id,
      { includeRead: true, first: 1, offset: 0 }
    );
    const review = notification as InvitationNotification;
    t.is(review.type, NotificationType.InvitationReviewRequest);
    t.is(review.userId, owner.id);
    t.truthy(review.body.inviteId);
  }
);

e2e(
  'should search members by name and email support case insensitive',
  async t => {
    const { owner, workspace } = await createWorkspace();
    const user1 = await app.create(Mockers.User, {
      name: faker.internet.displayName({ firstName: 'Lucy' }),
    });
    const user2 = await app.create(Mockers.User, {
      email: `jeanne_doe.${randomUUID()}@affine.pro`,
    });
    await app.create(Mockers.WorkspaceUser, {
      workspaceId: workspace.id,
      userId: user1.id,
    });
    await app.create(Mockers.WorkspaceUser, {
      workspaceId: workspace.id,
      userId: user2.id,
    });

    const socket = await createRealtimeClient(app, owner);
    t.teardown(() => socket.disconnect());
    let result = await realtimeRequest(socket, 'workspace.members.get', {
      workspaceId: workspace.id,
      query: 'lucy',
    });
    t.is(result.memberCount, 3);
    t.is(result.members.length, 1);
    t.is(result.members[0].name, user1.name);

    result = await realtimeRequest(socket, 'workspace.members.get', {
      workspaceId: workspace.id,
      query: 'LUCY',
    });
    t.is(result.memberCount, 3);
    t.is(result.members.length, 1);
    t.is(result.members[0].name, user1.name);

    result = await realtimeRequest(socket, 'workspace.members.get', {
      workspaceId: workspace.id,
      query: 'jeanne_doe',
    });
    t.is(result.memberCount, 3);
    t.is(result.members.length, 1);
    t.is(result.members[0].email, user2.email);

    const pendingEmail = `pending_search.${randomUUID()}@affine.pro`;
    const pendingUser = await app.create(Mockers.User, {
      email: pendingEmail,
    });
    await app
      .get(Models)
      .workspaceUser.set(
        workspace.id,
        pendingUser.id,
        ModelWorkspaceRole.Collaborator,
        {
          status: PrismaWorkspaceMemberStatus.Pending,
          source: WorkspaceMemberSource.Email,
        }
      );
    result = await realtimeRequest(socket, 'workspace.members.get', {
      workspaceId: workspace.id,
      query: 'pending_search',
    });
    t.is(result.memberCount, 4);
    t.is(result.members.length, 1);
    t.is(result.members[0].email, pendingEmail);
    t.is(result.members[0].status, WorkspaceMemberStatus.Pending);
  }
);
