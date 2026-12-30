import {
  type NoticeInput,
  noticeInput,
  type NoticeReply,
  noticeReply,
} from '@affine/realtime/record-notices';
import {
  Injectable,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';

import { BadRequest } from '../../base';
import { RecordMailPolicy } from '../mail/record-mail-policy';
import { realtimeNotificationRoom, RealtimeRegistry } from '../realtime';
import { RecordChannels } from './record-channels';
import { RecordTickets } from './record-tickets';

@Injectable()
export class RecordNotices implements OnModuleInit, OnModuleDestroy {
  private unregister?: () => void;
  constructor(
    private readonly tickets: RecordTickets,
    private readonly channels: RecordChannels,
    private readonly policy: RecordMailPolicy,
    private readonly registry: RealtimeRegistry
  ) {}
  onModuleInit() {
    this.unregister = this.policy.register(
      (id, ticket, email) => this.tickets.mayEmail(id, ticket, email),
      (ticket, status) => this.tickets.emailResult(ticket, status)
    );
    this.registry.registerRequest({
      name: 'notification.records',
      input: noticeInput,
      handle: async (user, input) =>
        noticeReply.parse(await this.run(user.id, input)),
    });
    this.registry.registerTopic({
      name: 'notification.records.changed',
      input: z.object({}).strict(),
      authorize: async () => {},
      room: user => {
        if (!user) throw new BadRequest('Authentication required');
        return realtimeNotificationRoom(user.id);
      },
    });
  }
  onModuleDestroy() {
    this.unregister?.();
  }
  private async run(
    accountId: string,
    input: NoticeInput
  ): Promise<NoticeReply> {
    if (input.accountId !== accountId)
      throw new BadRequest('Wrong notification account');
    const { action } = input;
    switch (action) {
      case 'list': {
        const { items, next, unread, validUntil } = await this.tickets.list(
          accountId,
          {
            first: input.first ?? 8,
            after: input.after,
          }
        );
        const expiresInMs = Math.max(
          0,
          Math.min(120000, validUntil - Date.now())
        );
        if (!expiresInMs)
          return { action, accountId, expiresInMs: 0, items: [], unread: 0 };
        return {
          action,
          accountId,
          expiresInMs,
          items: items.map(({ id, at, read }) => ({ id, at, read })),
          next,
          unread,
        };
      }
      case 'open': {
        const { id } = input;
        const row = await this.tickets.open(accountId, id);
        const expiresInMs = row
          ? Math.max(0, Math.min(60000, row.validUntil - Date.now()))
          : 0;
        return {
          action,
          accountId,
          id,
          expiresInMs,
          record:
            row && expiresInMs
              ? {
                  workspaceId: row.workspaceId,
                  extensionId: row.extensionId,
                  type: row.type,
                  id: row.id,
                  ...(row.values ? { values: row.values } : {}),
                }
              : null,
        };
      }
      case 'mark': {
        const { id, read } = input;
        const changed = await this.tickets.mark(accountId, id, read);
        if (changed) await this.channels.changed(accountId);
        return { action, accountId, id, changed };
      }
      case 'alert':
        return {
          action,
          accountId,
          show: await this.tickets.claimAlert(accountId, input.channel),
        };
    }
  }
}
