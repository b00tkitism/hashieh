import { Module } from '@nestjs/common';

import { BackendRuntimeModule } from '../backend-runtime';
import { DocStorageModule } from '../doc';
import { MailModule } from '../mail';
import { NotificationCoreModule } from '../notification';
import { PermissionModule } from '../permission';
import { ExtensionAuthority } from './authority';
import { RecordChannels } from './record-channels';
import { ConnectionTransport } from './record-connection-profiles';
import { RecordConnections } from './record-connections';
import { WorkspaceRecordDelivery } from './record-delivery';
import { WorkspaceRecordEdges } from './record-edges';
import { WorkspaceRecordHierarchy } from './record-hierarchy';
import { WorkspaceRecordJobs } from './record-jobs';
import { RecordNotices } from './record-notices';
import { RecordPushDevices } from './record-push-devices';
import { RecordPushTransport } from './record-push-transport';
import { WorkspaceRecordSubmissions } from './record-submissions';
import { RecordTickets } from './record-tickets';
import { WorkspaceRecordViews } from './record-views';
import { ExtensionRecords } from './records';
import { WorkspaceExtensionPolicy } from './workspace-policy-realtime';

@Module({
  imports: [
    PermissionModule,
    DocStorageModule,
    BackendRuntimeModule,
    MailModule,
    NotificationCoreModule,
  ],
  providers: [
    ExtensionAuthority,
    RecordPushTransport,
    RecordPushDevices,
    RecordChannels,
    RecordTickets,
    ExtensionRecords,
    ConnectionTransport,
    RecordConnections,
    RecordNotices,
    WorkspaceExtensionPolicy,
    WorkspaceRecordViews,
    WorkspaceRecordSubmissions,
    WorkspaceRecordJobs,
    WorkspaceRecordDelivery,
    WorkspaceRecordHierarchy,
    WorkspaceRecordEdges,
  ],
  exports: [
    ExtensionAuthority,
    ExtensionRecords,
    RecordConnections,
    RecordPushDevices,
    RecordTickets,
    RecordChannels,
  ],
})
export class ExtensionCoreModule {}
