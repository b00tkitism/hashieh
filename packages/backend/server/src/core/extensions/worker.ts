import { Injectable, Module, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaClient } from '@prisma/client';

import { StorageRuntimeProvider } from '../storage-runtime';
import { ExtensionCoreModule } from './index';
import { purgeRecordApprovals } from './record-approval-retention';
import { purgeIncomingEvents } from './record-connection-retention';
import { purgeDeliveries } from './record-delivery-retention';
import { ExtensionDeliveryWorker } from './record-delivery-worker';
import { expireRecordHistory } from './record-events';
import { collectRecordObjects } from './record-file-objects';
import { retireJobs } from './record-job-queue';
import { ExtensionJobWorker } from './record-job-worker';
import { reconcileRecordMail } from './record-mail-receipts';
import { purgeExpiredSubmissions } from './record-submission-retention';
import { RecordTickets } from './record-tickets';

/** Indexed, idempotent retention passes also catch up after worker downtime. */
@Injectable()
export class ExtensionMaintenance {
  constructor(
    private readonly db: PrismaClient,
    private readonly tickets: RecordTickets,
    @Optional() private readonly objects?: StorageRuntimeProvider
  ) {}
  @Cron(CronExpression.EVERY_MINUTE, {
    name: 'extensions.retention.sweep',
    waitForCompletion: true,
  })
  async sweep() {
    await retireJobs(this.db);
    await reconcileRecordMail(this.db, this.tickets);
    await purgeDeliveries(this.db);
    await purgeRecordApprovals(this.db);
    await purgeIncomingEvents(this.db);
    await purgeExpiredSubmissions(this.db);
    let retired = 0;
    for (let i = 0; i < 8; i++) {
      const { events, audit, receipts } = await expireRecordHistory(this.db);
      retired += events + audit + receipts;
      if (events < 256 && audit < 512 && receipts < 256) break;
    }
    if (this.objects) await collectRecordObjects(this.db, this.objects);
    return retired;
  }
}

@Module({
  imports: [ExtensionCoreModule],
  providers: [
    ExtensionMaintenance,
    ExtensionJobWorker,
    ExtensionDeliveryWorker,
  ],
})
export class ExtensionWorkerModule {}
