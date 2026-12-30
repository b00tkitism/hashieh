import type { InboxScope } from '@affine/realtime';
import {
  count,
  entry,
  listing,
  page,
  scope,
  target,
} from '@affine/realtime/inbox';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { z } from 'zod';

import { SpaceAccessDenied } from '../../base';
import type { DomainCommandInputV1 } from '../../native';
import {
  backendRuntimeErrorCode,
  BackendRuntimeProvider,
} from '../backend-runtime';
import { PermissionAccess } from '../permission';
import { RealtimeRegistry } from '../realtime';
import { NotificationService } from './service';

type Operation = Extract<
  DomainCommandInputV1,
  { command: 'notification_inbox' }
>['operation'];

@Injectable()
export class InboxRealtimeProvider implements OnModuleInit {
  constructor(
    private readonly permissions: PermissionAccess,
    private readonly runtime: BackendRuntimeProvider,
    private readonly registry: RealtimeRegistry,
    private readonly notifications: NotificationService
  ) {}

  onModuleInit() {
    this.registry.registerRequest({
      name: 'inbox.page',
      input: listing,
      handle: async (user, { after, limit, unreadOnly, ...context }) => {
        const result = await this.execute(user.id, context, {
          action: 'page',
          after,
          limit,
          unreadOnly,
        });
        return { ...context, ...page.parse(result) };
      },
    });
    this.registry.registerRequest({
      name: 'inbox.unread',
      input: scope,
      handle: async (user, context) => {
        const result = await this.execute(user.id, context, {
          action: 'unread',
        });
        return { ...context, count: count.parse(result.count) };
      },
    });
    this.registry.registerRequest({
      name: 'inbox.get',
      input: target,
      handle: async (user, { id, ...context }) => {
        const result = await this.execute(user.id, context, {
          action: 'get',
          id,
        });
        return {
          ...context,
          item: result.missing === true ? null : entry.parse(result.item),
        };
      },
    });
    this.registry.registerRequest({
      name: 'inbox.mark-read',
      input: target,
      handle: async (user, { id, ...context }) => {
        const result = await this.execute(user.id, context, {
          action: 'markRead',
          id,
        });
        const changed =
          result.missing === true ? null : z.boolean().parse(result.changed);
        if (changed)
          await this.notifications.publishCountChanged(user.id, 'read');
        return { ...context, changed };
      },
    });
  }

  private async execute(
    actorUserId: string,
    { accountId, workspaceId }: InboxScope,
    operation: Operation
  ) {
    if (actorUserId !== accountId)
      throw new SpaceAccessDenied({ spaceId: workspaceId });
    await this.permissions
      .user(actorUserId)
      .workspace(workspaceId)
      .assert('Workspace.Sync');
    try {
      return await this.runtime.executeDomainCommandV1({
        command: 'notification_inbox',
        actorUserId,
        workspaceId,
        operation,
      });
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
  }
}
