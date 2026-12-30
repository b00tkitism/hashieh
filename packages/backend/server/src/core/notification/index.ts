import { Module } from '@nestjs/common';

import { BackendRuntimeModule } from '../backend-runtime';
import { DocStorageModule } from '../doc';
import { MailModule } from '../mail';
import { PermissionModule } from '../permission';
import { StorageModule } from '../storage';
import { InboxRealtimeProvider } from './inbox';
import { NotificationJob } from './job';
import { MentionRealtimeProvider } from './mentions';
import { NotificationRealtimeProvider } from './realtime';
import { NotificationResolver, UserNotificationResolver } from './resolver';
import { NotificationService } from './service';

@Module({
  imports: [BackendRuntimeModule, DocStorageModule, MailModule],
  providers: [NotificationService],
  exports: [NotificationService],
})
export class NotificationCoreModule {}

@Module({
  imports: [
    PermissionModule,
    StorageModule,
    BackendRuntimeModule,
    DocStorageModule,
    NotificationCoreModule,
  ],
  providers: [
    UserNotificationResolver,
    NotificationResolver,
    NotificationRealtimeProvider,
    MentionRealtimeProvider,
    InboxRealtimeProvider,
  ],
  exports: [NotificationCoreModule],
})
export class NotificationModule {}

@Module({
  imports: [NotificationCoreModule],
  providers: [NotificationJob],
})
export class NotificationWorkerModule {}
