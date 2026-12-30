import { Injectable } from '@nestjs/common';

import { RecordMailPolicy } from '../mail/record-mail-policy';
import { NotificationService } from '../notification/service';
import { RecordPushDevices } from './record-push-devices';

/** Send only committed ticket IDs through the host notification paths.
 * A failed channel cannot mutate the originating record or event. */
@Injectable()
export class RecordChannels {
  constructor(
    private readonly notifications: NotificationService,
    private readonly policy: RecordMailPolicy,
    readonly devices: RecordPushDevices
  ) {}

  async changed(accountId: string): Promise<void> {
    this.notifications.publishRecordActivity(accountId);
  }

  async email(
    accountId: string,
    ticketId: string,
    workspaceId: string,
    actorId: string
  ): Promise<'queued' | 'disabled' | 'unavailable'> {
    try {
      const email = await this.policy.recipient(accountId, ticketId);
      if (!email) return 'disabled';
      return await this.notifications.enqueueRecordActivity(
        accountId,
        email,
        ticketId,
        workspaceId,
        actorId
      );
    } catch {
      return 'unavailable';
    }
  }
}
